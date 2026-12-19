import type { Env } from 'hono';
import type {
  AggregateField,
  AggregateOptions,
  AggregateResult,
  FilterCondition,
  InferModelRow,
  ListFilters,
  MetaInput,
  ModelObject,
  PaginatedResult,
  SearchOptions,
  SearchResult,
} from 'hono-crud/internal';
import {
  AggregateEndpoint,
  BulkPatchEndpoint,
  buildIncludeOptions,
  buildOffsetPageInfo,
  CloneEndpoint,
  computeAggregations,
  ExportEndpoint,
  ImportEndpoint,
  isFilterOperator,
  NotFoundException,
  orderAndPageGroups,
  SearchEndpoint,
  searchInMemory,
  UpsertEndpoint,
  VersionCompareEndpoint,
  VersionHistoryEndpoint,
  VersionReadEndpoint,
  VersionRollbackEndpoint,
} from 'hono-crud/internal';
import { getPrismaClient } from './connection';
import {
  applySoftDeleteExclusion,
  batchLoadPrismaRelations,
  buildPrismaOrderBy,
  buildPrismaWhere,
  escapeLikeWildcards,
  executePrismaQuery,
  findByUpsertKeys,
  getPrismaModel,
  type PrismaAggregateRow,
  type PrismaClient,
  type PrismaModelOperations,
} from './helpers';

/**
 * Prisma Search endpoint.
 * Provides full-text search with relevance scoring and highlighting.
 */
export abstract class PrismaSearchEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
> extends SearchEndpoint<E, M> {
  declare prisma?: PrismaClient;

  protected async getModel(): Promise<PrismaModelOperations<InferModelRow<M['model']>>> {
    return getPrismaModel<InferModelRow<M['model']>>(getPrismaClient(this), this._meta.model);
  }

  /**
   * Builds search-specific WHERE clause with search conditions and filters.
   */
  protected buildSearchWhere(
    options: SearchOptions,
    filters: ListFilters,
  ): Record<string, unknown> {
    // Start with base filters
    let where = buildPrismaWhere(filters.filters);

    // Apply soft delete filter (exclude deleted records by default)
    const softDeleteConfig = this.getSoftDeleteConfig();
    if (softDeleteConfig.enabled) {
      const { withDeleted, onlyDeleted } = filters.options;
      if (onlyDeleted) {
        where[softDeleteConfig.field] = { not: null };
      } else if (!withDeleted) {
        where[softDeleteConfig.field] = null;
      }
    }

    // Build search conditions.
    //
    // SECURITY: Prisma's `contains` compiles to SQL LIKE WITHOUT escaping
    // user input — `%`/`_` act as live wildcards (verified against Postgres
    // via @prisma/adapter-pg), so needles are escaped via
    // escapeLikeWildcards to stay literal, matching memory/drizzle search.
    //
    // mode='all' uses token-AND across fields: each query token must appear
    // in AT LEAST ONE configured field. The prior implementation required
    // EVERY field to contain the WHOLE phrase, which made mode='all'
    // effectively unusable for multi-term queries.
    const searchableFields = this.getSearchableFields();
    const fieldsToSearch = options.fields || Object.keys(searchableFields);

    const fieldContains = (field: string, needle: string) => ({
      [field]: {
        contains: escapeLikeWildcards(needle),
        mode: 'insensitive',
      },
    });

    if (fieldsToSearch.length > 0) {
      if (options.mode === 'all') {
        const tokens = options.query.split(/\s+/).filter((t) => t.length > 0);
        if (tokens.length > 0) {
          where = {
            ...where,
            AND: tokens.map((token) => ({
              OR: fieldsToSearch.map((field) => fieldContains(field, token)),
            })),
          };
        }
      } else {
        // 'any' or 'phrase': phrase OR'd across fields (unchanged semantics).
        where = {
          ...where,
          OR: fieldsToSearch.map((field) => fieldContains(field, options.query)),
        };
      }
    }

    return where;
  }

  /**
   * Performs search on database.
   */
  override async search(
    options: SearchOptions,
    filters: ListFilters,
  ): Promise<SearchResult<InferModelRow<M['model']>>> {
    const model = await this.getModel();

    // Build WHERE clause with search conditions and soft delete filtering
    const where = this.buildSearchWhere(options, filters);

    // Get total count
    const totalCount = await model.count({ where });

    const orderBy = buildPrismaOrderBy(filters, this._meta.model.primaryKeys);

    // Pagination (common pattern)
    const page = filters.options.page || 1;
    const perPage = filters.options.per_page || this.defaultPerPage;

    // Execute query
    const records = await model.findMany({
      where,
      orderBy,
      skip: (page - 1) * perPage,
      take: perPage,
    });

    // Score results in memory and generate highlights.
    //
    // For mode='all' the WHERE above already enforces token-AND across
    // fields, so we score with mode='any' to avoid `searchInMemory`'s
    // stricter per-field "all tokens in same field" gate dropping
    // correctly-matched rows. The score is used for ranking only — matching
    // was decided in the database query.
    const scoringOptions = options.mode === 'all' ? { ...options, mode: 'any' as const } : options;
    const searchResults = searchInMemory(records, scoringOptions, this.getSearchableFields());

    // Load relations if requested using batch loading to avoid N+1 queries.
    // Owner-scope the included relations exactly as List/Read do — without this,
    // `?include=` on search/export loads related rows cross-tenant even though
    // the parent rows are scoped (the multi-tenant include-leak class).
    const includeOptions = buildIncludeOptions(
      filters.options.include,
      this.getRelationScope(filters.options.withDeleted),
    );
    const items = searchResults.map((r) => r.item);
    const itemsWithRelations = await batchLoadPrismaRelations(
      getPrismaClient(this),
      items,
      this._meta,
      includeOptions,
    );

    // Map relations back to search results
    const resultsWithRelations = searchResults.map((result, index) => ({
      ...result,
      item: itemsWithRelations[index],
    }));

    return {
      items: resultsWithRelations,
      totalCount,
    };
  }
}

/**
 * Prisma Export endpoint.
 * Exports data in CSV or JSON format with support for filtering and field selection.
 */
export abstract class PrismaExportEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
> extends ExportEndpoint<E, M> {
  declare prisma?: PrismaClient;

  protected async getModel(): Promise<PrismaModelOperations<InferModelRow<M['model']>>> {
    return getPrismaModel<InferModelRow<M['model']>>(getPrismaClient(this), this._meta.model);
  }

  override async list(filters: ListFilters): Promise<PaginatedResult<InferModelRow<M['model']>>> {
    // Execute common query logic
    const queryResult = await executePrismaQuery({
      model: await this.getModel(),
      filters,
      searchFields: this.searchFields,
      softDeleteConfig: this.getSoftDeleteConfig(),
      defaultPerPage: this.defaultPerPage,
      primaryKeys: this._meta.model.primaryKeys,
    });

    // Load relations if requested using batch loading to avoid N+1 queries.
    // Owner-scope the included relations exactly as List/Read do — without this,
    // `?include=` on search/export loads related rows cross-tenant even though
    // the parent rows are scoped (the multi-tenant include-leak class).
    const includeOptions = buildIncludeOptions(
      filters.options.include,
      this.getRelationScope(filters.options.withDeleted),
    );
    const itemsWithRelations = await batchLoadPrismaRelations(
      getPrismaClient(this),
      queryResult.records,
      this._meta,
      includeOptions,
    );

    return {
      result: itemsWithRelations,
      result_info: buildOffsetPageInfo({
        page: queryResult.page,
        perPage: queryResult.perPage,
        totalCount: queryResult.totalCount,
      }),
    };
  }
}

/**
 * Prisma Import endpoint.
 * Imports data from CSV or JSON with support for create and upsert modes.
 */
export abstract class PrismaImportEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
> extends ImportEndpoint<E, M> {
  declare prisma?: PrismaClient;

  protected async getModel(): Promise<PrismaModelOperations<InferModelRow<M['model']>>> {
    return getPrismaModel<InferModelRow<M['model']>>(getPrismaClient(this), this._meta.model);
  }

  /**
   * Finds an existing record by upsert keys.
   */
  override async findExisting(
    data: Partial<ModelObject<M['model']>>,
  ): Promise<InferModelRow<M['model']> | null> {
    return findByUpsertKeys(
      await this.getModel(),
      data as Record<string, unknown>,
      this.getUpsertKeys(),
    );
  }

  /**
   * Creates a new record.
   */
  override async create(
    data: Partial<ModelObject<M['model']>>,
  ): Promise<InferModelRow<M['model']>> {
    const model = await this.getModel();

    // Resolve managed write-time fields (Model.id strategy + timestamps).
    const record = this.applyManagedInsertFields(data as Record<string, unknown>, 'prisma');

    const result = await model.create({ data: record });
    return result;
  }

  /**
   * Updates an existing record.
   */
  override async update(
    existing: InferModelRow<M['model']>,
    data: Partial<ModelObject<M['model']>>,
  ): Promise<InferModelRow<M['model']>> {
    const model = await this.getModel();
    const primaryKey = this._meta.model.primaryKeys[0];

    const result = await model.update({
      where: { [primaryKey]: (existing as Record<string, unknown>)[primaryKey] },
      data: this.applyManagedUpdateFields(data as Record<string, unknown>),
    });

    return result;
  }
}

/**
 * Prisma Upsert endpoint.
 * Creates a record if it doesn't exist, updates it if it does.
 *
 * Supports native Prisma upsert via `useNativeUpsert = true` for atomic operations.
 */
export abstract class PrismaUpsertEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
> extends UpsertEndpoint<E, M> {
  declare prisma?: PrismaClient;
  protected useTransaction = false;

  protected async getModel(): Promise<PrismaModelOperations<InferModelRow<M['model']>>> {
    return getPrismaModel<InferModelRow<M['model']>>(getPrismaClient(this), this._meta.model);
  }

  /**
   * Finds an existing record by upsert keys.
   */
  override async findExisting(
    data: Partial<ModelObject<M['model']>>,
  ): Promise<InferModelRow<M['model']> | null> {
    return findByUpsertKeys(
      await this.getModel(),
      data as Record<string, unknown>,
      this.getUpsertKeys(),
    );
  }

  /**
   * Creates a new record.
   */
  override async create(
    data: Partial<ModelObject<M['model']>>,
  ): Promise<InferModelRow<M['model']>> {
    const model = await this.getModel();

    // Resolve managed write-time fields (Model.id strategy + timestamps).
    const record = this.applyManagedInsertFields(data as Record<string, unknown>, 'prisma');

    const result = await model.create({ data: record });
    return result;
  }

  /**
   * Updates an existing record.
   */
  override async update(
    existing: InferModelRow<M['model']>,
    data: Partial<ModelObject<M['model']>>,
  ): Promise<InferModelRow<M['model']>> {
    const model = await this.getModel();
    const primaryKey = this._meta.model.primaryKeys[0];

    const result = await model.update({
      where: { [primaryKey]: (existing as Record<string, unknown>)[primaryKey] },
      data: this.applyManagedUpdateFields(data as Record<string, unknown>),
    });

    return result;
  }

  /**
   * Performs a native Prisma upsert operation.
   */
  protected override async nativeUpsert(
    data: Partial<ModelObject<M['model']>>,
    _tx?: unknown,
  ): Promise<{ data: InferModelRow<M['model']>; created: boolean }> {
    const model = await this.getModel();
    const upsertKeys = this.getUpsertKeys();
    const primaryKey = this._meta.model.primaryKeys[0];
    const timestamps = this.getTimestampsConfig();

    // Build where clause from upsert keys
    const where: Record<string, unknown> = {};
    for (const key of upsertKeys) {
      const value = (data as Record<string, unknown>)[key];
      if (value !== undefined) {
        where[key] = value;
      }
    }

    // Resolve managed write-time fields for the CREATE branch
    // (Model.id strategy + createdAt/updatedAt).
    const createData = this.applyManagedInsertFields(data as Record<string, unknown>, 'prisma');

    // Build update data - exclude upsert keys and primary key, filter create-only fields
    const updateData: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      if (!upsertKeys.includes(key) && key !== primaryKey) {
        if (!this.createOnlyFields?.includes(key)) {
          updateData[key] = value;
        }
      }
    }
    // `updatedAt` is server-managed on the UPDATE branch — always bump it,
    // ignoring any client-supplied value, and never touch `createdAt`.
    if (timestamps.enabled) {
      updateData[timestamps.updatedAt] = Date.now();
    }

    const result = await model.upsert({
      where,
      create: createData,
      update: Object.keys(updateData).length > 0 ? updateData : {},
    });

    return {
      data: result,
      created: false, // Cannot determine with native upsert
    };
  }
}

/**
 * Prisma Bulk Patch endpoint: `PATCH /resource/bulk` updates every record
 * matching the query-string filters via a single `updateMany`.
 *
 * Soft-deleted records are never bulk-patched (the where clause pins the
 * soft-delete column to `null` when configured), and managed update fields
 * (`updatedAt`) are bumped — same semantics as PrismaBatchUpdate. DB-managed
 * `@updatedAt` columns are bumped by Prisma itself on `updateMany`.
 *
 * Note: `updateMany` returns only a count, so `returnRecords` is not
 * supported on this adapter — the response never includes `records`.
 */
export abstract class PrismaBulkPatchEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
> extends BulkPatchEndpoint<E, M> {
  declare prisma?: PrismaClient;

  protected async getModel(): Promise<PrismaModelOperations<InferModelRow<M['model']>>> {
    return getPrismaModel<InferModelRow<M['model']>>(getPrismaClient(this), this._meta.model);
  }

  /** Where clause shared by countMatching/applyPatch: filters + soft-delete guard. */
  private buildWhere(filters: ListFilters): Record<string, unknown> {
    const where = buildPrismaWhere(filters.filters);

    const softDeleteConfig = this.getSoftDeleteConfig();
    applySoftDeleteExclusion(where, softDeleteConfig);

    return where;
  }

  override async countMatching(filters: ListFilters): Promise<number> {
    const model = await this.getModel();
    return model.count({ where: this.buildWhere(filters) });
  }

  override async applyPatch(
    data: Partial<ModelObject<M['model']>>,
    filters: ListFilters,
  ): Promise<{ updated: number; records?: InferModelRow<M['model']>[] }> {
    const model = await this.getModel();

    const result = await model.updateMany({
      where: this.buildWhere(filters),
      data: this.applyManagedUpdateFields(data as Record<string, unknown>),
    });

    return { updated: result.count };
  }
}

/**
 * Prisma Version History endpoint.
 * Lists all versions for a record.
 */
export abstract class PrismaVersionHistoryEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
> extends VersionHistoryEndpoint<E, M> {
  declare prisma?: PrismaClient;

  protected async getModel(): Promise<PrismaModelOperations<InferModelRow<M['model']>>> {
    return getPrismaModel<InferModelRow<M['model']>>(getPrismaClient(this), this._meta.model);
  }

  protected override async recordExists(lookupValue: string): Promise<boolean> {
    const model = await this.getModel();

    const count = await model.count({
      where: { [this.lookupField]: lookupValue },
    });

    return count > 0;
  }
}

/**
 * Prisma Version Read endpoint.
 * Gets a specific version of a record.
 */
export abstract class PrismaVersionReadEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
> extends VersionReadEndpoint<E, M> {}

/**
 * Prisma Version Compare endpoint.
 * Compares two versions of a record.
 */
export abstract class PrismaVersionCompareEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
> extends VersionCompareEndpoint<E, M> {}

/**
 * Prisma Version Rollback endpoint.
 * Rolls back a record to a previous version.
 */
export abstract class PrismaVersionRollbackEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
> extends VersionRollbackEndpoint<E, M> {
  declare prisma?: PrismaClient;

  protected async getModel(): Promise<PrismaModelOperations<InferModelRow<M['model']>>> {
    return getPrismaModel<InferModelRow<M['model']>>(getPrismaClient(this), this._meta.model);
  }

  override async rollback(
    lookupValue: string,
    versionData: Record<string, unknown>,
    newVersion: number,
  ): Promise<InferModelRow<M['model']>> {
    const model = await this.getModel();
    const versionField = this.getVersioningConfig().field;
    const primaryKey = this._meta.model.primaryKeys[0];

    // Find the existing record
    const existing = await model.findFirst({
      where: { [this.lookupField]: lookupValue },
    });

    if (!existing) {
      throw new NotFoundException(this._meta.model.tableName, lookupValue);
    }

    // Update the record with version data and new version number
    const result = await model.update({
      where: { [primaryKey]: (existing as Record<string, unknown>)[primaryKey] },
      data: {
        ...versionData,
        [versionField]: newVersion,
      },
    });

    return result;
  }
}

/** Fields a request counts by name (`count=<field>`), leaving out the row count (`count=*`). */
function namedCountFields(countFields: string[]): string[] {
  return countFields.filter((field) => field !== '*');
}

/**
 * Whether a request that counts fields by name must still be answered from
 * rows, because the native mapping would answer it differently:
 * - an aggregation carries a custom `alias`, which the native mapping ignores
 *   (it names every value by operation and field);
 * - a counted name starts with `_`. No Prisma field does, and `_all` is the
 *   key under which Prisma's `_count` reports the row count.
 */
function fieldCountNeedsRows(aggregations: AggregateField[]): boolean {
  const counted = aggregations.filter((agg) => agg.operation === 'count' && agg.field !== '*');
  if (counted.length === 0) {
    return false;
  }
  return (
    counted.some((agg) => agg.field.startsWith('_')) ||
    aggregations.some((agg) => Boolean(agg.alias))
  );
}

/**
 * A native group key in a form a JSON response can carry. Prisma returns a
 * BigInt column's value as a JS `bigint`, which `JSON.stringify` rejects, so
 * it becomes its decimal string: exact at any size, and what the in-memory
 * path returns for every group key. Any other value is returned as it is.
 */
function jsonGroupKey(value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

/**
 * A native `_sum` / `_min` / `_max` value as the `number | null` an aggregate
 * result holds. Prisma returns a JS `bigint` for a BigInt column, which
 * `JSON.stringify` rejects, so it becomes a number: exact up to
 * `Number.MAX_SAFE_INTEGER`, the nearest double beyond it. A string would
 * keep every digit, but a value's type would then depend on its size, and a
 * client that reads a number today would get a string once a sum grew past
 * 2^53.
 */
function jsonAggregateValue(value: number | bigint | null): number | null {
  return typeof value === 'bigint' ? Number(value) : value;
}

/**
 * The `_count` argument for a request that counts fields by name:
 * `{ _all: true, <field>: true }`. Prisma reports the row count under `_all`
 * and, under each field, how many rows hold a non-null value for it, in
 * `aggregate` and `groupBy` alike.
 */
function fieldCountSelect(fields: string[]): Record<string, true> {
  const select: Record<string, true> = { _all: true };
  for (const field of fields) {
    select[field] = true;
  }
  return select;
}

/**
 * Maps a per-field `_count` result onto the aliases the request asked for, in
 * request order: `count` for `count=*`, `count<Field>` for a named field. The
 * row count is always in the result (`_all`) but is reported only when asked
 * for; a request without a field count always carries it.
 */
function readFieldCounts(
  count: PrismaAggregateRow['_count'],
  requested: string[],
): Record<string, number> {
  const byField: Record<string, number | undefined> = typeof count === 'object' ? count : {};
  const values: Record<string, number> = {};
  for (const field of requested) {
    if (field === '*') {
      values.count = byField._all ?? 0;
    } else {
      const camelField = field.charAt(0).toUpperCase() + field.slice(1);
      values[`count${camelField}`] = byField[field] ?? 0;
    }
  }
  return values;
}

/**
 * Prisma Aggregate endpoint.
 * Computes aggregations (COUNT, SUM, AVG, MIN, MAX) with GROUP BY support.
 *
 * `count=*`, `count=<field>`, `sum`, `avg`, `min` and `max` run in the database
 * (`aggregate` / `groupBy`). `countDistinct` and `having` read the matching
 * rows and compute in memory, and so does a `count=<field>` request with a
 * custom alias.
 *
 * A BigInt column reaches the response in a form JSON can carry: as a group
 * key it is a string, and its `sum` / `min` / `max` are numbers, rounded to
 * the nearest double beyond `Number.MAX_SAFE_INTEGER`.
 */
export abstract class PrismaAggregateEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
> extends AggregateEndpoint<E, M> {
  declare prisma?: PrismaClient;

  /**
   * Whether to use native Prisma aggregations.
   * Set to false to fall back to in-memory computation.
   * Default: true
   */
  protected useNativeAggregation = true;

  protected async getModel(): Promise<PrismaModelOperations<InferModelRow<M['model']>>> {
    return getPrismaModel<InferModelRow<M['model']>>(getPrismaClient(this), this._meta.model);
  }

  /**
   * Builds the where clause for aggregation queries.
   *
   * Filter operators reach this path UNVALIDATED (unlike the list path, which
   * runs through allow-listed query parsing), so each operator is checked with
   * `isFilterOperator` and conversion is delegated to the canonical
   * `buildPrismaWhere` rather than a duplicated inline switch. A field carrying
   * any unrecognized operator fails CLOSED — it matches NOTHING (`{ in: [] }`)
   * instead of forwarding an arbitrary operator string into the Prisma query.
   */
  protected async buildAggregateWhere(options: AggregateOptions): Promise<Record<string, unknown>> {
    const where: Record<string, unknown> = {};

    // Apply filters
    if (options.filters) {
      const conditions: FilterCondition[] = [];
      const matchNothingFields: string[] = [];

      for (const [field, value] of Object.entries(options.filters)) {
        if (typeof value === 'object' && value !== null) {
          // Operator syntax: { field: { op: value } }
          const ops = Object.entries(value as Record<string, unknown>);
          if (ops.some(([op]) => !isFilterOperator(op))) {
            matchNothingFields.push(field);
            continue;
          }
          for (const [op, opValue] of ops) {
            // `isFilterOperator` narrowed every `op` above.
            if (isFilterOperator(op)) {
              conditions.push({ field, operator: op, value: opValue });
            }
          }
        } else {
          // Simple equality
          conditions.push({ field, operator: 'eq', value });
        }
      }

      Object.assign(where, buildPrismaWhere(conditions));

      // A field with an unrecognized operator matches nothing.
      for (const field of matchNothingFields) {
        where[field] = { in: [] };
      }
    }

    // Exclude soft-deleted rows as an AND conjunct, after the filters. Set as
    // `where[field] = null`, a filter on the soft-delete field would overwrite
    // it and count deleted rows.
    const softDeleteConfig = this.getSoftDeleteConfig();
    if (softDeleteConfig.enabled && !options.withDeleted) {
      const conjuncts: unknown[] = Array.isArray(where.AND) ? where.AND : [];
      where.AND = [...conjuncts, { [softDeleteConfig.field]: null }];
    }

    return where;
  }

  override async aggregate(options: AggregateOptions): Promise<AggregateResult> {
    const model = await this.getModel();
    const where = await this.buildAggregateWhere(options);

    // Fall back to in-memory computation if native aggregation is disabled,
    // for HAVING clauses (not supported by Prisma aggregate), for
    // countDistinct, which Prisma's aggregate / groupBy cannot express, and
    // for a field count the native mapping would answer differently.
    const hasCountDistinct = options.aggregations.some((agg) => agg.operation === 'countDistinct');
    if (
      !this.useNativeAggregation ||
      options.having ||
      hasCountDistinct ||
      fieldCountNeedsRows(options.aggregations)
    ) {
      const records = await model.findMany({ where });
      return computeAggregations(records, options);
    }

    // For groupBy queries, use Prisma's groupBy
    if (options.groupBy?.length) {
      return this.aggregateWithGroupBy(model, where, options);
    }

    // For simple aggregations without groupBy, use Prisma's aggregate method
    return this.aggregateSimple(model, where, options);
  }

  /**
   * Groups aggregation fields by operation type.
   */
  protected groupAggregationsByOperation(
    aggregations: AggregateField[],
  ): Record<AggregateField['operation'], string[]> {
    // Bucket names equal the operation names, so a Record keyed by the closed
    // operation union replaces the switch: adding a new AGGREGATE_OPERATIONS
    // member fails to compile here until it gets a bucket.
    const grouped: Record<AggregateField['operation'], string[]> = {
      sum: [],
      avg: [],
      min: [],
      max: [],
      count: [],
      countDistinct: [],
    };

    for (const agg of aggregations) {
      grouped[agg.operation].push(agg.field);
    }

    return grouped;
  }

  /**
   * Performs aggregation without groupBy using native Prisma aggregate.
   */
  protected async aggregateSimple(
    model: PrismaModelOperations<InferModelRow<M['model']>>,
    where: Record<string, unknown>,
    options: AggregateOptions,
  ): Promise<AggregateResult> {
    const aggregateArgs: Record<string, unknown> = { where };
    const values: Record<string, number | null> = {};

    // Group aggregations by operation type
    const grouped = this.groupAggregationsByOperation(options.aggregations);

    // Always include count. A request that names fields (`count=age`) selects
    // them next to the row count.
    const countedFields = namedCountFields(grouped.count);
    aggregateArgs._count = countedFields.length ? fieldCountSelect(countedFields) : true;

    // Build aggregation fields
    for (const [op, fields] of [
      ['_sum', grouped.sum],
      ['_avg', grouped.avg],
      ['_min', grouped.min],
      ['_max', grouped.max],
    ] as const) {
      if (fields.length) {
        const select: Record<string, boolean> = {};
        for (const field of fields) {
          select[field] = true;
        }
        aggregateArgs[op] = select;
      }
    }

    // Execute native aggregation. `aggregate` is part of PrismaModelOperations,
    // so the resolved model exposes it directly — no delegate re-resolution.
    try {
      const result = await model.aggregate(aggregateArgs);

      // Map results to our format
      if (countedFields.length) {
        Object.assign(values, readFieldCounts(result._count, grouped.count));
      } else if (result._count !== undefined) {
        values.count =
          typeof result._count === 'object' ? (result._count._all ?? 0) : result._count;
      }

      if (result._sum && grouped.sum.length) {
        for (const field of grouped.sum) {
          const camelField = field.charAt(0).toUpperCase() + field.slice(1);
          values[`sum${camelField}`] = jsonAggregateValue(result._sum[field]) ?? 0;
        }
      }

      if (result._avg && grouped.avg.length) {
        for (const field of grouped.avg) {
          const camelField = field.charAt(0).toUpperCase() + field.slice(1);
          values[`avg${camelField}`] = result._avg[field] ?? 0;
        }
      }

      if (result._min && grouped.min.length) {
        for (const field of grouped.min) {
          const camelField = field.charAt(0).toUpperCase() + field.slice(1);
          values[`min${camelField}`] = jsonAggregateValue(result._min[field]);
        }
      }

      if (result._max && grouped.max.length) {
        for (const field of grouped.max) {
          const camelField = field.charAt(0).toUpperCase() + field.slice(1);
          values[`max${camelField}`] = jsonAggregateValue(result._max[field]);
        }
      }

      if (countedFields.length) {
        // A field-count request keeps the envelope the in-memory path gives it
        // on every adapter: `values` alone.
        return { values };
      }
      return { values, groups: [] };
    } catch {
      // Fall back to in-memory computation if native aggregation fails
      const records = await model.findMany({ where });
      return computeAggregations(records, options);
    }
  }

  /**
   * Performs aggregation with groupBy using native Prisma groupBy.
   */
  protected async aggregateWithGroupBy(
    model: PrismaModelOperations<InferModelRow<M['model']>>,
    where: Record<string, unknown>,
    options: AggregateOptions,
  ): Promise<AggregateResult> {
    // Capture once: the caller gates on options.groupBy?.length, but that
    // narrowing does not survive into the map callback below.
    const groupByFields = options.groupBy ?? [];
    const groupByArgs: Record<string, unknown> = {
      by: groupByFields,
      where,
    };

    // Group aggregations by operation type
    const grouped = this.groupAggregationsByOperation(options.aggregations);

    // Build aggregation fields. A request that names fields (`count=age`)
    // selects them next to the row count.
    const countedFields = namedCountFields(grouped.count);
    groupByArgs._count = countedFields.length ? fieldCountSelect(countedFields) : true;

    for (const [op, fields] of [
      ['_sum', grouped.sum],
      ['_avg', grouped.avg],
      ['_min', grouped.min],
      ['_max', grouped.max],
    ] as const) {
      if (fields.length) {
        const select: Record<string, boolean> = {};
        for (const field of fields) {
          select[field] = true;
        }
        groupByArgs[op] = select;
      }
    }

    // Execute native groupBy. `groupBy` is part of PrismaModelOperations, so the
    // resolved model exposes it directly — no delegate re-resolution.
    try {
      const results = await model.groupBy(groupByArgs);

      // Map results to our format
      const groups: Array<{ key: Record<string, unknown>; values: Record<string, number | null> }> =
        results.map((result) => {
          const key: Record<string, unknown> = {};
          const groupValues: Record<string, number | null> = {};

          // Add group key values
          for (const field of groupByFields) {
            key[field] = jsonGroupKey(result[field]);
          }

          // Add count
          if (countedFields.length) {
            Object.assign(groupValues, readFieldCounts(result._count, grouped.count));
          } else {
            groupValues.count =
              typeof result._count === 'object' ? (result._count._all ?? 0) : (result._count ?? 0);
          }

          // Add aggregations
          if (result._sum && grouped.sum.length) {
            for (const field of grouped.sum) {
              const camelField = field.charAt(0).toUpperCase() + field.slice(1);
              groupValues[`sum${camelField}`] = jsonAggregateValue(result._sum[field]) ?? 0;
            }
          }

          if (result._avg && grouped.avg.length) {
            for (const field of grouped.avg) {
              const camelField = field.charAt(0).toUpperCase() + field.slice(1);
              groupValues[`avg${camelField}`] = result._avg[field] ?? 0;
            }
          }

          if (result._min && grouped.min.length) {
            for (const field of grouped.min) {
              const camelField = field.charAt(0).toUpperCase() + field.slice(1);
              groupValues[`min${camelField}`] = jsonAggregateValue(result._min[field]);
            }
          }

          if (result._max && grouped.max.length) {
            for (const field of grouped.max) {
              const camelField = field.charAt(0).toUpperCase() + field.slice(1);
              groupValues[`max${camelField}`] = jsonAggregateValue(result._max[field]);
            }
          }

          return { key, values: groupValues };
        });

      // Native groupBy returns every group unordered; apply orderBy / limit /
      // offset exactly as the in-memory path does.
      const page = orderAndPageGroups(groups, options);

      // A field-count request keeps the envelope the in-memory path gives it on
      // every adapter: the groups, with no overall row count it did not ask for.
      if (countedFields.length) {
        return page;
      }

      // Calculate overall values from groups
      const values: Record<string, number | null> = {
        count: groups.reduce((sum, g) => sum + ((g.values.count as number) || 0), 0),
      };

      return { values, ...page };
    } catch {
      // Fall back to in-memory computation if native groupBy fails
      const records = await model.findMany({ where });
      return computeAggregations(records, options);
    }
  }
}

/**
 * Prisma Clone endpoint.
 *
 * Reads the source row by `lookupField`, lets the base `CloneEndpoint`
 * strip primary keys + `excludeFromClone` fields and apply body overrides,
 * then inserts the result with a freshly-generated primary key.
 *
 * Soft-deleted source rows are not cloneable — the WHERE clause adds a
 * `<field>: null` predicate when the model has soft-delete configured.
 *
 * Composite-PK note: the base class strips ALL primary keys but this
 * implementation only fills `primaryKeys[0]` via `generateId()`. Models with
 * composite primary keys must subclass and override `createClone` to fill the
 * remaining columns.
 *
 * Override `generateId()` to swap UUIDv4 for ULID/snowflake/etc.
 */
export abstract class PrismaCloneEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
> extends CloneEndpoint<E, M> {
  declare prisma?: PrismaClient;

  protected async getModel(): Promise<PrismaModelOperations<InferModelRow<M['model']>>> {
    return getPrismaModel<InferModelRow<M['model']>>(getPrismaClient(this), this._meta.model);
  }

  /** Generates the primary-key value for the cloned row. Defaults to UUIDv4. */
  protected generateId(): string {
    return crypto.randomUUID();
  }

  override async findSource(
    lookupValue: string,
    additionalFilters?: Record<string, string>,
  ): Promise<InferModelRow<M['model']> | null> {
    const model = await this.getModel();
    const softDeleteConfig = this.getSoftDeleteConfig();

    const where: Record<string, unknown> = {
      [this.lookupField]: lookupValue,
      ...additionalFilters,
    };

    applySoftDeleteExclusion(where, softDeleteConfig);

    const result = await model.findFirst({ where });
    if (!result) return null;

    return result;
  }

  override async createClone(data: InferModelRow<M['model']>): Promise<InferModelRow<M['model']>> {
    const model = await this.getModel();

    // Resolve managed write-time fields (Model.id strategy + timestamps).
    // `generateId()` remains the overridable default-branch generator for
    // the `'uuid'`/unset strategy; `function`/`'database'` take precedence.
    const record = this.applyManagedInsertFields(data as Record<string, unknown>, 'prisma', () =>
      this.generateId(),
    );

    const result = await model.create({ data: record });
    return result;
  }
}
