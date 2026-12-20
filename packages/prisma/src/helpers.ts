/**
 * Prisma adapter helpers: types, model resolution, relation loading, query utils.
 *
 * **Edge runtime note:** Prisma Client does not support all edge runtimes
 * natively. For Cloudflare Workers, use the Prisma Accelerate or Data Proxy
 * driver. Module-level caches in this file (e.g. `modelNameCache`,
 * `fieldInfoCache`) are per-isolate and will reset on cold starts.
 */
import type {
  CursorDirection,
  DecodedCursor,
  FilterCondition,
  IncludeOptions,
  ListFilters,
  MetaInput,
  RelationLoaderAdapter,
} from 'hono-crud/internal';
import {
  assertNever,
  batchLoadRelations,
  ConfigurationException,
  loadRelationsForItem,
  resolveCursorWindow,
} from 'hono-crud/internal';
import { getPrismaClient } from './connection';
import { inlineSingular, levenshteinDistance } from './pluralize-util';

/**
 * Structural shape of a Prisma model delegate, generic over the row type `Row`
 * a query resolves to (the model's stored row, `InferModelRow<M['model']>`,
 * which for Prisma is the Zod schema type). Read/write operations return `Row`,
 * so endpoint results come back typed without per-call casts. Defaults to
 * `Record<string, unknown>` for dynamic/relation access where the row type is
 * not statically known.
 */
export interface PrismaModelOperations<Row = Record<string, unknown>> {
  create: (args: { data: unknown }) => Promise<Row>;
  findUnique: (args: { where: unknown }) => Promise<Row | null>;
  findFirst: (args: { where: unknown }) => Promise<Row | null>;
  findMany: (args: {
    where?: unknown;
    orderBy?: unknown;
    skip?: number;
    take?: number;
    cursor?: Record<string, unknown>;
  }) => Promise<Row[]>;
  update: (args: { where: unknown; data: unknown }) => Promise<Row>;
  updateMany: (args: { where: unknown; data: unknown }) => Promise<{ count: number }>;
  delete: (args: { where: unknown }) => Promise<Row>;
  deleteMany: (args: { where: unknown }) => Promise<{ count: number }>;
  count: (args?: { where?: unknown }) => Promise<number>;
  upsert: (args: { where: unknown; create: unknown; update: unknown }) => Promise<Row>;
  createMany: (args: { data: unknown[]; skipDuplicates?: boolean }) => Promise<{ count: number }>;
  /**
   * Native Prisma aggregate. Typed with the structural result row shared by
   * aggregate/groupBy so consumers read `_count`/`_sum`/... without casts.
   */
  aggregate: (args: Record<string, unknown>) => Promise<PrismaAggregateRow>;
  /** Native Prisma groupBy. Returns one aggregate row per group. */
  groupBy: (args: Record<string, unknown>) => Promise<PrismaAggregateRow[]>;
}

/**
 * Structural shape of a native Prisma aggregate/groupBy result row:
 * `_count` is a number for `_count: true`, or a map for a per-field select
 * (`_count: { _all: true, age: true }`) holding the row count under `_all`
 * and each named field's non-null count under its name. The per-operation
 * maps hold `number | null` per selected field, except that `_sum` / `_min` /
 * `_max` over a BigInt column hold a JS `bigint` (`_avg` is a float for it).
 * groupBy rows additionally carry the group-key columns (the index
 * signature), a `bigint` again for a BigInt column.
 */
export interface PrismaAggregateRow {
  _count?: number | Record<string, number | undefined>;
  _sum?: Record<string, number | bigint | null>;
  _avg?: Record<string, number | null>;
  _min?: Record<string, number | bigint | null>;
  _max?: Record<string, number | bigint | null>;
  [groupKey: string]: unknown;
}

// Public Prisma clients do not expose a string index signature, even though
// model delegates are available as runtime properties. Keep the accepted
// client shape broad and centralize dynamic access behind helpers.
export type PrismaClient = object & {
  $transaction?: <T>(fn: (tx: PrismaClient) => Promise<T>) => Promise<T>;
};

function getClientProperty(prisma: PrismaClient, key: string): unknown {
  return (prisma as unknown as Record<string, unknown>)[key];
}

function isPrismaModelOperations<Row = Record<string, unknown>>(
  value: unknown,
): value is PrismaModelOperations<Row> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'create' in value &&
    typeof (value as { create?: unknown }).create === 'function'
  );
}

export function getPrismaModelByName<Row = Record<string, unknown>>(
  prisma: PrismaClient,
  modelName: string,
): PrismaModelOperations<Row> | undefined {
  const model = getClientProperty(prisma, modelName);
  return isPrismaModelOperations<Row>(model) ? model : undefined;
}

export function getPrismaTransaction(
  prisma: PrismaClient,
): NonNullable<PrismaClient['$transaction']> {
  if (typeof prisma.$transaction !== 'function') {
    // Request-time misconfiguration (capability check on the wired client) —
    // surface as 500 CONFIGURATION_ERROR, not generic INTERNAL.
    throw new ConfigurationException('Prisma client does not support $transaction');
  }
  return prisma.$transaction.bind(prisma);
}

/**
 * Run `fn` inside a Prisma `$transaction`, owning the `_tx` bookkeeping the verb
 * `handle()` overrides otherwise re-hand-roll: resolves the endpoint's client
 * (`getPrismaClient`), opens the interactive transaction, publishes the
 * transaction client on `self._tx` (so `getPrismaClient` resolves it first and
 * every model access inside the verb runs on it), and clears `_tx` in a
 * `finally` regardless of outcome.
 *
 * `self` is typed `unknown` (duck-typed internally) because `_tx` on the
 * endpoint base class is `protected`, which is incompatible with public
 * structural-type checking — the same reason {@link getPrismaClient} takes
 * `unknown`. `super.handle()` is lexically bound, so each verb still keeps its
 * own one-line override that passes `() => super.handle()` here.
 */
export function runInTransaction<T>(self: unknown, fn: () => Promise<T>): Promise<T> {
  return getPrismaTransaction(getPrismaClient(self))(async (tx) => {
    (self as { _tx?: PrismaClient })._tx = tx;
    try {
      return await fn();
    } finally {
      (self as { _tx?: PrismaClient })._tx = undefined;
    }
  });
}

/**
 * Coerces a value to the appropriate type for Prisma.
 * Converts numeric strings to numbers, boolean strings to booleans, etc.
 */
export function coerceValue(value: unknown): unknown {
  if (typeof value === 'string') {
    // Check for numeric string
    if (/^-?\d+$/.test(value)) {
      return Number.parseInt(value, 10);
    }
    if (/^-?\d+\.\d+$/.test(value)) {
      return Number.parseFloat(value);
    }
    // Check for boolean string
    if (value === 'true') return true;
    if (value === 'false') return false;
  }
  return value;
}

/**
 * Converts a single filter condition to its Prisma where value (the right-hand
 * side keyed by `filter.field`). Exhaustive over `FilterOperator` so a new
 * operator must be handled here; the `assertNever` default is unreachable at
 * runtime because operators are validated upstream (`parseFilterValue` /
 * allow-listed query parsing) before reaching an adapter.
 */
function filterToPrismaValue(filter: FilterCondition): unknown {
  const value = coerceValue(filter.value);

  switch (filter.operator) {
    case 'eq':
      return value;
    case 'ne':
      return { not: value };
    case 'gt':
      return { gt: value };
    case 'gte':
      return { gte: value };
    case 'lt':
      return { lt: value };
    case 'lte':
      return { lte: value };
    case 'in': {
      const arr = Array.isArray(filter.value) ? filter.value : [filter.value];
      return { in: arr.map(coerceValue) };
    }
    case 'nin': {
      const arr = Array.isArray(filter.value) ? filter.value : [filter.value];
      return { notIn: arr.map(coerceValue) };
    }
    case 'like':
      return { contains: escapeLikeWildcards(String(filter.value).replace(/%/g, '')) };
    case 'ilike':
      return {
        contains: escapeLikeWildcards(String(filter.value).replace(/%/g, '')),
        mode: 'insensitive',
      };
    case 'null':
      return filter.value ? null : { not: null };
    case 'between': {
      const [min, max] = filter.value as [unknown, unknown];
      return { gte: coerceValue(min), lte: coerceValue(max) };
    }
    default:
      return assertNever(filter.operator);
  }
}

/**
 * Converts filter conditions to a Prisma where clause.
 *
 * Multiple conditions on the SAME field (e.g. `views[gte]` + `views[lte]`, which
 * `parseListFilters` emits as two separate `FilterCondition`s) must be ANDed,
 * not overwritten. A field with a single condition is keyed directly; a field
 * with two or more conditions emits each into a top-level `AND: [...]` array
 * (Prisma combines top-level `AND` entries conjunctively) so none is lost.
 */
export function buildPrismaWhere(filters: FilterCondition[]): Record<string, unknown> {
  // Preserve input order while grouping every condition by its field.
  const byField = new Map<string, unknown[]>();
  for (const filter of filters) {
    const conditions = byField.get(filter.field) ?? [];
    conditions.push(filterToPrismaValue(filter));
    byField.set(filter.field, conditions);
  }

  const where: Record<string, unknown> = {};
  const and: Record<string, unknown>[] = [];

  for (const [field, conditions] of byField) {
    if (conditions.length === 1) {
      where[field] = conditions[0];
    } else {
      for (const condition of conditions) {
        and.push({ [field]: condition });
      }
    }
  }

  if (and.length > 0) {
    where.AND = and;
  }

  return where;
}

/**
 * Set the "exclude soft-deleted rows" predicate (`where[field] = null`) when
 * soft-delete is enabled. Mutates `where` in place. Centralizes the per-verb
 * exclude-deleted guard shared by the read/update/delete/find/clone/bulk-patch/
 * batch paths so the shaping cannot drift.
 *
 * Not for: restore endpoints (they match ONLY deleted rows via `{ not: null }`),
 * the list-path three-way onlyDeleted/withDeleted/default filter (in
 * {@link executePrismaQuery} and the search endpoint's own three-way where), or
 * aggregate, whose client filters may name the soft-delete field: it ANDs the
 * exclusion after them instead.
 */
export function applySoftDeleteExclusion(
  where: Record<string, unknown>,
  config: { enabled: boolean; field: string },
): void {
  if (config.enabled) {
    where[config.field] = null;
  }
}

// ============================================================================
// Model Name Resolution
// ============================================================================

/**
 * Cache for model name conversions to avoid repeated string manipulation.
 * Bounded to 500 entries to prevent unbounded growth in pathological cases.
 */
const MODEL_NAME_CACHE_MAX = 500;
const modelNameCache = new Map<string, string>();

function cacheModelName(key: string, value: string): void {
  if (modelNameCache.size >= MODEL_NAME_CACHE_MAX) {
    // Evict oldest entry (first key in Map insertion order)
    const firstKey = modelNameCache.keys().next().value;
    if (firstKey !== undefined) modelNameCache.delete(firstKey);
  }
  modelNameCache.set(key, value);
}

/**
 * Gets the model name for Prisma from the table name.
 * Prisma uses singular camelCase model names (e.g., 'users' -> 'user').
 *
 * Pure derivation (camelCase + singularize) with a bounded memo cache. For
 * irregular names, set an explicit delegate name instead:
 * `defineModel({ tableName: 'people', table: 'person', ... })` (resolved by
 * {@link resolvePrismaDelegateName}) or `RelationConfig.table` for relations.
 *
 * @param tableName - The table name (e.g., 'users', 'user_profiles', 'order-items')
 * @returns The Prisma model name (e.g., 'user', 'userProfile', 'orderItem')
 */
export async function getModelName(tableName: string): Promise<string> {
  const cached = modelNameCache.get(tableName);
  if (cached) {
    return cached;
  }

  // snake_case / kebab-case → camelCase, then plural → singular
  let name = tableName
    .replace(/[-_](.)/g, (_, char) => char.toUpperCase())
    .replace(/^./, (char) => char.toLowerCase());
  name = await inlineSingular(name);

  cacheModelName(tableName, name);
  return name;
}

/**
 * The slice of a model meta the Prisma adapter needs to resolve a client
 * delegate: the table name plus the optional explicit `table` override
 * (a string delegate name for Prisma — see `Model.table`).
 */
export interface PrismaModelRef {
  tableName: string;
  table?: unknown;
}

/**
 * Resolve the Prisma delegate name for a model meta.
 *
 * Resolution order:
 * 1. Explicit `Model.table` when it is a string (e.g.
 *    `defineModel({ tableName: 'people', table: 'person', ... })`) — the
 *    static wiring for irregular names. This replaced the old module-global
 *    mapping registry, which was per-isolate mutable state that silently
 *    diverged across Workers isolates.
 * 2. The camelCase + singularize derivation from `tableName`.
 */
export async function resolvePrismaDelegateName(model: PrismaModelRef): Promise<string> {
  if (typeof model.table === 'string' && model.table.length > 0) {
    return model.table;
  }
  return getModelName(model.tableName);
}

/**
 * Gets available model names from a Prisma client for error suggestions.
 */
function getAvailablePrismaModels(prisma: PrismaClient): string[] {
  const models: string[] = [];
  for (const key of Object.keys(prisma)) {
    // Skip internal Prisma properties (start with $ or _)
    if (key.startsWith('$') || key.startsWith('_')) {
      continue;
    }
    const value = getClientProperty(prisma, key);
    // Check if it looks like a model (has create method)
    if (value && typeof value === 'object' && 'create' in value) {
      models.push(key);
    }
  }
  return models;
}

/**
 * Finds similar model names for error suggestions using Levenshtein distance.
 */
async function findSimilarModelNames(
  target: string,
  available: string[],
  maxSuggestions = 3,
): Promise<string[]> {
  if (available.length === 0) return [];

  const targetLower = target.toLowerCase();
  const scored = await Promise.all(
    available.map(async (name) => ({
      name,
      distance: await levenshteinDistance(targetLower, name.toLowerCase()),
    })),
  );

  return scored
    .filter((item) => item.distance <= Math.max(3, target.length / 2))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, maxSuggestions)
    .map((item) => item.name);
}

/**
 * Gets a Prisma model from the client with validation.
 * Throws an error with helpful suggestions if the model is not found.
 *
 * @param prisma - The Prisma client
 * @param model - The model meta slice (`tableName` + optional explicit `table` delegate name)
 * @returns The Prisma model operations
 * @throws Error if the model is not found in the Prisma client
 */
export async function getPrismaModel<Row = Record<string, unknown>>(
  prisma: PrismaClient,
  model: PrismaModelRef,
): Promise<PrismaModelOperations<Row>> {
  const modelName = await resolvePrismaDelegateName(model);
  const delegate = getPrismaModelByName<Row>(prisma, modelName);

  if (!delegate) {
    const availableModels = getAvailablePrismaModels(prisma);
    const suggestions = await findSimilarModelNames(modelName, availableModels);

    let errorMessage =
      `Model '${modelName}' not found in Prisma client. ` + `Table name: '${model.tableName}'. `;

    if (suggestions.length > 0) {
      errorMessage += `Did you mean: ${suggestions.map((s) => `'${s}'`).join(', ')}? `;
    }

    if (availableModels.length > 0 && availableModels.length <= 10) {
      errorMessage += `Available models: ${availableModels.join(', ')}. `;
    }

    errorMessage += `You can set an explicit delegate name on the model meta: defineModel({ tableName: '${model.tableName}', table: '<prismaDelegateName>', ... })`;

    // Request-time misconfiguration (called per-request from getModel()) —
    // surface as the 500 CONFIGURATION_ERROR envelope per the error-split
    // doctrine, matching drizzle's getTable.
    throw new ConfigurationException(errorMessage);
  }

  return delegate;
}

/**
 * Builds the Prisma relation-loader adapter for the core orchestrator.
 *
 * - `resolveRelation` resolves the related model delegate. An explicit string
 *   `RelationConfig.table` wins (irregular names); otherwise the delegate name
 *   derives from `config.model` (async because `getModelName` is async).
 *   Returns `null` to skip when the model is not found in the client.
 * - `fetchRelated` issues the one-line `findMany({ where: { [keyField]: { in } } })`
 *   query the batch + single-item loaders share.
 */
function prismaRelationAdapter(prisma: PrismaClient): RelationLoaderAdapter<PrismaModelOperations> {
  return {
    resolveRelation: async (config) =>
      getPrismaModelByName(
        prisma,
        await resolvePrismaDelegateName({ tableName: config.model, table: config.table }),
      ) ?? null,
    // Push the owner-scope into the `where` (instead of post-fetch filtering): the
    // related rows are constrained to the caller's tenant + non-soft-deleted in the
    // query. The core orchestrator still re-filters as a defense-in-depth net.
    fetchRelated: (model, keyField, values, scope) => {
      const where: Record<string, unknown> = { [keyField]: { in: values } };
      if (scope?.tenantField != null && scope.tenantValue != null) {
        where[scope.tenantField] = scope.tenantValue;
      }
      if (scope?.excludeDeletedField != null) {
        where[scope.excludeDeletedField] = null;
      }
      return model.findMany({ where });
    },
  };
}

/**
 * Loads all requested relations for an item.
 * Note: For multiple items, use `batchLoadPrismaRelations` to avoid N+1 queries.
 */
export async function loadPrismaRelations<T extends Record<string, unknown>, M extends MetaInput>(
  prisma: PrismaClient,
  item: T,
  meta: M,
  includeOptions?: IncludeOptions,
): Promise<T> {
  return loadRelationsForItem(item, meta, prismaRelationAdapter(prisma), includeOptions);
}

/**
 * Batch loads relations for multiple items to avoid N+1 queries.
 * Instead of N queries per relation, this uses 1 query per relation using `in` operator.
 */
export async function batchLoadPrismaRelations<
  T extends Record<string, unknown>,
  M extends MetaInput,
>(prisma: PrismaClient, items: T[], meta: M, includeOptions?: IncludeOptions): Promise<T[]> {
  return batchLoadRelations(items, meta, prismaRelationAdapter(prisma), includeOptions);
}

/**
 * Builds the `orderBy` for a sorted list-family read: `order_by`, then the
 * primary key(s) in the same direction as a tie-breaker. The database orders
 * rows that tie on the sort column arbitrarily, and may do so differently per
 * query, so without the tie-breaker an offset walk can repeat a row and skip
 * another. Returns `undefined` when the request is unsorted.
 */
export function buildPrismaOrderBy(
  filters: ListFilters,
  primaryKeys: string[],
): Array<Record<string, 'asc' | 'desc'>> | undefined {
  const orderBy = filters.options.order_by;
  if (!orderBy) return undefined;
  const direction = filters.options.order_by_direction || 'asc';
  const orderFields = [orderBy, ...primaryKeys.filter((key) => key !== orderBy)];
  return orderFields.map((field) => ({ [field]: direction }));
}

/**
 * Options for executing a Prisma list query.
 */
export interface PrismaQueryOptions<Row = Record<string, unknown>> {
  /** The Prisma model operations */
  model: PrismaModelOperations<Row>;
  /** List filters from the request */
  filters: ListFilters;
  /** Search fields for text search (optional) */
  searchFields?: string[];
  /** Soft delete configuration (optional) */
  softDeleteConfig?: { enabled: boolean; field: string };
  /** Default items per page */
  defaultPerPage?: number;
  /** The model's primary-key fields — the ORDER BY tie-breaker ({@link buildPrismaOrderBy}). */
  primaryKeys: string[];
  /** Additional WHERE conditions to merge (optional) */
  additionalWhere?: Record<string, unknown>;
  /**
   * Keyset (cursor) pagination field. When set, a request carrying
   * `cursor`/`limit` options runs the keyset window
   * ({@link buildPrismaKeysetWhere} + `take: n+1`) instead of offset
   * pagination. Only the List endpoint passes this.
   */
  cursorField?: string;
}

/**
 * Result of a Prisma list query.
 */
export interface PrismaQueryResult<Row = Record<string, unknown>> {
  /** The fetched records (in cursor mode: up to `limit + 1` rows) */
  records: Row[];
  /** The WHERE clause used */
  where: Record<string, unknown>;
  /** Total count of matching records (never includes the cursor window) */
  totalCount: number;
  /** Current page number */
  page: number;
  /** Items per page */
  perPage: number;
  /**
   * Present when the keyset window ran instead of offset pagination. The
   * offset fields above are then not meaningful — build the envelope with
   * core's `buildCursorPage` (records are in walk order: descending for a
   * `prev` walk).
   */
  cursor?: { limit: number; applied: boolean; direction: CursorDirection };
}

/**
 * Builds the lexicographic keyset WHERE for a decoded cursor:
 * `OR [{ k1: { gt: v1 } }, { k1: v1, k2: { gt: v2 } }, …]` for a `next` walk
 * and the same with `lt` for a `prev` walk, over the first
 * `cursor.values.length` key fields. A legacy single-value cursor carries its
 * value as a string, so it is coerced to the column's native type.
 */
export function buildPrismaKeysetWhere(
  keyFields: readonly string[],
  cursor: DecodedCursor,
): Record<string, unknown> {
  const op = cursor.direction === 'next' ? 'gt' : 'lt';
  const values = cursor.legacy ? cursor.values.map(coerceValue) : cursor.values;
  const branches: Record<string, unknown>[] = [];
  for (let i = 0; i < values.length; i++) {
    const branch: Record<string, unknown> = {};
    for (let j = 0; j < i; j++) branch[keyFields[j]] = values[j];
    branch[keyFields[i]] = { [op]: values[i] };
    branches.push(branch);
  }
  return branches.length === 1 ? branches[0] : { OR: branches };
}

/**
 * Executes a common Prisma list query with filtering, sorting, and pagination.
 * This helper reduces code duplication across the List and Export endpoints
 * (Search assembles its own search-specific WHERE and stays separate).
 *
 * Cursor mode (when `cursorField` is set and the request carries
 * `cursor`/`limit` options) runs a keyset window over the cursor field plus
 * the primary-key tie-break ({@link buildPrismaKeysetWhere}) with
 * `take: limit + 1` (the surplus row is the has-more sentinel), ordered
 * ascending for a `next` walk and descending for a `prev` walk. It uses a
 * WHERE predicate rather than Prisma's native `cursor` option, so — like the
 * drizzle/memory adapters — a deleted boundary row is tolerated and the
 * cursor field need not be unique. An invalid cursor starts from the
 * beginning.
 *
 * @param options - Query configuration options
 * @returns Query result with records and pagination info
 */
export async function executePrismaQuery<Row = Record<string, unknown>>(
  options: PrismaQueryOptions<Row>,
): Promise<PrismaQueryResult<Row>> {
  const {
    model,
    filters,
    searchFields = [],
    softDeleteConfig,
    defaultPerPage = 20,
    primaryKeys,
    additionalWhere = {},
    cursorField,
  } = options;

  // Build base WHERE clause from filters
  let where: Record<string, unknown> = {
    ...buildPrismaWhere(filters.filters),
    ...additionalWhere,
  };

  // Apply soft delete filter (exclude deleted records by default)
  if (softDeleteConfig?.enabled) {
    const { withDeleted, onlyDeleted } = filters.options;
    if (onlyDeleted) {
      // Show only deleted records
      where[softDeleteConfig.field] = { not: null };
    } else if (!withDeleted) {
      // Exclude deleted records (default)
      where[softDeleteConfig.field] = null;
    }
    // If withDeleted is true, don't add any filter
  }

  // Apply search if search fields are configured
  if (filters.options.search && searchFields.length > 0) {
    const searchConditions = searchFields.map((field) => ({
      [field]: { contains: filters.options.search, mode: 'insensitive' },
    }));
    where = {
      ...where,
      OR: searchConditions,
    };
  }

  // Get total count
  const totalCount = await model.count({ where });

  // Keyset (cursor) window: strictly past the boundary in walk direction.
  if (
    cursorField !== undefined &&
    (filters.options.cursor !== undefined || filters.options.limit !== undefined)
  ) {
    const window = resolveCursorWindow({
      cursor: filters.options.cursor,
      limit: filters.options.limit,
      perPage: filters.options.per_page,
      defaultPerPage,
      cursorField,
      primaryKeys,
    });
    const direction = window.direction === 'prev' ? 'desc' : 'asc';

    const records = await model.findMany({
      where:
        window.cursor === null
          ? where
          : { AND: [where, buildPrismaKeysetWhere(window.keyFields, window.cursor)] },
      orderBy: window.keyFields.map((field) => ({ [field]: direction })),
      take: window.limit + 1,
    });

    return {
      records,
      where,
      totalCount,
      page: 0,
      perPage: window.limit,
      cursor: {
        limit: window.limit,
        applied: window.cursor !== null,
        direction: window.direction,
      },
    };
  }

  // Build orderBy (`order_by` plus the primary-key tie-break)
  const orderBy = buildPrismaOrderBy(filters, primaryKeys);

  // Apply pagination
  const page = filters.options.page || 1;
  const perPage = filters.options.per_page || defaultPerPage;

  // Execute query
  const records = await model.findMany({
    where,
    orderBy,
    skip: (page - 1) * perPage,
    take: perPage,
  });

  // NOTE: total_pages is NOT computed here — the envelope builder
  // `buildOffsetPageInfo({ page, perPage, totalCount })` derives it at every
  // call site (List/Export), so a second computation here would be dead.
  return {
    records,
    where,
    totalCount,
    page,
    perPage,
  };
}

/**
 * Finds an existing record matching `data` on every upsert key.
 *
 * Soft-deleted rows are matched too: upsert-family endpoints restore them on
 * update ("match-and-restore", see core's `applyUpsertRestore`). Shared by
 * Upsert, Import, and BatchUpsert so the matching semantics cannot drift.
 */
export async function findByUpsertKeys<Row>(
  model: PrismaModelOperations<Row>,
  data: Record<string, unknown>,
  upsertKeys: string[],
): Promise<Row | null> {
  const where: Record<string, unknown> = {};
  for (const key of upsertKeys) {
    const value = data[key];
    if (value !== undefined) {
      where[key] = value;
    }
  }

  if (Object.keys(where).length === 0) {
    return null;
  }

  const result = await model.findFirst({ where });
  return result ?? null;
}

/**
 * Escape LIKE wildcard characters so a user-supplied needle reaches
 * Prisma's `contains` as literal text.
 *
 * Despite docs suggesting `contains` is a literal substring match, it
 * compiles to SQL LIKE without escaping user input — `_` (and `%`) act as
 * live single/multi-char wildcards (verified against Postgres 16 via
 * @prisma/adapter-pg). Backslash is escaped first so pre-existing
 * backslashes can't un-escape the wildcard escapes.
 */
export function escapeLikeWildcards(needle: string): string {
  return needle.replace(/\\/g, '\\\\').replace(/[%_]/g, (match) => `\\${match}`);
}
