import {
  and as _and,
  or as _or,
  asc,
  between,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notInArray,
  sql,
} from 'drizzle-orm';
import type {
  FilterCondition,
  IncludeOptions,
  ListFilters,
  MetaInput,
  RelatedRecord,
  RelationConfig,
  RelationLoaderAdapter,
} from 'hono-crud/internal';
import {
  ConfigurationException,
  assertNever,
  batchLoadRelations,
  loadRelationsForItem,
  resolveRelationValueAsync,
} from 'hono-crud/internal';
import type { CursorDirection, DecodedCursor } from 'hono-crud/internal';
import { resolveCursorWindow } from 'hono-crud/internal';
import { getDrizzleDb } from './connection';

// ============================================================================
// Local stand-ins for drizzle-orm builder types
// ============================================================================
//
// The adapter's public surface must never name a versioned `drizzle-orm` type
// (Table/Column/SQL), so the API stays decoupled from the ORM version. These
// local structural types model just enough shape to flow through the adapter;
// the real drizzle values satisfy them at runtime, and the few internal call
// sites that hand them back to drizzle's value-imported operators launder
// through `unknown` in their bodies (never in an exported signature).

/**
 * Local stand-in for a drizzle-orm `Table`. Real drizzle tables (and any
 * duck-typed table carrying `_.name`/`_.columns`) satisfy this shape. Shared
 * with `schema-utils.ts`.
 */
export interface DrizzleTable {
  _: { name: string; columns: Record<string, unknown> };
}

/**
 * Local stand-in for a drizzle-orm `Column`.
 *
 * Declares `getSQL()` so a column value is structurally a drizzle `SQLWrapper`,
 * which every operator (`eq`, `isNull`, `inArray`, `asc`, ...) accepts — so
 * columns pass straight into operators with no cast at the call site. The
 * `never` return keeps it opaque.
 */
export interface DrizzleColumn {
  getSQL(): never;
}

/**
 * Local stand-in for a drizzle-orm `SQL` expression. A supertype of the real
 * `SQL`, so operator results widen into it for free; the {@link and}/{@link or}
 * helpers below let condition arrays round-trip without naming a drizzle type.
 */
export interface DrizzleSql {
  getSQL(): unknown;
}

// ============================================================================
// Drizzle Database Types
// ============================================================================

/**
 * Internal query builder interface used for type-safe method calls, generic
 * over the resolved row type `Row`. All Drizzle query builders satisfy this
 * interface at runtime; awaiting one resolves to `Row[]`.
 */
export interface QueryBuilder<Row = unknown> extends PromiseLike<Row[]> {
  where(condition: unknown): QueryBuilder<Row>;
  innerJoin(source: unknown, on: unknown): QueryBuilder<Row>;
  limit(n: number): QueryBuilder<Row>;
  offset(n: number): QueryBuilder<Row>;
  orderBy(...columns: unknown[]): QueryBuilder<Row>;
  set(data: Record<string, unknown>): QueryBuilder<Row>;
  values(data: Record<string, unknown> | Record<string, unknown>[]): QueryBuilder<Row>;
  returning(): QueryBuilder<Row>;
  onConflictDoUpdate(config: {
    target: unknown[];
    set: Record<string, unknown>;
    where?: unknown;
  }): QueryBuilder<Row>;
  onConflictDoNothing(config?: { target?: unknown[] }): QueryBuilder<Row>;
  onDuplicateKeyUpdate(config: { set: Record<string, unknown> }): QueryBuilder<Row>;
}

/**
 * Internal database interface used for type-safe method calls, generic over the
 * resolved row type `Row`. All Drizzle databases (PostgreSQL, MySQL, SQLite)
 * satisfy this interface at runtime.
 */
export interface Database<Row = unknown> {
  select(fields?: Record<string, unknown>): { from(table: DrizzleTable): QueryBuilder<Row> };
  insert(table: DrizzleTable): QueryBuilder<Row>;
  update(table: DrizzleTable): QueryBuilder<Row>;
  delete(table: DrizzleTable): QueryBuilder<Row>;
  transaction<T>(fn: (tx: Database<Row>) => Promise<T>): Promise<T>;
}

/**
 * Casts a database handle to the internal {@link Database} interface for method
 * calls, parametrized over the row type `Row` that queries resolve to. This is
 * the single sanctioned boundary `as`: all Drizzle databases expose these
 * methods at runtime, and the row type is the model's stored row
 * (`InferModelRow<M['model']>`: the table's `$inferSelect` matched
 * structurally), never an imported drizzle-orm type.
 */
export function cast<Row = unknown>(instance: unknown): Database<Row> {
  return instance as Database<Row>;
}

/**
 * Run `fn` inside a Drizzle transaction, owning the `_tx` bookkeeping the verb
 * `handle()` overrides otherwise re-hand-roll: resolves the endpoint's database
 * (`getDrizzleDb`), begins `transaction(...)`, publishes the transaction handle
 * on `self._tx` so hooks and nested writes join it, and clears `_tx` in a
 * `finally` regardless of outcome.
 *
 * `self` is typed `unknown` (duck-typed internally) because `_tx` on the
 * endpoint base class is `protected`, which is incompatible with public
 * structural-type checking — the same reason {@link getDrizzleDb} takes
 * `unknown`. `super.handle()` is lexically bound, so each verb still keeps its
 * own one-line override that passes `() => super.handle()` here.
 */
export function runInTransaction<T>(self: unknown, fn: () => Promise<T>): Promise<T> {
  return cast(getDrizzleDb(self)).transaction(async (tx) => {
    (self as { _tx?: DrizzleDatabaseConstraint })._tx = tx;
    try {
      return await fn();
    } finally {
      (self as { _tx?: DrizzleDatabaseConstraint })._tx = undefined;
    }
  });
}

/**
 * Combine conditions with SQL `AND`. Thin wrapper over drizzle's `and` that
 * speaks the adapter's local {@link DrizzleSql} type so callers never name a
 * drizzle-orm type. `undefined` entries are ignored (drizzle's behavior); the
 * result is `undefined` when no conditions are supplied.
 */
export function and(...conditions: (DrizzleSql | undefined)[]): DrizzleSql | undefined {
  return _and(...(conditions as unknown as Parameters<typeof _and>));
}

/**
 * Combine conditions with SQL `OR`. See {@link and}.
 */
export function or(...conditions: (DrizzleSql | undefined)[]): DrizzleSql | undefined {
  return _or(...(conditions as unknown as Parameters<typeof _or>));
}

/**
 * Push the "exclude soft-deleted rows" predicate (`softDeleteField IS NULL`)
 * onto a WHERE condition list when soft-delete is enabled. Centralizes the
 * per-verb exclude-deleted guard shared by the read/update/delete/find/clone/
 * bulk-patch/aggregate/batch paths so the predicate cannot drift.
 *
 * Not for: restore endpoints (they select ONLY deleted rows via `isNotNull`),
 * the native `ON CONFLICT ... WHERE deletedAt IS NULL` upsert path (documented
 * soft-delete divergence), or the list-path three-way
 * onlyDeleted/withDeleted/default filter (centralized in
 * {@link executeDrizzleListQuery}).
 */
export function pushSoftDeleteExclusion(
  conditions: DrizzleSql[],
  config: { enabled: boolean; field: string },
  getColumnFor: (field: string) => DrizzleColumn,
): void {
  if (config.enabled) {
    conditions.push(isNull(getColumnFor(config.field)));
  }
}

/**
 * Base constraint for Drizzle database types.
 * Your database type must have select, insert, update, delete, and transaction methods.
 *
 * @example
 * ```ts
 * import { drizzle } from 'drizzle-orm/postgres-js';
 * import * as schema from './schema';
 *
 * const database = drizzle(client, { schema });
 *
 * // Pass typeof database as the DB generic parameter
 * class UserCreate extends DrizzleCreateEndpoint<Env, UserMeta, typeof database> {
 *   db = database;  // Full type safety!
 * }
 * ```
 */
export interface DrizzleDatabaseConstraint {
  select: unknown;
  insert: unknown;
  update: unknown;
  delete: unknown;
  transaction: unknown;
}

/**
 * Drizzle SQL dialect identifier used to branch dialect-specific behavior
 * (e.g. native upsert syntax: `ON CONFLICT DO UPDATE` for sqlite/pg vs
 * `ON DUPLICATE KEY UPDATE` for mysql).
 *
 * The default for {@link createDrizzleCrud} is `'sqlite'` (preserves
 * pre-existing portable behavior). Set explicitly when targeting PostgreSQL
 * or MySQL to enable the appropriate code paths.
 */
export const DRIZZLE_DIALECTS = ['sqlite', 'pg', 'mysql'] as const;
export type DrizzleDialect = (typeof DRIZZLE_DIALECTS)[number];

/**
 * Type helper for defining Hono Env with database in Variables.
 * Use this when injecting the database via middleware.
 *
 * The `db` Variables key matches `CONTEXT_KEYS.db` (string value `'db'`), the
 * canonical context slot `getDrizzleDb` reads.
 *
 * @example
 * ```ts
 * import { DrizzleEnv } from '@hono-crud/drizzle';
 *
 * type AppEnv = DrizzleEnv<typeof db>;
 *
 * const app = new Hono<AppEnv>();
 *
 * app.use('*', async (c, next) => {
 *   c.set('db', db); // 'db' is CONTEXT_KEYS.db
 *   await next();
 * });
 *
 * // Endpoints can now access db from context automatically
 * class ProjectCreate extends DrizzleCreateEndpoint<AppEnv, typeof projectMeta> {
 *   _meta = projectMeta;
 *   // No db property needed - comes from context!
 * }
 * ```
 */
export type DrizzleEnv<DB = DrizzleDatabaseConstraint> = {
  Variables: {
    db: DB;
  };
};

/**
 * Gets the Drizzle table from the model.
 *
 * Every call site is a per-request endpoint method, so a missing `table` is
 * request-time misconfiguration — per the error-split doctrine it surfaces as
 * a 500 CONFIGURATION_ERROR envelope, not an unmapped plain Error.
 */
export function getTable<M extends MetaInput>(meta: M): DrizzleTable {
  if (!meta.model.table) {
    throw new ConfigurationException(
      `Model ${meta.model.tableName} does not have a table reference`,
    );
  }
  return meta.model.table as DrizzleTable;
}

/**
 * Gets a column from the table with proper type safety.
 * Uses drizzle-orm's getTableColumns for type-safe column access.
 *
 * @param table - The Drizzle table
 * @param field - The field/column name
 * @returns The column
 * @throws Error if the column is not found in the table
 */
export function getColumn(table: DrizzleTable, field: string): DrizzleColumn {
  const columns = getTableColumns(table as unknown as Parameters<typeof getTableColumns>[0]);
  const column = columns[field];
  if (!column) {
    throw new Error(
      `Column '${field}' not found in table. ` +
        `Available columns: ${Object.keys(columns).join(', ')}`,
    );
  }
  return column as unknown as DrizzleColumn;
}

/**
 * Builds the relation-loader adapter for Drizzle: resolves a relation's
 * {@link DrizzleTable} handle and issues the single `inArray` fetch the core
 * orchestrator drives. Drizzle's query builder satisfies the orchestrator's
 * `PromiseLike<RelatedRecord[]>` `fetchRelated` return.
 */
function drizzleRelationAdapter(
  db: DrizzleDatabaseConstraint,
): RelationLoaderAdapter<DrizzleTable> {
  return {
    resolveRelation: (config) => (config as RelationConfig<DrizzleTable>).table ?? null,
    // Push the owner-scope into the WHERE clause (instead of post-fetch filtering):
    // the related rows are constrained to the caller's tenant + non-soft-deleted in
    // SQL, so cross-tenant rows are never fetched. The core orchestrator still
    // re-filters as a defense-in-depth net.
    fetchRelated: (table, keyField, values, scope) => {
      // Inferred as drizzle's real `SQL[]` (operators return SQLWrapper) so `_and`
      // accepts it — not the local `DrizzleSql` stand-in.
      const conditions = [inArray(getColumn(table, keyField), values)];
      if (scope?.tenantField != null && scope.tenantValue != null) {
        conditions.push(eq(getColumn(table, scope.tenantField), scope.tenantValue));
      }
      if (scope?.excludeDeletedField != null) {
        conditions.push(isNull(getColumn(table, scope.excludeDeletedField)));
      }
      return cast<RelatedRecord>(db)
        .select()
        .from(table)
        .where(conditions.length === 1 ? conditions[0] : _and(...conditions));
    },
  };
}

/**
 * Loads a single related record/collection for a given item using Drizzle
 * queries. Always sets the relation key: hasOne/belongsTo → record-or-null,
 * hasMany → array (including when the gate value is null).
 */
export async function loadDrizzleRelation<T extends Record<string, unknown>>(
  db: DrizzleDatabaseConstraint,
  item: T,
  relationName: string,
  relationConfig: RelationConfig<DrizzleTable>,
): Promise<T> {
  const table = relationConfig.table;
  if (!table) {
    // Can't load relation without table reference
    return item;
  }
  const adapter = drizzleRelationAdapter(db);
  const value = await resolveRelationValueAsync(item, relationConfig, table, adapter.fetchRelated);
  return { ...item, [relationName]: value } as T;
}

/**
 * Loads all requested relations for an item.
 * Note: For multiple items, use `batchLoadDrizzleRelations` to avoid N+1 queries.
 */
export async function loadDrizzleRelations<T extends Record<string, unknown>, M extends MetaInput>(
  db: DrizzleDatabaseConstraint,
  item: T,
  meta: M,
  includeOptions?: IncludeOptions,
): Promise<T> {
  return loadRelationsForItem(item, meta, drizzleRelationAdapter(db), includeOptions);
}

/**
 * Batch loads relations for multiple items to avoid N+1 queries.
 * Instead of N queries per relation, this uses 1 query per relation using inArray().
 */
export async function batchLoadDrizzleRelations<
  T extends Record<string, unknown>,
  M extends MetaInput,
>(
  db: DrizzleDatabaseConstraint,
  items: T[],
  meta: M,
  includeOptions?: IncludeOptions,
): Promise<T[]> {
  return batchLoadRelations(items, meta, drizzleRelationAdapter(db), includeOptions);
}

/**
 * drizzle-orm's `Column` type, derived from the value-imported
 * `getTableColumns` so the public surface needs no `import type` from
 * drizzle-orm. Used only inside {@link buildWhereCondition} to launder the
 * local {@link DrizzleColumn} back to the operand type drizzle's comparison
 * operators (including `like`/`ilike`, which take `Column | SQL`) expect.
 */
type RealColumn = ReturnType<typeof getTableColumns>[string];

/**
 * Builds a where condition from filter conditions.
 *
 * `dialect` drives the `like`/`ilike` substring matching (see
 * {@link substringMatch}); all other operators are dialect-agnostic.
 */
export function buildWhereCondition(
  table: DrizzleTable,
  filter: FilterCondition,
  dialect: DrizzleDialect = 'sqlite',
): DrizzleSql | undefined {
  const column = getColumn(table, filter.field) as unknown as RealColumn;

  switch (filter.operator) {
    case 'eq':
      return eq(column, filter.value);
    case 'ne':
      return ne(column, filter.value);
    case 'gt':
      return gt(column, filter.value);
    case 'gte':
      return gte(column, filter.value);
    case 'lt':
      return lt(column, filter.value);
    case 'lte':
      return lte(column, filter.value);
    case 'in':
      return inArray(column, filter.value as unknown[]);
    case 'nin':
      return notInArray(column, filter.value as unknown[]);
    case 'like':
      // Literal substring match; case behavior follows the database
      // collation. User-supplied `%` is stripped (memory/prisma parity)
      // and `_` is inert — substringMatch has no wildcard surface.
      return substringMatch(column, String(filter.value).replace(/%/g, ''), dialect, {
        caseSensitive: true,
      });
    case 'ilike':
      // Always case-insensitive literal substring match (cross-adapter
      // contract; drizzle-orm's ilike() is PostgreSQL-only SQL).
      return substringMatch(column, String(filter.value).replace(/%/g, ''), dialect);
    case 'null':
      return filter.value ? isNull(column) : isNotNull(column);
    case 'between': {
      const [min, max] = filter.value as [unknown, unknown];
      return between(column, min, max);
    }
    default:
      // Exhaustive over FilterOperator: a new operator must be handled here.
      // Unreachable at runtime — operators are validated upstream
      // (`parseFilterValue` / allow-listed query parsing) before reaching an adapter.
      return assertNever(filter.operator);
  }
}

/**
 * Shape of a `SELECT count(*) AS count` row produced by the Drizzle query
 * builder. The builder returns rows as `unknown`, so this names the one row
 * shape the count queries rely on.
 */
export interface CountRow {
  count: number;
}

/**
 * Read the scalar total from a `SELECT count(*) AS count` result, coercing the
 * driver's value to a number and defaulting to `0` when the result is empty.
 * Centralizes the `as CountRow[]` cast that the count/exists/pagination paths
 * would otherwise repeat at every call site.
 */
export function readCount(result: unknown): number {
  return Number((result as CountRow[])[0]?.count) || 0;
}

/**
 * Options for executing a Drizzle list query.
 */
export interface DrizzleListQueryOptions {
  /** Database (or transaction) handle. */
  db: unknown;
  /** The Drizzle table to query. */
  table: DrizzleTable;
  /** List filters from the request. */
  filters: ListFilters;
  /** SQL dialect (drives the substring-match SQL on the `?search=` path). */
  dialect: DrizzleDialect;
  /** Search fields for the generic `?search=` needle (optional). */
  searchFields?: string[];
  /** Soft delete configuration (optional). */
  softDeleteConfig?: { enabled: boolean; field: string };
  /** Default items per page. */
  defaultPerPage?: number;
  /**
   * The model's primary-key fields. Appended to ORDER BY after `order_by`
   * (same direction) as a tie-breaker, so rows equal on the sort column keep
   * one order across the separate LIMIT/OFFSET statements of a page walk.
   */
  primaryKeys: string[];
  /**
   * Pre-built conditions ANDed into the WHERE clause — the search endpoint's
   * custom search SQL (tsvector or substring-position) plugs in here.
   */
  extraConditions?: DrizzleSql[];
  /**
   * Keyset (cursor) pagination field. When set, a request carrying
   * `cursor`/`limit` options runs the keyset window (lexicographic
   * `(cursorField, pk…) > boundary` — or `<` for a prev cursor — plus
   * `LIMIT n+1`) instead of offset pagination. Only the List endpoint passes
   * this.
   */
  cursorField?: string;
}

/**
 * Result of a Drizzle list query.
 */
export interface DrizzleListQueryResult<Row = Record<string, unknown>> {
  /** The fetched records (in cursor mode: up to `limit + 1` rows). */
  records: Row[];
  /** Total count of matching records (never includes the cursor window condition). */
  totalCount: number;
  /** Current page number. */
  page: number;
  /** Items per page. */
  perPage: number;
  /**
   * Present when the keyset (cursor) window ran instead of offset
   * pagination. The offset fields above are then not meaningful — build the
   * envelope with core's `buildCursorPage` (records are in walk order:
   * descending for a `prev` walk).
   */
  cursor?: { limit: number; applied: boolean; direction: CursorDirection };
}

/**
 * Builds the lexicographic keyset predicate for a decoded cursor:
 * `(k1 > v1) OR (k1 = v1 AND k2 > v2) OR …` for a `next` walk and the same
 * with `<` for a `prev` walk, over the first `cursor.values.length` key
 * fields (a legacy single-value cursor compares the cursor field alone).
 */
export function buildKeysetCondition(
  table: DrizzleTable,
  keyFields: readonly string[],
  cursor: DecodedCursor,
): DrizzleSql {
  const compare = cursor.direction === 'next' ? gt : lt;
  const branches: DrizzleSql[] = [];
  for (let i = 0; i < cursor.values.length; i++) {
    const parts: DrizzleSql[] = [];
    for (let j = 0; j < i; j++) {
      parts.push(eq(getColumn(table, keyFields[j]), cursor.values[j]));
    }
    parts.push(compare(getColumn(table, keyFields[i]), cursor.values[i]));
    branches.push(parts.length === 1 ? parts[0] : and(...parts)!);
  }
  return branches.length === 1 ? branches[0] : or(...branches)!;
}

/**
 * Builds the WHERE clause shared by every list-family read: soft-delete
 * visibility (`withDeleted`/`onlyDeleted`), the request filters (tenant scope
 * included — it arrives as a filter), the generic `?search=` substring needle,
 * and any pre-built extra conditions. Returns `undefined` when nothing
 * constrains the read. Used by {@link executeDrizzleListQuery} and the FTS5
 * search path so their row sets cannot drift.
 */
export function buildDrizzleListWhere(
  options: Pick<
    DrizzleListQueryOptions,
    'table' | 'filters' | 'dialect' | 'searchFields' | 'softDeleteConfig' | 'extraConditions'
  >,
): DrizzleSql | undefined {
  const {
    table,
    filters,
    dialect,
    searchFields = [],
    softDeleteConfig,
    extraConditions = [],
  } = options;

  const conditions: DrizzleSql[] = [];

  // Apply soft delete filter
  if (softDeleteConfig?.enabled) {
    const deletedAtColumn = getColumn(table, softDeleteConfig.field);

    if (filters.options.onlyDeleted) {
      // Show only deleted records
      conditions.push(isNotNull(deletedAtColumn));
    } else if (!filters.options.withDeleted) {
      // Default: exclude deleted records
      conditions.push(isNull(deletedAtColumn));
    }
    // If withDeleted=true, don't add any condition (show all)
  }

  // Apply filters
  for (const filter of filters.filters) {
    const condition = buildWhereCondition(table, filter, dialect);
    if (condition) {
      conditions.push(condition);
    }
  }

  // Apply search. Dialect-native substring match (INSTR/POSITION/LOCATE) —
  // the needle is never injected into a LIKE pattern, so user-supplied `%`
  // and `_` are inert literal characters, aligning with memory/Prisma which
  // use literal substring matching.
  if (filters.options.search && searchFields.length > 0) {
    const needle = filters.options.search;
    const searchConditions = searchFields.map((field) =>
      substringMatch(getColumn(table, field), needle, dialect),
    );
    conditions.push(or(...searchConditions)!);
  }

  conditions.push(...extraConditions);

  return conditions.length > 0 ? and(...conditions) : undefined;
}

/**
 * Executes the common Drizzle list query with filtering, search, sorting, and
 * pagination — the drizzle mirror of the prisma adapter's
 * `executePrismaQuery`. Shared by the List, Search, and Export endpoints so
 * the query semantics cannot drift.
 *
 * Cursor mode (when `cursorField` is set and the request carries
 * `cursor`/`limit` options) applies a lexicographic keyset predicate over the
 * cursor column plus the primary-key tie-break ({@link buildKeysetCondition})
 * and overfetches one row as the has-more sentinel. A `next` walk orders the
 * key fields ascending; a `prev` walk orders them descending (nearest rows
 * first) and core's `buildCursorPage` reverses the page. An invalid cursor
 * starts from the beginning; a deleted boundary row is tolerated.
 */
export async function executeDrizzleListQuery<Row = Record<string, unknown>>(
  options: DrizzleListQueryOptions,
): Promise<DrizzleListQueryResult<Row>> {
  const {
    db,
    table,
    filters,
    dialect,
    searchFields = [],
    softDeleteConfig,
    defaultPerPage = 20,
    primaryKeys,
    extraConditions = [],
    cursorField,
  } = options;

  const whereClause = buildDrizzleListWhere({
    table,
    filters,
    dialect,
    searchFields,
    softDeleteConfig,
    extraConditions,
  });

  // Get total count using COUNT(*). The keyset window condition is
  // intentionally NOT part of the count — total_count always reflects the
  // full filtered set.
  const countResult = await cast(db)
    .select({ count: sql<number>`count(*)` })
    .from(table)
    .where(whereClause);

  const totalCount = readCount(countResult);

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
    const fetchWhere =
      window.cursor === null
        ? whereClause
        : and(whereClause, buildKeysetCondition(table, window.keyFields, window.cursor));
    const orderFn = window.direction === 'prev' ? desc : asc;
    const records = await cast<Row>(db)
      .select()
      .from(table)
      .where(fetchWhere)
      .orderBy(...window.keyFields.map((field) => orderFn(getColumn(table, field))))
      .limit(window.limit + 1);
    return {
      records,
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

  // Build main query
  let query = cast<Row>(db).select().from(table).where(whereClause);

  // Apply sorting. The engine orders rows that tie on `order_by` arbitrarily,
  // and may do so differently per statement, so the primary key breaks ties
  // (same direction) — otherwise an offset walk can repeat a row and skip
  // another.
  const orderBy = filters.options.order_by;
  if (orderBy) {
    const orderFn = filters.options.order_by_direction === 'desc' ? desc : asc;
    const orderFields = [orderBy, ...primaryKeys.filter((key) => key !== orderBy)];
    query = query.orderBy(...orderFields.map((field) => orderFn(getColumn(table, field))));
  }

  // Apply offset pagination
  const page = filters.options.page || 1;
  const perPage = filters.options.per_page || defaultPerPage;
  const records = await query.limit(perPage).offset((page - 1) * perPage);

  // NOTE: total_pages is NOT computed here — the envelope builder
  // `buildOffsetPageInfo({ page, perPage, totalCount })` derives it at every
  // call site (List/Search/Export), so a second computation here would be
  // dead. See CLAUDE.md upsert/pagination single-source rules.
  return {
    records,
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
 * Native ON CONFLICT paths cannot go through this helper and may diverge —
 * see the `nativeUpsert` / `nativeBatchUpsert` docs.
 */
export async function findByUpsertKeys<Row>(
  db: unknown,
  table: DrizzleTable,
  getColumnFor: (field: string) => DrizzleColumn,
  data: Record<string, unknown>,
  upsertKeys: string[],
): Promise<Row | null> {
  const conditions: DrizzleSql[] = [];
  for (const key of upsertKeys) {
    const value = data[key];
    if (value !== undefined) {
      conditions.push(eq(getColumnFor(key), value));
    }
  }

  if (conditions.length === 0) {
    return null;
  }

  const result = await cast<Row>(db)
    .select()
    .from(table)
    .where(and(...conditions))
    .limit(1);

  return result[0] || null;
}

/**
 * Emit a dialect-correct substring-match SQL expression.
 *
 * By using the native substring-position function for each dialect, the
 * needle is never injected into a LIKE pattern, so LIKE wildcards (`%`,
 * `_`) and the LIKE escape character lose their special meaning entirely —
 * no wildcard surface means no escape needed.
 *
 * Case-insensitive (default) dialect mapping:
 *   - `'sqlite'` → `INSTR(LOWER(col), LOWER(needle)) > 0`
 *   - `'pg'`     → `POSITION(LOWER(needle) IN LOWER(col)) > 0`
 *   - `'mysql'`  → `LOCATE(LOWER(needle), LOWER(col)) > 0`
 *
 * With `caseSensitive: true` the LOWER() wrapping is dropped, so case
 * behavior follows the database collation (binary on sqlite/pg, the
 * column collation on mysql) — matching the cross-adapter `like`
 * contract on FilterOperator.
 *
 * All three functions return a 1-based position (or 0 for "not found"),
 * so `> 0` is the dialect-agnostic predicate that means "needle is a
 * substring of col".
 */
export function substringMatch(
  col: DrizzleColumn | DrizzleSql,
  needle: string,
  dialect: DrizzleDialect,
  options?: { caseSensitive?: boolean },
): DrizzleSql {
  if (options?.caseSensitive) {
    switch (dialect) {
      case 'pg':
        return sql`POSITION(${needle} IN ${col}) > 0`;
      case 'mysql':
        return sql`LOCATE(${needle}, ${col}) > 0`;
      default:
        // 'sqlite' (default)
        return sql`INSTR(${col}, ${needle}) > 0`;
    }
  }
  switch (dialect) {
    case 'pg':
      return sql`POSITION(LOWER(${needle}) IN LOWER(${col})) > 0`;
    case 'mysql':
      return sql`LOCATE(LOWER(${needle}), LOWER(${col})) > 0`;
    default:
      // 'sqlite' (default)
      return sql`INSTR(LOWER(${col}), LOWER(${needle})) > 0`;
  }
}
