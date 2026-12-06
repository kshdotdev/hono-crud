export * from './advanced';
export * from './audit-log-storage';
export * from './batch';
export * from './crud';
export * from './factory';
export type { Fts5Index, Fts5IndexConfig, Fts5MatchOptions, Fts5PrefixMatch } from './fts5';
export {
  buildFts5Match,
  DEFAULT_FTS5_PREFIX_INDEX,
  DEFAULT_FTS5_TOKENIZE,
  defineFts5Index,
  tokenizeFts5Query,
} from './fts5';
export {
  batchLoadDrizzleRelations,
  buildWhereCondition,
  type CountRow,
  cast,
  type Database,
  DRIZZLE_DIALECTS,
  type DrizzleColumn,
  type DrizzleDatabaseConstraint,
  type DrizzleDialect,
  type DrizzleEnv,
  type DrizzleSql,
  type DrizzleTable,
  getColumn,
  getTable,
  loadDrizzleRelation,
  loadDrizzleRelations,
  type QueryBuilder,
  readCount,
} from './helpers';
export type { DrizzleSchemas } from './schema-utils';
// Re-export drizzle-zod schema utilities
export {
  createDrizzleSchemas,
  createInsertSchema,
  createSelectSchema,
  createUpdateSchema,
  isDrizzleZodAvailable,
} from './schema-utils';
export * from './timestamps';
export * from './versioning-storage';

import type { AdapterBundle } from 'hono-crud/internal';
import {
  DrizzleAggregateEndpoint,
  DrizzleBatchUpsertEndpoint,
  DrizzleBulkPatchEndpoint,
  DrizzleCloneEndpoint,
  DrizzleExportEndpoint,
  DrizzleImportEndpoint,
  DrizzleSearchEndpoint,
  DrizzleUpsertEndpoint,
  DrizzleVersionCompareEndpoint,
  DrizzleVersionHistoryEndpoint,
  DrizzleVersionReadEndpoint,
  DrizzleVersionRollbackEndpoint,
} from './advanced';
import {
  DrizzleBatchCreateEndpoint,
  DrizzleBatchDeleteEndpoint,
  DrizzleBatchRestoreEndpoint,
  DrizzleBatchUpdateEndpoint,
} from './batch';
import {
  DrizzleCreateEndpoint,
  DrizzleDeleteEndpoint,
  DrizzleListEndpoint,
  DrizzleReadEndpoint,
  DrizzleRestoreEndpoint,
  DrizzleUpdateEndpoint,
} from './crud';

/**
 * Drizzle adapter bundle for use with `defineEndpoints`.
 *
 * Populates every `defineEndpoints` slot (all 22 verbs), including
 * `CloneEndpoint` (a stub that throws on request — subclass to implement).
 *
 * @example
 * ```ts
 * const endpoints = defineEndpoints({ meta, create: {}, search: { fields: ['name'] } }, DrizzleAdapters);
 * ```
 */
export const DrizzleAdapters: AdapterBundle = {
  CreateEndpoint: DrizzleCreateEndpoint,
  ListEndpoint: DrizzleListEndpoint,
  ReadEndpoint: DrizzleReadEndpoint,
  UpdateEndpoint: DrizzleUpdateEndpoint,
  DeleteEndpoint: DrizzleDeleteEndpoint,
  RestoreEndpoint: DrizzleRestoreEndpoint,
  BatchCreateEndpoint: DrizzleBatchCreateEndpoint,
  BatchUpdateEndpoint: DrizzleBatchUpdateEndpoint,
  BatchDeleteEndpoint: DrizzleBatchDeleteEndpoint,
  BatchRestoreEndpoint: DrizzleBatchRestoreEndpoint,
  BatchUpsertEndpoint: DrizzleBatchUpsertEndpoint,
  SearchEndpoint: DrizzleSearchEndpoint,
  AggregateEndpoint: DrizzleAggregateEndpoint,
  ExportEndpoint: DrizzleExportEndpoint,
  ImportEndpoint: DrizzleImportEndpoint,
  UpsertEndpoint: DrizzleUpsertEndpoint,
  CloneEndpoint: DrizzleCloneEndpoint,
  BulkPatchEndpoint: DrizzleBulkPatchEndpoint,
  VersionHistoryEndpoint: DrizzleVersionHistoryEndpoint,
  VersionReadEndpoint: DrizzleVersionReadEndpoint,
  VersionCompareEndpoint: DrizzleVersionCompareEndpoint,
  VersionRollbackEndpoint: DrizzleVersionRollbackEndpoint,
};
