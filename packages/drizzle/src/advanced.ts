import { asc, desc, eq, getTableColumns, getTableName, isNull, sql } from 'drizzle-orm';
import type { Env } from 'hono';
import { UpsertEndpoint } from 'hono-crud/internal';
import { BatchUpsertEndpoint } from 'hono-crud/internal';
import { BulkPatchEndpoint } from 'hono-crud/internal';
import { CloneEndpoint } from 'hono-crud/internal';
import {
  VersionCompareEndpoint,
  VersionHistoryEndpoint,
  VersionReadEndpoint,
  VersionRollbackEndpoint,
} from 'hono-crud/internal';
import { AggregateEndpoint, computeAggregations } from 'hono-crud/internal';
import { buildIncludeOptions, buildOffsetPageInfo } from 'hono-crud/internal';
import { isFilterOperator } from 'hono-crud/internal';
import { ConfigurationException, SearchEndpoint, searchInMemory } from 'hono-crud/internal';
import { ExportEndpoint } from 'hono-crud/internal';
import { ImportEndpoint } from 'hono-crud/internal';
import type {
  AggregateOptions,
  AggregateResult,
  ListFilters,
  MetaInput,
  PaginatedResult,
  SearchFieldConfig,
  SearchOptions,
  SearchResult,
  SearchResultItem,
} from 'hono-crud/internal';
import type { InferModelRow, ModelObject } from 'hono-crud/internal';
import { getDrizzleDb } from './connection';
import {
  FTS5_RANK_KEY,
  FTS5_SNIPPET_KEY,
  type Fts5Index,
  type Fts5PrefixMatch,
  buildFts5Hits,
  buildFts5Match,
  fts5MinScoreToRank,
  fts5RankToScore,
  renderFts5Snippet,
} from './fts5';
import {
  type DrizzleColumn,
  type DrizzleDatabaseConstraint,
  type DrizzleDialect,
  type DrizzleSql,
  type DrizzleTable,
  and,
  batchLoadDrizzleRelations,
  buildDrizzleListWhere,
  buildWhereCondition,
  cast,
  executeDrizzleListQuery,
  findByUpsertKeys,
  getColumn,
  getTable,
  or,
  pushSoftDeleteExclusion,
  readCount,
  substringMatch,
} from './helpers';
import { resolveTimestampValue } from './timestamps';

export { substringMatch } from './helpers';

/**
 * Split a search query into whitespace-delimited tokens for the
 * SQL pre-filter used by `mode='all'`. Empty tokens are dropped.
 *
 * Final relevance scoring still happens in-memory via
 * `searchInMemory`, which applies stopword filtering and tokenizes
 * with its own rules — this function only narrows the SQL result
 * set so the pre-filter is consistent with the abstract layer's
 * notion of "all tokens must match".
 */
function tokenizeForSearch(query: string): string[] {
  return query.split(/\s+/).filter((t) => t.length > 0);
}

/**
 * Drizzle Upsert endpoint.
 * Creates a record if it doesn't exist, updates it if it does.
 */
export abstract class DrizzleUpsertEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
  DB extends DrizzleDatabaseConstraint = DrizzleDatabaseConstraint,
> extends UpsertEndpoint<E, M> {
  /** Drizzle database instance. Can be undefined if using context injection. */
  db?: DB;

  /**
   * SQL dialect of the underlying Drizzle database.
   *
   * Used to branch dialect-specific behavior — currently the native upsert
   * path (`ON CONFLICT DO UPDATE` for sqlite/pg vs `ON DUPLICATE KEY UPDATE`
   * for mysql). Set via {@link createDrizzleCrud}'s `options.dialect`, or
   * override in your subclass. Defaults to `'sqlite'` for backward
   * compatibility with pre-existing portable behavior.
   */
  protected dialect: DrizzleDialect = 'sqlite';

  /** Gets the database instance from property or context. */
  protected getDb(): DB {
    return getDrizzleDb(this) as DB;
  }

  protected getTable(): DrizzleTable {
    return getTable(this._meta);
  }

  /** Column-aware managed timestamp (Date / epoch ms / ISO string) — see `timestamps.ts`. */
  protected override managedTimestampValue(field: string): unknown {
    return resolveTimestampValue(getColumn(this.getTable(), field));
  }

  protected getColumn(field: string): DrizzleColumn {
    return getColumn(this.getTable(), field);
  }

  override async findExisting(
    data: Partial<ModelObject<M['model']>>,
  ): Promise<InferModelRow<M['model']> | null> {
    return findByUpsertKeys(
      this.getDb(),
      this.getTable(),
      (field) => this.getColumn(field),
      data as Record<string, unknown>,
      this.getUpsertKeys(),
    );
  }

  override async create(
    data: Partial<ModelObject<M['model']>>,
  ): Promise<InferModelRow<M['model']>> {
    const table = this.getTable();

    // Resolve managed write-time fields (Model.id strategy + timestamps).
    const record = this.applyManagedInsertFields(data as Record<string, unknown>, 'drizzle');

    const result = await cast<InferModelRow<M['model']>>(this.getDb())
      .insert(table)
      .values(record)
      .returning();

    return result[0];
  }

  override async update(
    existing: InferModelRow<M['model']>,
    data: Partial<ModelObject<M['model']>>,
  ): Promise<InferModelRow<M['model']>> {
    const table = this.getTable();
    const pk = this._meta.model.primaryKeys[0];
    const pkValue = (existing as Record<string, unknown>)[pk];

    const result = await cast<InferModelRow<M['model']>>(this.getDb())
      .update(table)
      .set(this.applyManagedUpdateFields(data as Record<string, unknown>))
      .where(eq(this.getColumn(pk), pkValue))
      .returning();

    return result[0];
  }

  /**
   * Performs a native database upsert using ON CONFLICT DO UPDATE (PostgreSQL/SQLite)
   * or ON DUPLICATE KEY UPDATE (MySQL).
   *
   * Note: This method cannot accurately determine if the record was created or updated.
   * The `created` flag is set to `false` by default. If you need accurate create/update
   * tracking, use the standard upsert pattern (useNativeUpsert = false).
   *
   * Soft-delete divergence from the standard path: the standard upsert
   * matches a soft-deleted row and restores it ("match-and-restore"),
   * whereas this native path guards DO UPDATE with `WHERE deletedAt IS
   * NULL` — a conflict with a soft-deleted row neither inserts nor
   * updates and returns no row. This is a raw-SQL limitation, documented
   * rather than unified.
   */
  protected override async nativeUpsert(
    data: Partial<ModelObject<M['model']>>,
    _tx?: unknown,
  ): Promise<{ data: InferModelRow<M['model']>; created: boolean }> {
    const table = this.getTable();
    const upsertKeys = this.getUpsertKeys();
    const primaryKey = this._meta.model.primaryKeys[0];
    const softDeleteConfig = this.getSoftDeleteConfig();
    const timestamps = this.getTimestampsConfig();

    // Resolve managed write-time fields for the INSERT branch
    // (Model.id strategy + createdAt/updatedAt).
    const record = this.applyManagedInsertFields(data as Record<string, unknown>, 'drizzle');

    // Build the set clause for update - exclude upsert keys and primary key
    const updateSet: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      if (!upsertKeys.includes(key) && key !== primaryKey) {
        // Filter out create-only fields for update
        if (!this.createOnlyFields?.includes(key)) {
          updateSet[key] = value;
        }
      }
    }
    // `updatedAt` is server-managed on the DO UPDATE branch — always bump it,
    // ignoring any client-supplied value, and never touch `createdAt`.
    if (timestamps.enabled) {
      updateSet[timestamps.updatedAt] = Date.now();
    }

    // Get the target columns for conflict detection
    const targetColumns = upsertKeys.map((key) => this.getColumn(key));

    // Build condition for soft delete - only update non-deleted records
    let whereCondition: DrizzleSql | undefined;
    if (softDeleteConfig.enabled) {
      whereCondition = isNull(this.getColumn(softDeleteConfig.field));
    }

    const setClause: Record<string, unknown> =
      Object.keys(updateSet).length > 0
        ? updateSet
        : { [primaryKey]: sql`${this.getColumn(primaryKey)}` };

    const insertQuery = cast<InferModelRow<M['model']>>(this.getDb()).insert(table).values(record);

    // Dialect-driven upsert: MySQL uses `ON DUPLICATE KEY UPDATE`, every
    // other supported dialect (sqlite, pg) uses `ON CONFLICT DO UPDATE`.
    // Upstream driver errors bubble — no broad catch.
    if (this.dialect === 'mysql') {
      const result = await insertQuery.onDuplicateKeyUpdate({ set: setClause }).returning();

      return {
        data: result[0],
        created: false, // Cannot accurately determine with native upsert
      };
    }

    const result = await insertQuery
      .onConflictDoUpdate({
        target: targetColumns,
        set: setClause,
        where: whereCondition,
      })
      .returning();

    return {
      data: result[0],
      created: false, // Cannot accurately determine with native upsert
    };
  }
}

/**
 * Drizzle Batch Upsert endpoint.
 */
export abstract class DrizzleBatchUpsertEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
  DB extends DrizzleDatabaseConstraint = DrizzleDatabaseConstraint,
> extends BatchUpsertEndpoint<E, M> {
  /** Drizzle database instance. Can be undefined if using context injection. */
  db?: DB;

  /**
   * SQL dialect of the underlying Drizzle database. See
   * {@link DrizzleUpsertEndpoint.dialect} for full semantics.
   */
  protected dialect: DrizzleDialect = 'sqlite';

  /** Gets the database instance from property or context. */
  protected getDb(): DB {
    return getDrizzleDb(this) as DB;
  }

  protected getTable(): DrizzleTable {
    return getTable(this._meta);
  }

  /** Column-aware managed timestamp (Date / epoch ms / ISO string) — see `timestamps.ts`. */
  protected override managedTimestampValue(field: string): unknown {
    return resolveTimestampValue(getColumn(this.getTable(), field));
  }

  protected getColumn(field: string): DrizzleColumn {
    return getColumn(this.getTable(), field);
  }

  override async findExisting(
    data: Partial<ModelObject<M['model']>>,
  ): Promise<InferModelRow<M['model']> | null> {
    return findByUpsertKeys(
      this.getDb(),
      this.getTable(),
      (field) => this.getColumn(field),
      data as Record<string, unknown>,
      this.getUpsertKeys(),
    );
  }

  override async create(
    data: Partial<ModelObject<M['model']>>,
  ): Promise<InferModelRow<M['model']>> {
    const table = this.getTable();

    // Resolve managed write-time fields (Model.id strategy + timestamps).
    const record = this.applyManagedInsertFields(data as Record<string, unknown>, 'drizzle');

    const result = await cast<InferModelRow<M['model']>>(this.getDb())
      .insert(table)
      .values(record)
      .returning();

    return result[0];
  }

  override async update(
    existing: InferModelRow<M['model']>,
    data: Partial<ModelObject<M['model']>>,
  ): Promise<InferModelRow<M['model']>> {
    const table = this.getTable();
    const pk = this._meta.model.primaryKeys[0];
    const pkValue = (existing as Record<string, unknown>)[pk];

    const result = await cast<InferModelRow<M['model']>>(this.getDb())
      .update(table)
      .set(this.applyManagedUpdateFields(data as Record<string, unknown>))
      .where(eq(this.getColumn(pk), pkValue))
      .returning();

    return result[0];
  }

  /**
   * Performs a native database batch upsert using ON CONFLICT DO UPDATE (PostgreSQL/SQLite)
   * or ON DUPLICATE KEY UPDATE (MySQL).
   *
   * Note: This method cannot accurately determine which records were created vs updated.
   * All records are marked as `created: false`. If you need accurate tracking,
   * use the standard batch upsert pattern (useNativeUpsert = false).
   *
   * Soft-delete divergence from the standard path: the standard batch
   * upsert matches soft-deleted rows and restores them
   * ("match-and-restore"), whereas this native path's DO UPDATE has no
   * soft-delete guard — a conflict with a soft-deleted row overwrites its
   * data WITHOUT clearing the soft-delete field. This is a raw-SQL
   * limitation, documented rather than unified.
   */
  protected override async nativeBatchUpsert(
    items: Partial<ModelObject<M['model']>>[],
    _tx?: unknown,
  ): Promise<{
    items: Array<{ data: InferModelRow<M['model']>; created: boolean; index: number }>;
    createdCount: number;
    updatedCount: number;
    totalCount: number;
    errors?: Array<{ index: number; error: string }>;
  }> {
    if (items.length === 0) {
      return {
        items: [],
        createdCount: 0,
        updatedCount: 0,
        totalCount: 0,
      };
    }

    const table = this.getTable();
    const upsertKeys = this.getUpsertKeys();
    const primaryKey = this._meta.model.primaryKeys[0];
    const timestamps = this.getTimestampsConfig();

    // Resolve managed write-time fields for the INSERT branch of every row
    // (Model.id strategy + createdAt/updatedAt).
    const records = items.map((item) =>
      this.applyManagedInsertFields(item as Record<string, unknown>, 'drizzle'),
    );

    // Build the set clause for update - exclude upsert keys and primary key
    // Use the first item as template for update fields
    const updateSet: Record<string, unknown> = {};
    const firstItem = items[0];
    for (const key of Object.keys(firstItem as Record<string, unknown>)) {
      if (!upsertKeys.includes(key) && key !== primaryKey) {
        // Filter out create-only fields for update
        if (!this.createOnlyFields?.includes(key)) {
          // Use sql placeholder to reference the excluded row
          updateSet[key] = sql`excluded.${sql.identifier(key)}`;
        }
      }
    }
    // `updatedAt` is server-managed on the DO UPDATE branch — always bump it
    // to a fresh server timestamp, never touch `createdAt`.
    if (timestamps.enabled) {
      updateSet[timestamps.updatedAt] = Date.now();
    }

    // Get the target columns for conflict detection
    const targetColumns = upsertKeys.map((key) => this.getColumn(key));

    const setClause: Record<string, unknown> =
      Object.keys(updateSet).length > 0
        ? updateSet
        : { [primaryKey]: sql`${this.getColumn(primaryKey)}` };

    const insertQuery = cast<InferModelRow<M['model']>>(this.getDb()).insert(table).values(records);

    // Dialect-driven upsert: MySQL uses `ON DUPLICATE KEY UPDATE`, every
    // other supported dialect (sqlite, pg) uses `ON CONFLICT DO UPDATE`.
    // Upstream driver errors bubble — no broad catch.
    const result = await (this.dialect === 'mysql'
      ? insertQuery.onDuplicateKeyUpdate({ set: setClause })
      : insertQuery.onConflictDoUpdate({
          target: targetColumns,
          set: setClause,
        })
    ).returning();

    return {
      items: result.map((data, index) => ({
        data,
        created: false, // Cannot determine with native upsert
        index,
      })),
      createdCount: 0, // Cannot determine with native upsert
      updatedCount: result.length, // Assume all were updates (conservative)
      totalCount: result.length,
    };
  }
}

/**
 * Drizzle Bulk Patch endpoint: `PATCH /resource/bulk` updates every record
 * matching the query-string filters in a single `UPDATE ... WHERE`.
 *
 * Soft-deleted records are never bulk-patched (the WHERE clause adds
 * `IS NULL` on the soft-delete column when configured), and managed update
 * fields (`updatedAt`) are bumped — same semantics as DrizzleBatchUpdate.
 */
export abstract class DrizzleBulkPatchEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
  DB extends DrizzleDatabaseConstraint = DrizzleDatabaseConstraint,
> extends BulkPatchEndpoint<E, M> {
  /** Drizzle database instance. Can be undefined if using context injection. */
  db?: DB;

  /**
   * SQL dialect of the underlying Drizzle database. Drives the
   * `like`/`ilike` substring matching in filter conditions.
   */
  protected dialect: DrizzleDialect = 'sqlite';

  /** Gets the database instance from property or context. */
  protected getDb(): DB {
    return getDrizzleDb(this) as DB;
  }

  protected getTable(): DrizzleTable {
    return getTable(this._meta);
  }

  /** Column-aware managed timestamp (Date / epoch ms / ISO string) — see `timestamps.ts`. */
  protected override managedTimestampValue(field: string): unknown {
    return resolveTimestampValue(getColumn(this.getTable(), field));
  }

  protected getColumn(field: string): DrizzleColumn {
    return getColumn(this.getTable(), field);
  }

  /** WHERE clause shared by countMatching/applyPatch: filters + soft-delete guard. */
  private buildConditions(filters: ListFilters): DrizzleSql[] {
    const table = this.getTable();
    const conditions: DrizzleSql[] = [];

    for (const filter of filters.filters) {
      const condition = buildWhereCondition(table, filter, this.dialect);
      if (condition) {
        conditions.push(condition);
      }
    }

    const softDeleteConfig = this.getSoftDeleteConfig();
    pushSoftDeleteExclusion(conditions, softDeleteConfig, (field) => this.getColumn(field));

    return conditions;
  }

  override async countMatching(filters: ListFilters): Promise<number> {
    const conditions = this.buildConditions(filters);

    const result = await cast<InferModelRow<M['model']>>(this.getDb())
      .select({ count: sql<number>`count(*)` })
      .from(this.getTable())
      .where(and(...conditions));

    return readCount(result);
  }

  override async applyPatch(
    data: Partial<ModelObject<M['model']>>,
    filters: ListFilters,
  ): Promise<{ updated: number; records?: InferModelRow<M['model']>[] }> {
    const conditions = this.buildConditions(filters);

    const result = await cast<InferModelRow<M['model']>>(this.getDb())
      .update(this.getTable())
      .set(this.applyManagedUpdateFields(data as Record<string, unknown>))
      .where(and(...conditions))
      .returning();

    return { updated: result.length, records: result };
  }
}

/**
 * Shared owner-scoped existence check for the Drizzle version endpoints: counts
 * rows on the MAIN table matching the id and (when multi-tenant) the tenant
 * field, so a record in another tenant reads as absent → 404. Owning the record
 * implies owning its versions (recordIds are unique), so scoping this one gate
 * keeps history/read/compare/rollback private without changing the store.
 */
async function drizzleVersionRecordExists(
  db: unknown,
  table: DrizzleTable,
  idColumn: DrizzleColumn,
  lookupValue: string,
  tenantScope: { field: string; value: string } | undefined,
): Promise<boolean> {
  const where = tenantScope
    ? and(eq(idColumn, lookupValue), eq(getColumn(table, tenantScope.field), tenantScope.value))
    : eq(idColumn, lookupValue);

  const result = await cast<Record<string, unknown>>(db)
    .select({ count: sql<number>`count(*)` })
    .from(table)
    .where(where);

  return readCount(result) > 0;
}

/**
 * Drizzle Version History endpoint.
 * Lists all versions for a record (owner-scoped parent-record check).
 */
export abstract class DrizzleVersionHistoryEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
  DB extends DrizzleDatabaseConstraint = DrizzleDatabaseConstraint,
> extends VersionHistoryEndpoint<E, M> {
  /** Drizzle database instance. Can be undefined if using context injection. */
  db?: DB;

  /** Gets the database instance from property or context. */
  protected getDb(): DB {
    return getDrizzleDb(this) as DB;
  }

  protected getTable(): DrizzleTable {
    return getTable(this._meta);
  }

  protected getColumn(field: string): DrizzleColumn {
    return getColumn(this.getTable(), field);
  }

  protected override async recordExists(
    lookupValue: string,
    tenantScope?: { field: string; value: string },
  ): Promise<boolean> {
    return drizzleVersionRecordExists(
      this.getDb(),
      this.getTable(),
      this.getColumn('id'),
      lookupValue,
      tenantScope,
    );
  }
}

/**
 * Drizzle Version Read endpoint.
 * Gets a specific version of a record. Owner-scopes the parent-record existence
 * check so another tenant's version is 404.
 */
export abstract class DrizzleVersionReadEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
  DB extends DrizzleDatabaseConstraint = DrizzleDatabaseConstraint,
> extends VersionReadEndpoint<E, M> {
  /** Drizzle database instance. Can be undefined if using context injection. */
  db?: DB;

  protected getDb(): DB {
    return getDrizzleDb(this) as DB;
  }

  protected getTable(): DrizzleTable {
    return getTable(this._meta);
  }

  protected getColumn(field: string): DrizzleColumn {
    return getColumn(this.getTable(), field);
  }

  protected override async recordExists(
    lookupValue: string,
    tenantScope?: { field: string; value: string },
  ): Promise<boolean> {
    return drizzleVersionRecordExists(
      this.getDb(),
      this.getTable(),
      this.getColumn('id'),
      lookupValue,
      tenantScope,
    );
  }
}

/**
 * Drizzle Version Compare endpoint.
 * Compares two versions of a record (owner-scoped parent-record check).
 */
export abstract class DrizzleVersionCompareEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
  DB extends DrizzleDatabaseConstraint = DrizzleDatabaseConstraint,
> extends VersionCompareEndpoint<E, M> {
  /** Drizzle database instance. Can be undefined if using context injection. */
  db?: DB;

  protected getDb(): DB {
    return getDrizzleDb(this) as DB;
  }

  protected getTable(): DrizzleTable {
    return getTable(this._meta);
  }

  protected getColumn(field: string): DrizzleColumn {
    return getColumn(this.getTable(), field);
  }

  protected override async recordExists(
    lookupValue: string,
    tenantScope?: { field: string; value: string },
  ): Promise<boolean> {
    return drizzleVersionRecordExists(
      this.getDb(),
      this.getTable(),
      this.getColumn('id'),
      lookupValue,
      tenantScope,
    );
  }
}

/**
 * Drizzle Version Rollback endpoint.
 * Rolls back a record to a previous version (owner-scoped before mutating).
 */
export abstract class DrizzleVersionRollbackEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
  DB extends DrizzleDatabaseConstraint = DrizzleDatabaseConstraint,
> extends VersionRollbackEndpoint<E, M> {
  /** Drizzle database instance. Can be undefined if using context injection. */
  db?: DB;

  /** Gets the database instance from property or context. */
  protected getDb(): DB {
    return getDrizzleDb(this) as DB;
  }

  protected getTable(): DrizzleTable {
    return getTable(this._meta);
  }

  protected getColumn(field: string): DrizzleColumn {
    return getColumn(this.getTable(), field);
  }

  protected override async recordExists(
    lookupValue: string,
    tenantScope?: { field: string; value: string },
  ): Promise<boolean> {
    return drizzleVersionRecordExists(
      this.getDb(),
      this.getTable(),
      this.getColumn('id'),
      lookupValue,
      tenantScope,
    );
  }

  override async rollback(
    lookupValue: string,
    versionData: Record<string, unknown>,
    newVersion: number,
  ): Promise<InferModelRow<M['model']>> {
    const table = this.getTable();
    const versionField = this.getVersioningConfig().field;

    const result = await cast<InferModelRow<M['model']>>(this.getDb())
      .update(table)
      .set({
        ...versionData,
        [versionField]: newVersion,
      } as Record<string, unknown>)
      .where(eq(this.getColumn('id'), lookupValue))
      .returning();

    return result[0];
  }
}

/**
 * Drizzle Aggregate endpoint.
 * Computes aggregations (COUNT, SUM, AVG, MIN, MAX) with GROUP BY support.
 */
export abstract class DrizzleAggregateEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
  DB extends DrizzleDatabaseConstraint = DrizzleDatabaseConstraint,
> extends AggregateEndpoint<E, M> {
  /** Drizzle database instance. Can be undefined if using context injection. */
  db?: DB;

  /**
   * SQL dialect of the underlying Drizzle database. Drives the
   * `like`/`ilike` substring matching in filter conditions.
   */
  protected dialect: DrizzleDialect = 'sqlite';

  /** Gets the database instance from property or context. */
  protected getDb(): DB {
    return getDrizzleDb(this) as DB;
  }

  protected getTable(): DrizzleTable {
    return getTable(this._meta);
  }

  protected getColumn(field: string): DrizzleColumn {
    return getColumn(this.getTable(), field);
  }

  override async aggregate(options: AggregateOptions): Promise<AggregateResult> {
    const table = this.getTable();
    const conditions: DrizzleSql[] = [];

    // Apply soft delete filter
    const softDeleteConfig = this.getSoftDeleteConfig();
    if (softDeleteConfig.enabled) {
      const { query } = await this.getValidatedData();
      const withDeleted = query?.withDeleted === true || query?.withDeleted === 'true';

      if (!withDeleted) {
        pushSoftDeleteExclusion(conditions, softDeleteConfig, (field) => this.getColumn(field));
      }
    }

    // Apply filters
    if (options.filters) {
      for (const [field, value] of Object.entries(options.filters)) {
        if (typeof value === 'object' && value !== null) {
          // Operator syntax. `op` may be untrusted (it reaches the aggregate
          // path unvalidated, unlike the list path), so it MUST be validated
          // before constructing a FilterCondition — `buildWhereCondition`'s
          // `assertNever` would otherwise throw at runtime. An unrecognized
          // operator fails closed: a never-true condition that matches nothing.
          for (const [op, opValue] of Object.entries(value as Record<string, unknown>)) {
            if (!isFilterOperator(op)) {
              conditions.push(sql`1 = 0`);
              continue;
            }
            const condition = buildWhereCondition(
              table,
              {
                field,
                operator: op,
                value: opValue,
              },
              this.dialect,
            );
            if (condition) {
              conditions.push(condition);
            }
          }
        } else {
          // Simple equality
          conditions.push(eq(this.getColumn(field), value));
        }
      }
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    // For complex aggregations with GROUP BY, HAVING, etc., we fetch records
    // and use the in-memory computeAggregations helper.
    // This ensures consistent behavior across all databases.
    const records = await cast<InferModelRow<M['model']>>(this.getDb())
      .select()
      .from(table)
      .where(whereClause);

    return computeAggregations(records, options);
  }
}

/**
 * Drizzle Search endpoint.
 * Provides full-text search with relevance scoring and highlighting.
 *
 * For PostgreSQL, this can leverage native tsvector/tsquery for better performance.
 * For SQLite / Cloudflare D1, set {@link DrizzleSearchEndpoint.fts5} to an
 * index from `defineFts5Index()` for FTS5 full-text search ranked by bm25.
 * Otherwise it falls back to dialect-native substring-position search
 * (INSTR/POSITION/LOCATE) with in-memory scoring.
 *
 * Features:
 * - SQLite/D1: FTS5 MATCH with bm25 ranking, prefix matching and snippets
 * - PostgreSQL: Uses to_tsvector() and plainto_tsquery() for native full-text search
 * - Fallback: dialect-native substring match with in-memory scoring
 * - Configurable field weights
 * - Search modes: 'any' (OR), 'all' (AND), 'phrase' (exact)
 * - Highlighted snippets
 * - Combined with standard list filters
 *
 * @example
 * ```ts
 * class ArticleSearch extends DrizzleSearchEndpoint<Env, typeof articleMeta> {
 *   _meta = articleMeta;
 *   db = db;
 *   schema = { tags: ['Articles'], summary: 'Search articles' };
 *
 *   protected searchFields = ['title', 'content', 'tags'];
 *   protected fieldWeights = { title: 2.0, content: 1.0, tags: 1.5 };
 *   protected filterFields = ['status', 'categoryId'];
 * }
 * ```
 */
export abstract class DrizzleSearchEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
  DB extends DrizzleDatabaseConstraint = DrizzleDatabaseConstraint,
> extends SearchEndpoint<E, M> {
  /** Drizzle database instance. Can be undefined if using context injection. */
  db?: DB;

  /**
   * SQL dialect of the underlying Drizzle database.
   *
   * Drives the substring-match function emitted on the fallback search path:
   * `INSTR` for sqlite, `POSITION` for pg, `LOCATE` for mysql. Set via
   * {@link createDrizzleCrud}'s `options.dialect`, or override in your
   * subclass. Defaults to `'sqlite'` for backward compatibility with
   * pre-existing portable behavior.
   *
   * See {@link DrizzleUpsertEndpoint.dialect} for full semantics.
   */
  protected dialect: DrizzleDialect = 'sqlite';

  /** Gets the database instance from property or context. */
  protected getDb(): DB {
    return getDrizzleDb(this) as DB;
  }

  /**
   * Enable PostgreSQL native full-text search.
   * When true and vectorColumn is set, uses tsvector/tsquery.
   * When false, uses substring-position-based search with in-memory scoring.
   */
  protected useNativeSearch = false;

  /**
   * PostgreSQL tsvector column name for native full-text search.
   * If set and useNativeSearch is true, searches against this column.
   */
  protected vectorColumn?: string;

  /**
   * PostgreSQL text search configuration (e.g., 'english', 'simple').
   */
  protected vectorConfig = 'english';

  /**
   * SQLite / D1 FTS5 index (from `defineFts5Index()`). When set, search runs
   * as an FTS5 `MATCH` against this external-content index: rows are ranked
   * by `bm25()` in SQL (weighted by the searchable fields' weights) before
   * pagination, prefix matching follows {@link fts5PrefixMatch}, and
   * highlights come from FTS5 `snippet()`. Requires `dialect: 'sqlite'`.
   *
   * Without `searchFields`/`searchableFields`, the indexed columns are the
   * searchable fields. Explicitly configured searchable fields must all be
   * indexed columns.
   */
  protected fts5?: Fts5Index;

  /**
   * FTS5 prefix matching: `'last'` (default) makes the last term a prefix
   * (search-as-you-type: `super mar` → `super AND mar*`), `'all'` makes every
   * term a prefix, `'none'` matches whole tokens only.
   */
  protected fts5PrefixMatch: Fts5PrefixMatch = 'last';

  /** Approximate snippet length, in tokens, of FTS5 highlights (1-64). */
  protected fts5SnippetTokens = 24;

  protected override getSearchableFields(): Record<string, SearchFieldConfig> {
    const configured =
      Object.keys(this.searchableFields).length > 0 || this.searchFields.length > 0;
    if (this.fts5 && !configured) {
      return Object.fromEntries(
        this.fts5.fields.map((field) => [field, { weight: this.fieldWeights[field] ?? 1 }]),
      );
    }
    return super.getSearchableFields();
  }

  protected getTable(): DrizzleTable {
    return getTable(this._meta);
  }

  protected getColumn(field: string): DrizzleColumn {
    return getColumn(this.getTable(), field);
  }

  /**
   * Performs search on database.
   */
  override async search(
    options: SearchOptions,
    filters: ListFilters,
  ): Promise<SearchResult<InferModelRow<M['model']>>> {
    if (this.fts5) {
      return this.searchFts5(this.fts5, options, filters);
    }

    const table = this.getTable();

    // Search-specific SQL — plugged into the shared list-query executor as
    // extra conditions (soft-delete + filters + count + order + pagination
    // all run through `executeDrizzleListQuery`, identical to List/Export).
    const conditions: DrizzleSql[] = [];

    // Build search conditions
    const searchableFields = this.getSearchableFields();
    const fieldsToSearch = options.fields || Object.keys(searchableFields);

    if (this.useNativeSearch && this.vectorColumn) {
      // PostgreSQL native full-text search
      const vectorCol = this.getColumn(this.vectorColumn);
      const tsQuery =
        options.mode === 'phrase'
          ? sql`phraseto_tsquery(${this.vectorConfig}, ${options.query})`
          : options.mode === 'all'
            ? sql`plainto_tsquery(${this.vectorConfig}, ${options.query})`
            : sql`to_tsquery(${this.vectorConfig}, ${options.query.split(/\s+/).join(' | ')})`;

      conditions.push(sql`${vectorCol} @@ ${tsQuery}`);
    } else {
      // Fallback: dialect-native substring-position search.
      //
      // The needle is matched via INSTR/POSITION/LOCATE rather than LIKE,
      // so user-supplied `%` and `_` are inert literal characters — no
      // wildcard surface, no escape sequence needed. `q=%%` matches only
      // rows containing the literal "%%" substring; `q=foo_bar` matches
      // only rows containing literal "foo_bar". The cast-to-text + LOWER
      // pair preserves the previous case-insensitive semantics.
      //
      // mode='all' uses token-AND across fields: each query token must be
      // present in at least ONE configured field. The prior implementation
      // required EVERY field to contain the WHOLE phrase, which made
      // mode='all' effectively unusable for multi-term queries.
      const buildFieldMatch = (field: string, needle: string): DrizzleSql | undefined => {
        try {
          const column = this.getColumn(field);
          return substringMatch(sql`CAST(${column} AS TEXT)`, needle, this.dialect);
        } catch {
          return undefined;
        }
      };

      if (options.mode === 'all') {
        // Token-AND across fields: for each token, AT LEAST ONE field must
        // match (OR within token); ALL tokens must match (AND across tokens).
        const tokens = tokenizeForSearch(options.query);
        if (tokens.length > 0) {
          const tokenClauses: DrizzleSql[] = [];
          for (const token of tokens) {
            const perFieldOr = fieldsToSearch
              .map((field) => buildFieldMatch(field, token))
              .filter((c): c is DrizzleSql => c !== undefined);
            if (perFieldOr.length > 0) {
              tokenClauses.push(or(...perFieldOr)!);
            }
          }
          if (tokenClauses.length > 0) {
            conditions.push(and(...tokenClauses)!);
          }
        }
      } else {
        // 'any' or 'phrase': phrase OR'd across fields (unchanged semantics).
        const searchConditions = fieldsToSearch
          .map((field) => buildFieldMatch(field, options.query))
          .filter((c): c is DrizzleSql => c !== undefined);

        if (searchConditions.length > 0) {
          conditions.push(or(...searchConditions)!);
        }
      }
    }

    // Execute the common query block (soft-delete + filters + count +
    // sorting + offset pagination) with the search SQL as extra conditions.
    const queryResult = await executeDrizzleListQuery<InferModelRow<M['model']>>({
      db: this.getDb(),
      table,
      filters,
      dialect: this.dialect,
      softDeleteConfig: this.getSoftDeleteConfig(),
      defaultPerPage: this.defaultPerPage,
      primaryKeys: this._meta.model.primaryKeys,
      extraConditions: conditions,
    });

    const records = queryResult.records;
    const totalCount = queryResult.totalCount;

    // Score results in memory and generate highlights.
    //
    // For mode='all' the SQL above already enforces token-AND across fields,
    // so we score with mode='any' to avoid `searchInMemory`'s stricter
    // per-field "all tokens in same field" gate dropping correctly-matched
    // rows. The score is used for ranking only — matching was decided in SQL.
    const scoringOptions = options.mode === 'all' ? { ...options, mode: 'any' as const } : options;
    const searchResults = searchInMemory(records, scoringOptions, searchableFields);

    // Load relations if requested using batch loading to avoid N+1 queries.
    // Owner-scope the included relations exactly as List/Read do — without this,
    // `?include=` on search/export loads related rows cross-tenant even though
    // the parent rows are scoped (the multi-tenant include-leak class).
    const includeOptions = buildIncludeOptions(
      filters.options.include,
      this.getRelationScope(filters.options.withDeleted),
    );

    // Extract items for batch relation loading
    const items = searchResults.map((r) => r.item);
    const itemsWithRelations = await batchLoadDrizzleRelations(
      this.getDb(),
      items,
      this._meta,
      includeOptions,
    );

    // Map back the relations to the search results
    const resultsWithRelations = searchResults.map((result, index) => ({
      ...result,
      item: itemsWithRelations[index],
    }));

    return {
      items: resultsWithRelations,
      totalCount,
    };
  }

  /**
   * FTS5 search path (SQLite / D1). Joins the content table to the FTS5 hits
   * (`rowid`, `bm25()`, `snippet()` per column), applies the same WHERE as
   * List (soft-delete, filters, tenant scope), counts, and pages in SQL.
   * Order: bm25 rank (best first), then the primary key; an explicit
   * `order_by` (`?sort=` or `defaultSort`) takes precedence over the rank.
   */
  protected async searchFts5(
    index: Fts5Index,
    options: SearchOptions,
    filters: ListFilters,
  ): Promise<SearchResult<InferModelRow<M['model']>>> {
    if (this.dialect !== 'sqlite') {
      throw new ConfigurationException(
        `fts5 search requires dialect 'sqlite' (SQLite / Cloudflare D1), got '${this.dialect}'.`,
      );
    }
    const table = this.getTable();
    const tableName = getTableName(table as unknown as Parameters<typeof getTableName>[0]);
    if (tableName !== index.tableName) {
      throw new ConfigurationException(
        `fts5 index '${index.name}' indexes table '${index.tableName}', but this endpoint's model table is '${tableName}'.`,
      );
    }

    const searchableFields = this.getSearchableFields();
    const notIndexed = Object.keys(searchableFields).filter((f) => !index.fields.includes(f));
    if (notIndexed.length > 0) {
      throw new ConfigurationException(
        `Searchable fields [${notIndexed.join(', ')}] are not columns of fts5 index '${index.name}' (indexed: ${index.fields.join(', ')}).`,
      );
    }

    const fieldsToSearch = (options.fields ?? Object.keys(searchableFields)).filter((f) =>
      index.fields.includes(f),
    );
    const restrict = fieldsToSearch.length > 0 && fieldsToSearch.length < index.fields.length;
    const match = buildFts5Match(options.query, {
      mode: options.mode,
      prefix: this.fts5PrefixMatch,
      columns: restrict
        ? fieldsToSearch.map((f) => index.columnNames[index.fields.indexOf(f)])
        : undefined,
    });
    if (match === null || fieldsToSearch.length === 0) {
      return { items: [], totalCount: 0 };
    }

    const weights = index.fields.map((field) => {
      const weight = searchableFields[field]?.weight ?? 1;
      return Number.isFinite(weight) ? weight : 1;
    });
    const snippetTokens = Math.min(64, Math.max(1, Math.trunc(this.fts5SnippetTokens)));
    const hits = buildFts5Hits(index, match, weights, snippetTokens);

    const whereClause = buildDrizzleListWhere({
      table,
      filters,
      dialect: this.dialect,
      softDeleteConfig: this.getSoftDeleteConfig(),
      extraConditions:
        options.minScore > 0 ? [sql`${hits.rank} <= ${fts5MinScoreToRank(options.minScore)}`] : [],
    });

    const db = this.getDb();
    const countResult = await cast(db)
      .select({ count: sql<number>`count(*)` })
      .from(table)
      .innerJoin(hits.source, hits.on)
      .where(whereClause);
    const totalCount = readCount(countResult);

    const primaryKeys = this._meta.model.primaryKeys;
    const orderBy = filters.options.order_by;
    const direction = filters.options.order_by_direction === 'desc' ? desc : asc;
    const order: unknown[] = orderBy
      ? [direction(this.getColumn(orderBy)), asc(hits.rank)]
      : [asc(hits.rank)];
    for (const key of primaryKeys) {
      if (key !== orderBy) order.push((orderBy ? direction : asc)(this.getColumn(key)));
    }

    const page = filters.options.page || 1;
    const perPage = filters.options.per_page || this.defaultPerPage;
    const rows = await cast<Record<string, unknown>>(db)
      .select({
        ...getTableColumns(table as unknown as Parameters<typeof getTableColumns>[0]),
        ...hits.selection,
      })
      .from(table)
      .innerJoin(hits.source, hits.on)
      .where(whereClause)
      .orderBy(...order)
      .limit(perPage)
      .offset((page - 1) * perPage);

    const hitsOut: SearchResultItem<InferModelRow<M['model']>>[] = rows.map((row) => {
      const item: Record<string, unknown> = {};
      const snippets: string[] = [];
      for (const [key, value] of Object.entries(row)) {
        if (key === FTS5_RANK_KEY) continue;
        if (key.startsWith(FTS5_SNIPPET_KEY)) {
          snippets[Number(key.slice(FTS5_SNIPPET_KEY.length))] = value as string;
          continue;
        }
        item[key] = value;
      }
      const highlights: Record<string, string[]> = {};
      const matchedFields: string[] = [];
      index.fields.forEach((field, i) => {
        if (!fieldsToSearch.includes(field)) return;
        const html = renderFts5Snippet(snippets[i], this.highlightTag);
        if (html === null) return;
        matchedFields.push(field);
        highlights[field] = [html];
      });
      return {
        item: item as InferModelRow<M['model']>,
        score: fts5RankToScore(Number(row[FTS5_RANK_KEY])),
        matchedFields,
        ...(options.highlight ? { highlights } : {}),
      };
    });

    const includeOptions = buildIncludeOptions(
      filters.options.include,
      this.getRelationScope(filters.options.withDeleted),
    );
    const itemsWithRelations = await batchLoadDrizzleRelations(
      db,
      hitsOut.map((hit) => hit.item),
      this._meta,
      includeOptions,
    );

    return {
      items: hitsOut.map((hit, i) => ({ ...hit, item: itemsWithRelations[i] })),
      totalCount,
    };
  }
}

/**
 * Drizzle Export endpoint.
 * Exports data in CSV or JSON format with support for filtering and field selection.
 */
export abstract class DrizzleExportEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
  DB extends DrizzleDatabaseConstraint = DrizzleDatabaseConstraint,
> extends ExportEndpoint<E, M> {
  /** Drizzle database instance. Can be undefined if using context injection. */
  db?: DB;

  /**
   * SQL dialect of the underlying Drizzle database. Drives the
   * substring-match function emitted on the `?search=` path. See
   * {@link DrizzleUpsertEndpoint.dialect} for full semantics.
   */
  protected dialect: DrizzleDialect = 'sqlite';

  /** Gets the database instance from property or context. */
  protected getDb(): DB {
    return getDrizzleDb(this) as DB;
  }

  protected getTable(): DrizzleTable {
    return getTable(this._meta);
  }

  protected getColumn(field: string): DrizzleColumn {
    return getColumn(this.getTable(), field);
  }

  override async list(filters: ListFilters): Promise<PaginatedResult<InferModelRow<M['model']>>> {
    // Execute common query logic (filters, search, sorting, pagination)
    const queryResult = await executeDrizzleListQuery<InferModelRow<M['model']>>({
      db: this.getDb(),
      table: this.getTable(),
      filters,
      dialect: this.dialect,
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
    const itemsWithRelations = await batchLoadDrizzleRelations(
      this.getDb(),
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
 * Drizzle Import endpoint.
 * Imports data from CSV or JSON with support for create and upsert modes.
 */
export abstract class DrizzleImportEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
  DB extends DrizzleDatabaseConstraint = DrizzleDatabaseConstraint,
> extends ImportEndpoint<E, M> {
  /** Drizzle database instance. Can be undefined if using context injection. */
  db?: DB;

  /** Gets the database instance from property or context. */
  protected getDb(): DB {
    return getDrizzleDb(this) as DB;
  }

  protected getTable(): DrizzleTable {
    return getTable(this._meta);
  }

  /** Column-aware managed timestamp (Date / epoch ms / ISO string) — see `timestamps.ts`. */
  protected override managedTimestampValue(field: string): unknown {
    return resolveTimestampValue(getColumn(this.getTable(), field));
  }

  protected getColumn(field: string): DrizzleColumn {
    return getColumn(this.getTable(), field);
  }

  /**
   * Finds an existing record by upsert keys.
   */
  override async findExisting(
    data: Partial<ModelObject<M['model']>>,
  ): Promise<InferModelRow<M['model']> | null> {
    return findByUpsertKeys(
      this.getDb(),
      this.getTable(),
      (field) => this.getColumn(field),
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
    const table = this.getTable();

    // Resolve managed write-time fields (Model.id strategy + timestamps).
    const record = this.applyManagedInsertFields(data as Record<string, unknown>, 'drizzle');

    const result = await cast<InferModelRow<M['model']>>(this.getDb())
      .insert(table)
      .values(record)
      .returning();

    return result[0];
  }

  /**
   * Updates an existing record.
   */
  override async update(
    existing: InferModelRow<M['model']>,
    data: Partial<ModelObject<M['model']>>,
  ): Promise<InferModelRow<M['model']>> {
    const table = this.getTable();
    const pk = this._meta.model.primaryKeys[0];
    const pkValue = (existing as Record<string, unknown>)[pk];

    const result = await cast<InferModelRow<M['model']>>(this.getDb())
      .update(table)
      .set(this.applyManagedUpdateFields(data as Record<string, unknown>))
      .where(eq(this.getColumn(pk), pkValue))
      .returning();

    return result[0];
  }
}

/**
 * Drizzle Clone endpoint.
 *
 * Reads the source row by `lookupField`, lets the base `CloneEndpoint`
 * strip primary keys + `excludeFromClone` fields and apply body overrides,
 * then inserts the result with a freshly-generated primary key.
 *
 * Soft-deleted source rows are not cloneable — the SELECT predicate adds
 * `IS NULL` on the soft-delete column when the model has soft-delete
 * configured.
 *
 * Composite-PK note: the base class strips ALL primary keys but this
 * implementation only fills `primaryKeys[0]` via `generateId()`. Models with
 * composite primary keys must subclass and override `createClone` to fill the
 * remaining columns.
 *
 * Override `generateId()` to swap UUIDv4 for ULID/snowflake/etc.
 */
export abstract class DrizzleCloneEndpoint<
  E extends Env = Env,
  M extends MetaInput = MetaInput,
  DB extends DrizzleDatabaseConstraint = DrizzleDatabaseConstraint,
> extends CloneEndpoint<E, M> {
  /** Drizzle database instance. Can be undefined if using context injection. */
  db?: DB;

  /** Gets the database instance from property or context. */
  protected getDb(): DB {
    return getDrizzleDb(this) as DB;
  }

  protected getTable(): DrizzleTable {
    return getTable(this._meta);
  }

  /** Column-aware managed timestamp (Date / epoch ms / ISO string) — see `timestamps.ts`. */
  protected override managedTimestampValue(field: string): unknown {
    return resolveTimestampValue(getColumn(this.getTable(), field));
  }

  protected getColumn(field: string): DrizzleColumn {
    return getColumn(this.getTable(), field);
  }

  /** Generates the primary-key value for the cloned row. Defaults to UUIDv4. */
  protected generateId(): string {
    return crypto.randomUUID();
  }

  override async findSource(
    lookupValue: string,
    additionalFilters?: Record<string, string>,
  ): Promise<InferModelRow<M['model']> | null> {
    const table = this.getTable();
    const lookupColumn = this.getColumn(this.lookupField);
    const softDeleteConfig = this.getSoftDeleteConfig();

    const conditions: DrizzleSql[] = [eq(lookupColumn, lookupValue)];

    if (additionalFilters) {
      for (const [field, value] of Object.entries(additionalFilters)) {
        conditions.push(eq(this.getColumn(field), value));
      }
    }

    pushSoftDeleteExclusion(conditions, softDeleteConfig, (field) => this.getColumn(field));

    const result = await cast<InferModelRow<M['model']>>(this.getDb())
      .select()
      .from(table)
      .where(and(...conditions))
      .limit(1);

    if (!result[0]) return null;

    return result[0];
  }

  override async createClone(data: InferModelRow<M['model']>): Promise<InferModelRow<M['model']>> {
    const table = this.getTable();

    // Resolve managed write-time fields (Model.id strategy + timestamps).
    // The long-standing overridable `generateId()` remains the default-branch
    // generator for the `'uuid'`/unset strategy; a `function`/`'database'`
    // strategy takes precedence.
    const record = this.applyManagedInsertFields(data as Record<string, unknown>, 'drizzle', () =>
      this.generateId(),
    );

    const result = await cast<InferModelRow<M['model']>>(this.getDb())
      .insert(table)
      .values(record)
      .returning();

    return result[0];
  }
}
