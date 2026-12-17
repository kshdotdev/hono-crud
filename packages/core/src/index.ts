/**
 * Public root barrel — owns the CRUD core only.
 *
 * Feature families (auth, logging, storage, events, serialization, encryption,
 * api-version, audit, versioning, multi-tenant, functional, builder, config,
 * health, cloudflare) live exclusively on their `hono-crud/<feature>` subpaths.
 * This barrel never exports renamed aliases.
 */

// Combined environment type
import type { ApiVersionEnv } from './api-version/types';
import type { AuthEnv } from './auth/types';
import type { LoggingEnv } from './logging/types';
import type { TenantEnv } from './multi-tenant/index';
import type { StorageEnv } from './storage/types';

/**
 * Combined environment type with all core hono-crud context variables
 * (auth, logging, storage, multi-tenant, api-version). All variables are
 * optional — each is only set after its middleware has run.
 */
export type HonoCrudEnv = AuthEnv & LoggingEnv & StorageEnv & TenantEnv & ApiVersionEnv;

// Config-Based API. The endpoint-config TYPES live canonically on
// 'hono-crud/config'; only the function is part of the CRUD core.
export { defineEndpoints } from './config/index';
export type { AggregateQueryParseOptions } from './core/aggregate';
export { parseAggregateField, parseAggregateQuery } from './core/aggregate';
export { applyComputedFields, applyComputedFieldsToArray } from './core/computed-fields';
export type { ContextKey } from './core/context-keys';
// Context-var key registry (single source of truth for context-var keys)
export { CONTEXT_KEYS } from './core/context-keys';
export { decodeCursor, encodeCursor } from './core/cursor';
export type {
  ErrorHandlerConfig,
  ErrorHook,
  ErrorMapper,
} from './core/error-handler';
export {
  createErrorHandler,
  resolveErrorEnvelope,
  zodErrorMapper,
} from './core/error-handler';
export {
  AggregationException,
  ApiException,
  CacheException,
  ConfigurationException,
  ConflictException,
  ForbiddenException,
  InputValidationException,
  NotFoundException,
  UnauthorizedException,
} from './core/exceptions';
export type { Logger } from './core/logger';
// Logger exports
export { getLogger, setLogger } from './core/logger';
export type {
  AdapterKind,
  NormalizedTimestampsConfig,
} from './core/managed-fields';
export {
  applyManagedInsertFields,
  applyManagedUpdateFields,
  assertIdStrategySupported,
  causeChain,
  getManagedInputExclusions,
  getTimestampsConfig,
  mapUniqueViolation,
  rethrowAsConstraintError,
  stripManagedInsertFields,
} from './core/managed-fields';
export type {
  DefineModelsConfig,
  DefineModelsExtendConfig,
  ModelSpec,
  RelationSpec,
  WiredModel,
  WiredModels,
} from './core/model-registry';
export { defineModels, defineModelsExtending } from './core/model-registry';
export { extractNestedData, isDirectNestedData } from './core/nested-writes';
export type { OpenAPIConfig, RegisteredRoute, RouterOptions } from './core/openapi';
export { fromHono, HonoOpenAPIHandler } from './core/openapi';
export type { CrudRouteHint, OperationIdContext, OperationIdsOption } from './core/operation-id';
export type {
  CrudEndpointName,
  CrudEndpoints,
  EndpointClass,
  EndpointMiddlewares,
  EnvelopeKindOf,
  HonoOpenAPIApp,
  RegisterCrudOptions,
} from './core/register';
// Utility exports
export { contentJson, registerCrud, registerCrudResources } from './core/register';
// Core exports
// Typed RPC client (`hc<typeof app>`) support
export { defineRouteSchema, isRouteClass, OpenAPIRoute } from './core/route';
export type {
  CrudCreateInput,
  CrudDeleteResult,
  CrudListQuery,
  CrudMetaOf,
  CrudReadQuery,
  CrudResourcesSchema,
  CrudRow,
  CrudSchema,
  CrudSearchQuery,
  CrudSearchResultInfo,
  CrudSearchResultItem,
  CrudUpdateInput,
  ErrorEnvelope,
  PaginatedEnvelope,
  ResultInfo,
  RouteClassEntry,
  RouteClassSchema,
  RouteSchemaInput,
  RouteSchemaOutput,
  SearchEnvelope,
  SuccessEnvelope,
  ToHonoPath,
  UntypedRouteResponse,
} from './core/rpc-types';
export { applyUpsertRestore, getSoftDeleteConfig } from './core/soft-delete';
export type {
  AfterDeleteHook,
  AfterUpdateHook,
  AggregateConfig,
  AggregateField,
  AggregateOperation,
  AggregateOptions,
  AggregateResult,
  ApiErrorCode,
  AuditAction,
  AuditConfig,
  AuditFieldChange,
  AuditLogEntry,
  CascadeAction,
  CascadeConfig,
  ComputedFieldConfig,
  ComputedFieldFn,
  ComputedFieldReturns,
  ComputedFieldsConfig,
  ErrorResponse,
  FieldsOf,
  FilterCondition,
  FilterConfig,
  FilterOperator,
  HandleArgs,
  HookConfig,
  HookContext,
  HookFn,
  HookMode,
  IdStrategy,
  IncludeOptions,
  InferMeta,
  InferModel,
  InferModelRow,
  InferSchema,
  ListFilters,
  ListOptions,
  MetaInput,
  Model,
  ModelPolicies,
  ModelTable,
  MultiTenantConfig,
  NestedCreateManyInput,
  NestedCreateOneInput,
  NestedUpdateInput,
  NestedWriteConfig,
  NestedWriteResult,
  NestedWritesConfig,
  NormalizedAuditConfig,
  NormalizedMultiTenantConfig,
  NormalizedSoftDeleteConfig,
  NormalizedVersioningConfig,
  OpenAPIRouteSchema,
  PaginatedResult,
  PartialBy,
  PolicyContext,
  RelationConfig,
  RelationNamesOf,
  RelationsConfig,
  RelationType,
  RequiredBy,
  ResponseEnvelope,
  ResponseEnvelopeInfo,
  RouteOptions,
  SchemaKeys,
  SchemaResolveContext,
  SearchConfig,
  // Search types
  SearchFieldConfig,
  SearchMode,
  SearchOptions,
  SearchResult,
  SearchResultItem,
  SoftDeleteConfig,
  SortDirection,
  SortSpec,
  StructuredError,
  SuccessResponse,
  TenantIdSource,
  ValidatedData,
  ValidationIssue,
  VersionHistoryEntry,
  VersioningConfig,
} from './core/types';
export {
  AGGREGATE_OPERATIONS,
  assertNever,
  defineMeta,
  defineModel,
  errorEnvelopeSchema,
  FILTER_OPERATORS,
  isFilterOperator,
  RESPONSE_ENVELOPE_CONTEXT_KEY,
  SEARCH_MODES,
  SORT_DIRECTIONS,
  structuredErrorSchema,
  successEnvelopeSchema,
  validationIssueSchema,
} from './core/types';
export { AggregateEndpoint, computeAggregations } from './endpoints/aggregate';
export { BatchCreateEndpoint } from './endpoints/batch-create';
export type { BatchDeleteResult } from './endpoints/batch-delete';
export { BatchDeleteEndpoint } from './endpoints/batch-delete';
export type { BatchRestoreResult } from './endpoints/batch-restore';
export { BatchRestoreEndpoint } from './endpoints/batch-restore';
export type { BatchUpdateItem, BatchUpdateResult } from './endpoints/batch-update';
export { BatchUpdateEndpoint } from './endpoints/batch-update';
export type { BatchUpsertItemResult, BatchUpsertResult } from './endpoints/batch-upsert';
export { BatchUpsertEndpoint } from './endpoints/batch-upsert';
export type { BulkPatchResult } from './endpoints/bulk-patch';
export { BulkPatchEndpoint } from './endpoints/bulk-patch';
export { CloneEndpoint } from './endpoints/clone';
// Endpoint exports
export { CreateEndpoint } from './endpoints/create';
export type { CascadeResult } from './endpoints/delete';
export { DeleteEndpoint } from './endpoints/delete';
export type {
  ExportFormat,
  ExportOptions,
  ExportResult,
} from './endpoints/export';
export { ExportEndpoint } from './endpoints/export';
export type {
  ImportMode,
  ImportOptions,
  ImportResult,
  ImportRowResult,
  ImportRowStatus,
  ImportSummary,
} from './endpoints/import';
export { ImportEndpoint } from './endpoints/import';
export { ListEndpoint } from './endpoints/list';
export { ReadEndpoint } from './endpoints/read';
export {
  errorResponseSchema,
  errorResponses,
  errorResponseZodSchema,
  mergeRouteSchema,
} from './endpoints/responses';
export { RestoreEndpoint } from './endpoints/restore';
export { SearchEndpoint, searchInMemory } from './endpoints/search';
export {
  buildSearchConfig,
  calculateScore,
  generateHighlights,
  parseSearchFields,
  parseSearchMode,
  termFrequency,
  tokenize,
  tokenizeQuery,
} from './endpoints/search-utils';
export type { SubscribeEndpointConfig } from './endpoints/subscribe';
export { createSubscribeHandler } from './endpoints/subscribe';
export type {
  FieldSelection,
  FieldSelectionConfig,
  ListFilterParseOptions,
  ModelObject,
  SingleEndpointConfig,
  UpdateEndpointConfig,
} from './endpoints/types';
export {
  applyFieldSelection,
  applyFieldSelectionToArray,
  getSchemaFields,
  parseFieldSelection,
  parseFilterValue,
  parseListFilters,
} from './endpoints/types';
export { UpdateEndpoint } from './endpoints/update';
export type { UpsertResult } from './endpoints/upsert';
export { UpsertEndpoint } from './endpoints/upsert';
export {
  VersionCompareEndpoint,
  VersionHistoryEndpoint,
  VersionReadEndpoint,
  VersionRollbackEndpoint,
} from './endpoints/version-history';
export type {
  PerTenantOpenApiCache,
  PerTenantOpenApiOptions,
} from './openapi/lazy';
export { buildPerTenantOpenApi, wrapCacheStorageForOpenApi } from './openapi/lazy';
export type { OpenApiPathItem, ToOpenApiPathsOptions } from './openapi/paths';
export { toOpenApiPaths } from './openapi/paths';
export type { InferZodSchema } from './openapi/utils';

// OpenAPI utilities
export {
  createValidationHook,
  jsonContent,
  jsonContentRequired,
  openApiValidationHook,
} from './openapi/utils';
// Context helper exports — generic accessors from utils/context. The
// auth-flavored accessor family (getUser, hasRole, …) lives on 'hono-crud/auth'.
export {
  generateRequestId,
  getContextVar,
  getRequestId,
  getTenantId,
  setContextVar,
} from './utils/context';
export type {
  CsvGenerateOptions,
  CsvParseError,
  CsvParseOptions,
  CsvParseResult,
  CsvValidationResult,
} from './utils/csv';
// CSV utility exports
export {
  createCsvStream,
  csvToJson,
  escapeCsvValue,
  generateCsv,
  inferCsvContentType,
  jsonToCsv,
  parseCsv,
  validateCsvHeaders,
} from './utils/csv';
// Error utility exports
export {
  getErrorMessage,
  toError,
  wrapError,
} from './utils/error-coerce';
// ETag exports
export { generateETag, matchesIfMatch, matchesIfNoneMatch } from './utils/etag';
