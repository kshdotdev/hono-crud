# @hono-crud/drizzle

## 0.1.28

### Patch Changes

- 81eb8b7: `Model.timestamps` now stamps a new row's `createdAt` and `updatedAt` from one clock read, so the two are always the same instant. Each field used to get its own read, and a row created across a millisecond boundary came back with an `updatedAt` one millisecond after its `createdAt`.
  
  - Core reads the clock once per insert and passes that instant, in epoch milliseconds, to the timestamp hook as a second argument: `managedTimestampValue(field, now)` on the endpoint classes, and the `timestampValue(field, now)` function `applyManagedInsertFields` / `applyManagedUpdateFields` accept. The Drizzle endpoints convert `now` to what each column stores (a `Date`, epoch ms, or an ISO string) instead of reading the clock per field, so a row whose `createdAt` is a `timestamp` column and whose `updatedAt` is a text column holds one instant in both.
  - `batchCreate` reads the clock once per request on the memory, Drizzle and Prisma adapters: every row of one batch gets the same `createdAt` and `updatedAt`, as a multi-row `INSERT` with a `CURRENT_TIMESTAMP` default would give them. Rows of a batch used to be stamped one by one, so they shared a millisecond or not depending on timing. Batch upsert and import still stamp each inserted row on its own.
  - For callers that stamp several rows as one write, `applyManagedInsertFields` takes the instant as an optional last argument (`now`), on the exported function and on the endpoint classes' protected method.
  
  An override of `managedTimestampValue` that takes the field alone keeps compiling and working: each field gets what the override returns, as before. To get one instant, accept `now` and convert it instead of reading the clock. Updates and the Drizzle soft-delete marker are written as before.

## 0.1.27

### Patch Changes

- 3697e0b: Fix aggregate `limit`, `offset`, and `withDeleted` query params. The aggregate query schema coerced them (`z.coerce.number()` / `z.coerce.boolean()`), so the parser never saw them: `?limit=` and `?offset=` were ignored (including the `maxLimit` check), `?withDeleted=false` read as `true`, and `withDeleted` also fell through as a filter on a column that doesn't exist (memory counted 0 rows, drizzle threw). `limit` and `offset` are now strings, parsed as a positive and a non-negative integer respectively (400 on anything else, so `?limit=0` can't page past `maxLimit`), and the soft-delete param uses the model's `softDelete.queryParam`, is parsed once into `AggregateOptions.withDeleted`, and is ignored when `allowQueryDeleted` is `false`. The prisma adapter's native `groupBy` also applies `orderBy`, `limit`, and `offset` and reports `totalGroups`, like the other adapters, and prisma answers `?count=<field>` and `?countDistinct=<field>` with `count<Field>` / `countDistinct<Field>` (`countDistinct` computed in memory) instead of the row `count`. `parseAggregateQuery` now throws `InputValidationException` on a malformed `limit` or `offset`, always reserves the soft-delete param instead of treating it as a filter, and takes an optional second argument with the soft-delete settings. MCP aggregate tools now take `limit` and `offset` as strings, like the list tool's `page` and `per_page`.

## 0.1.26

### Patch Changes

- 3571ca8: An FTS5 search misconfiguration (non-SQLite dialect, searchable field outside the index) still answers 500 `CONFIGURATION_ERROR`, and Cloudflare Workers no longer also logs it as an unhandled promise rejection.
- 3571ca8: Node.js 20 is no longer supported (it reached end-of-life in April 2026): `engines.node` moves from `>=20.19.0` to `>=22.12.0`, and CI tests Node 22 and 24. Edge runtimes (Cloudflare Workers, Deno, Bun) are unaffected. The published type declarations now import shared types from the package's public entry points instead of hashed chunks.

## 0.1.25

### Patch Changes

- 9912f26: Cursor pagination now walks both ways. Cursor-mode list responses carry `result_info.prev_cursor` next to `next_cursor`; either one goes back as `?cursor=`, and both pages come back in ascending order. `prev_cursor` is present only while rows precede the page, so the first page looks exactly as before.

  - The keyset key is the cursor field plus the primary key (the same tie-break sorted reads use since #144), so a non-unique cursor field such as `createdAt` walks every row exactly once in both directions. Before, rows sharing a cursor value at a page boundary were skipped.
  - Compatible with existing callers: when the cursor field is the only primary key (the default `id`), `next_cursor` keeps its old format (`encodeCursor(id)`), and cursors minted by earlier releases are still accepted. Other cursors are URL-safe `c2.` tokens that also carry Date values (timestamp cursor fields on D1).
  - Prisma now uses the same WHERE keyset window as Drizzle and memory instead of its native `cursor` option, so a cursor whose boundary row was deleted continues the walk instead of returning an empty page.
  - The typed RPC client sees `prev_cursor` on `ResultInfo` and `limit` on `CrudListQuery`; the OpenAPI list schema documents `prev_cursor`.
  - `hono-crud/internal` exports the shared keyset helpers (`resolveCursorWindow`, `encodeKeysetCursor`, `decodeKeysetCursor`, `isPastCursor`, `cursorKeyFields`) for adapter authors.

- 578bbeb: FTS5 full-text search for SQLite and Cloudflare D1 in `DrizzleSearchEndpoint`.

  - `defineFts5Index({ table, columns })` describes an external-content FTS5 index once. `index.migration()` returns the statements for the virtual table, the insert/update/delete sync triggers and an initial `'rebuild'` (ready for a D1/wrangler or drizzle-kit migration); `dropMigration()` and `rebuild()` cover teardown and re-indexing. Defaults: `unicode61 remove_diacritics 2` tokenizer (case- and accent-insensitive) and `prefix='2 3'` indexes. A `casing` option matches `drizzle(client, { casing: 'snake_case' })` for columns declared without explicit names.
  - `protected fts5 = index` on a Drizzle search endpoint switches it to an FTS5 `MATCH` ranked by `bm25()` in SQL (weighted by `fieldWeights`), before pagination, so pages are globally ordered and `total_count`/`minScore` are exact. The last term is a prefix by default (`fts5PrefixMatch: 'last' | 'all' | 'none'`), `any`/`all`/`phrase` map to `OR`/`AND`/phrase, and `?fields=` becomes an FTS5 column filter.
  - User input is compiled to quoted FTS5 terms and bound as a parameter: FTS5 operators typed by users are plain text and never cause a syntax error.
  - `?highlight=true` returns FTS5 `snippet()`s with the text HTML-escaped and matches wrapped in `highlightTag`.
  - Soft-delete, filters and tenant scope apply exactly as on List (the shared WHERE builder is now `buildDrizzleListWhere`). A non-`sqlite` dialect or a searchable field that is not indexed is a 500 `CONFIGURATION_ERROR`.
  - `hono-crud/internal` now exports the `SearchFieldConfig` and `SearchMode` types for adapters.

- baf37a9: Read-side hooks and adapter methods are typed as the stored row (`InferModelRow`) instead of the public schema: every `after` hook (class, builder, functional and config APIs), clone's `before`, `computedFields[].compute`, `policies.read`/`write`/`fields`, and the adapter methods that read or return records (`read`, `list`, `search`, `findExisting`, `create`'s return, and the rest). A Drizzle `Delete.after(prior)` can read `prior.r2Key` without a cast. Request bodies, `before` hooks on create/update/upsert/import, and `transform` keep the schema type. Migration: overrides annotated with the schema type fail to compile where a Drizzle row differs from the schema (a `text` column behind a `z.enum`, a JSON text column behind `z.array`); annotate them with `InferModelRow<typeof Model>` or drop the annotation.

## 0.1.24

### Patch Changes

- 1c742bf: Sorted list, search, and export reads now break ties on the primary key. A `?sort=` column with repeated values used to leave the order of tied rows to the database, which could differ per query, so an offset page walk could repeat one row and skip another. The adapters now order by the sort column, then each primary-key field in the same direction (`ORDER BY title ASC, id ASC`), so every page walk visits each row once, and `order=desc` is the exact reverse of `order=asc`. The memory adapter used to break ties by insertion order; it now uses the same primary-key order as the SQL adapters. Unsorted requests are unchanged.

## 0.1.23

### Patch Changes

- fabc720: Cloudflare ergonomics:

  - `hono-crud/cloudflare` exports `runAfterResponse(ctx, promise)` and `createAfterResponse(ctx)` — background work that outlives the response on every runtime (`executionCtx.waitUntil` on Workers, in-band with logged rejections elsewhere). `OpenAPIRoute.runAfterResponse` now delegates to the same implementation.
  - Health checks receive the request context (`check: async (c) => …`), so a readiness probe can reach `c.env` bindings; `createHealthRoutes<Env>` is generic over the app's Env. Zero-argument checks keep working.
  - `AuthType` gains `'session'` for sessions resolved by an external auth library and mapped with `setAuthContext`.
  - `sqliteAuditLogTable()` and `sqliteVersionHistoryTable()` now ship the indexes their storages' lookups need (`(table_name, record_id)` + `(timestamp)`; `(resource_table, record_id, version)`) and accept an `extraConfig` callback for more.
  - New `docs/cloudflare.md`: wrangler template, per-request binding injection, column conventions that keep D1 happy, and the D1/KV limits to design around.

- fabc720: Engine-managed timestamps are now written in the representation each column declares, which makes soft delete and `Model.timestamps` safe on Cloudflare D1 (whose `bind()` rejects objects). Core gains a `managedTimestampValue(field)` hook on `CrudEndpoint` (default `Date.now()`, unchanged for the memory and Prisma adapters) that `applyManagedInsertFields` / `applyManagedUpdateFields` call for `createdAt` / `updatedAt`. The Drizzle adapter overrides it on every write verb — and uses the same rule for the soft-delete marker, which used to bind `new Date()` unconditionally — reading the Drizzle column's `dataType`: `date` columns (`timestamp()`, `integer({ mode: 'timestamp' | 'timestamp_ms' })`) get a `Date`, `number` columns get epoch milliseconds, `string` columns get an ISO-8601 string. New exports: `resolveTimestampValue`, `resolveTimestampRepresentation`, `TimestampRepresentation`.

## 0.1.22

### Patch Changes

- ee9989e: Adapter tightening: drizzle's lazy drizzle-zod loader now has a non-null return type — the 10 caller-side `!` assertions are gone, and a concurrent first call no longer crashes on a not-yet-populated cache (it re-imports idempotently); `getTable` throws `ConfigurationException` (500 `CONFIGURATION_ERROR` envelope) instead of a plain `Error` for a model without a table reference, per the error-split doctrine; the drizzle/prisma connection duck-types use an honest `(key: string)` context getter instead of `(key: never)` + `as never` casts; memory's `queryMemoryStore`/`findByUpsertKeys` are bounded `<T extends Record<string, unknown>>`, removing seven internal widening casts.

## 0.1.21

### Patch Changes

- 60e920f: Add `DrizzleAuditLogStorage` — a durable, Drizzle-backed `AuditLogStorage` (Cloudflare D1, libsql, postgres-js, …) so audit logs survive across isolates/requests. Previously the only shipped `AuditLogStorage` was in-memory, so audit history on Workers was per-isolate and ephemeral. Ships a `sqliteAuditLogTable()` helper for D1/SQLite; one shared table backs many models (rows discriminated by the model's tableName). Semantics track `MemoryAuditLogStorage` exactly: `getAll` combines every filter (tableName, action, userId, date range) with AND, the date range is inclusive on both ends, results are oldest-first, and `limit`/`offset` slice the result. Core re-exports `AuditLogEntry`, `AuditAction`, and `AuditFieldChange` from `hono-crud/audit` so storage implementers can import them alongside the `AuditLogStorage` interface. The storage-backend contracts (`AuditLogStorage`/`AuditLogEntry`/`AuditAction`/`AuditFieldChange` and `VersioningStorage`/`VersionHistoryEntry`) are now also re-exported from `hono-crud/internal`, the curated first-party-satellite entrypoint, so `@hono-crud/*` adapters resolve them from a single internal surface instead of feature subpaths (per the Export Surface Doctrine).

## 0.1.20

### Patch Changes

- 9a621d2: refactor: single-source tag defaulting, drop dead totalPages, short-circuit batch events

  Post-pass cleanup — three internal tightenings with no change to emitted OpenAPI,
  response envelopes, or events.

  **Single-source OpenAPI tag defaulting (core).** The sugar-class factory
  (`generateEndpointClass`) no longer bakes the model-group tag default into the
  generated class's raw `schema` field. Tag defaulting (`Model.tag` ?? `tableName`,
  explicit `openapi.tags` always wins) is now applied at exactly one place — the
  emit-time choke point `resolveInstanceSchemaTags`, already used by `registerRoute`
  and `buildPerTenantOpenApi`, and now also by `toOpenApiPaths`. Registered-route
  and per-path OpenAPI emission are byte-identical. **Observable only to code
  reading a generated class's raw `.schema` field (or `getSchema()`) directly:** it
  now carries only explicitly supplied tags; the model-group default appears solely
  in emitted output. `resolveSchemaTags` is no longer re-exported from
  `hono-crud/internal` (no importer remained; the function stays in core).

  **Dead `totalPages` dropped (drizzle, prisma).** `executeDrizzleListQuery` /
  `executePrismaQuery` no longer compute or return `totalPages` on their offset
  path — every call site builds the envelope's `total_pages` via core's
  `buildOffsetPageInfo({ page, perPage, totalCount })`, so the executor value was
  unread. Response output is unchanged.

  **Batch-event no-op scheduling removed (core).** `emitBatchEvents` now resolves
  the event emitter once per request and returns immediately when none is
  configured, instead of scheduling a per-record `runAfterResponse` no-op. With an
  emitter configured the emitted events, their order, and their `runAfterResponse`
  dispatch are byte-identical (payload building moved verbatim into a shared
  `dispatchEvent`); resolution semantics match the single-verb `emitEvent`
  (per-request, never cached across requests).

## 0.1.19

### Patch Changes

- 1f1f9b5: Add `createMemoryCrud(meta)` — the in-memory sibling of `createDrizzleCrud`/`createPrismaCrud`. It returns CRUD endpoint base classes with `_meta` pre-stamped (memory has no `db` to bind), so class-based endpoints drop the per-class `_meta` restatement.

  OpenAPI `tags` now default from the model's `tag` (falling back to `tableName`) for **every** endpoint definition style — the sugar path (`defineEndpoints`/builder/functional), the adapter CRUD factories (`createMemoryCrud`/`createDrizzleCrud`/`createPrismaCrud`), and plain hand-written class-based endpoints. Defaulting happens once, at route registration, so declaring `tag` on the model (`defineModel({ tableName: 'users', tag: 'Users', ... })`) sets a capitalized display group that every surface honors — the live `/openapi.json`, `buildPerTenantOpenApi`, and `toOpenApiPaths` — without repeating `tags` on each endpoint. An explicit non-empty `schema.tags` always wins, so existing explicitly-tagged endpoints are byte-identical.

## 0.1.18

### Patch Changes

- 3cb6910: Fix a cross-tenant data leak in the version endpoints. `versionHistory`,
  `versionRead`, `versionCompare`, and `versionRollback` did not apply the model's
  `multiTenant` owner-scope, so any authenticated user who knew a record id could
  read (or roll back) another tenant's version history — while the base CRUD reads
  correctly 404'd. All four endpoints now gate on a tenant-scoped `recordExists`
  (the parent record must exist AND belong to the caller's tenant), matching base
  reads; owning the record implies owning its versions since record ids are
  unique. New `CrudEndpoint#getTenantScope()` helper; the Drizzle and Memory
  adapters scope their existence check by the tenant field.

## 0.1.17

### Patch Changes

- e0eac64: Add `DrizzleVersioningStorage` — a durable, Drizzle-backed `VersioningStorage` (Cloudflare D1, libsql, postgres-js, …) so record version history survives across isolates/requests. Previously the only shipped `VersioningStorage` was in-memory, so version history on Workers was per-isolate and ephemeral. Ships a `sqliteVersionHistoryTable()` helper for D1/SQLite; one shared table backs many models (rows discriminated by the model's tableName). Core re-exports `VersionHistoryEntry` from `hono-crud/versioning` so storage implementers can import it alongside `VersioningStorage`.

## 0.1.16

### Patch Changes

- 29f12a3: fix(security): scope aggregate/search/export/bulk-patch verbs to the caller's tenant

  `GET /resource/aggregate`, `GET /resource/search`, `GET /resource/export`, and
  `PATCH /resource/bulk` built their WHERE clause from the parsed request filters
  **without** applying the model's `multiTenant` owner filter. Only `ListEndpoint`
  re-applied the tenant scope in its handler; these four verbs did not (and
  `ExportEndpoint` overrides `ListEndpoint.handle`, so it didn't inherit it). A
  caller could therefore aggregate, search, export, or bulk-patch across **every
  tenant's rows**, regardless of `Model.multiTenant`.

  Owner-scoping is now centralized in a single auditable core helper,
  `applyTenantScope` (plus `applyTenantScopeToAggregateFilters` for the aggregate
  `Record`-shaped WHERE), which `ListEndpoint` and all four verbs call after
  parsing filters and before running the query. Each verb now enforces tenant
  presence (`validateTenantId`, 400 `TENANT_REQUIRED` when required) and ANDs the
  owner equality into the adapter WHERE — so a tenant's aggregate counts, search
  hits, export rows, and bulk-patch matches are confined to its own rows.

  A second leak on the same verbs is also closed: `search` and `export` loaded
  `?include=` relations WITHOUT the owner `scope` that `list`/`read` pass, so an
  embedded related row could cross tenants even when the parent rows were scoped.
  All three adapters (drizzle, memory, prisma) now thread `getRelationScope(...)`
  into the search/export relation loader, matching List.

  Covered by a new cross-adapter conformance cell (`extended-verb-tenant-scoping`)
  asserting per-tenant aggregate counts (incl. a grouped aggregation), search /
  export / bulk-patch isolation, the `TENANT_REQUIRED` contract, AND that
  `?include=` on search/export never embeds another tenant's related row — across
  the memory and drizzle legs.

## 0.1.15

### Patch Changes

- 26a6ecf: fix(security): scope batch verbs to the caller's tenant

  `batchDelete`, `batchUpdate`, and `batchRestore` operated on a client-supplied
  id list without applying the model's `multiTenant` owner filter — unlike the
  single-row verbs, which get it via core-injected `additionalFilters`. A caller
  could delete, update, or restore **another tenant's rows** by passing their ids.

  Core now enforces tenant presence in each batch handler (`validateTenantId`,
  400 `TENANT_REQUIRED` when required), and exposes `getTenantScopeFilter()` which
  each adapter ANDs into its batch WHERE (drizzle/memory) or `findMany` lookup
  (prisma). Cross-tenant ids now fall through to `notFound`; the row is untouched.

  Covered by a new cross-adapter conformance cell (`batch-tenant-scoping`).

## 0.1.14

### Patch Changes

- 2314cf6: Push owner-scoped relation includes (`?include=`) down to the adapter query.

  The owner-scope filter on relation includes ran as a **post-fetch** filter in the
  core orchestrator: related rows were fetched by foreign key, then cross-tenant /
  soft-deleted ones were dropped before the response. Now the resolved scope (tenant
  column + value, soft-delete column) is threaded into each adapter's `fetchRelated`,
  so the filter is pushed into the **WHERE clause** (drizzle / prisma) or the store
  scan (memory) — the disallowed rows are never fetched. The core orchestrator keeps
  its post-fetch `applyRelationScope` as a defense-in-depth net for adapters that
  ignore the scope argument.

  Adds the internal `RelationFetchScope` type + `resolveFetchScope`; the
  `FetchRelated` / `SyncFetchRelated` types gain an optional 4th `scope` argument
  (backward-compatible — a 3-arg adapter `fetchRelated` stays assignable). Also adds
  a cross-adapter relation-scoping conformance cell (runs on memory + drizzle; a
  named skip on the prisma leg, whose fixed examples schema has no self-relation).

## 0.1.13

### Patch Changes

- 4ba4a85: Owner-scope relation includes (`?include=`) — security fix for cross-tenant exposure.

  Previously, loading a relation via `?include=` fetched the related rows by foreign key alone, ignoring the **related** model's access scope. A caller who could read a parent row could therefore read a related row in another tenant (or a soft-deleted one) through the include — a cross-tenant data leak.

  Relations can now declare a `scope` naming the related table's owner and soft-delete columns:

  ```ts
  relations: {
    post: {
      type: 'belongsTo', model: 'posts', table: posts,
      foreignKey: 'postId', localKey: 'id',
      scope: { tenantField: 'authorId', softDeleteField: 'deletedAt' },
    },
  }
  ```

  When set, included related rows are filtered to the request's resolved tenant id and exclude soft-deleted rows (unless `?withDeleted=true`), so a foreign key pointing at another tenant's row resolves to `null` (belongsTo/hasOne) or is omitted (hasMany). The filtering lives in the core orchestrator (`batchLoadRelations` / `loadRelationsForItem`), so it applies identically across the drizzle, memory, and prisma adapters; the endpoint threads the parent request's tenant id + `withDeleted` into `IncludeOptions.scope` (Read via core; List via each adapter).

  New public types: `RelationScopeConfig`, `RelationRequestScope`; new fields `RelationConfig.scope` and `IncludeOptions.scope`; new protected `getRelationScope()` on the endpoint base class.

  Backward-compatible and opt-in: relations without `scope` (or requests that resolve no tenant) behave exactly as before. Declare `scope` on any relation whose related model is access-scoped to close the leak.

  Note: scoping is applied as a post-fetch filter in the orchestrator (related rows are fetched, then filtered before being mapped back onto the parent — they never reach the response), not yet pushed down to the adapter `WHERE`/`where`. Correct and leak-free; pushing the predicate into the query is a performance follow-up.

## 0.1.12

### Patch Changes

- 376d8d8: Adapter correctness batch:

  - **Prisma soft-delete**: `read` and `update` now exclude soft-deleted rows (previously deleted data stayed readable and updatable on Prisma only), and `PrismaUpdateEndpoint` implements `findExisting` — restoring write policies, ETag If-Match, versioning, and audit prior-state capture that silently no-oped.
  - **Prisma wiring parity**: new `getPrismaClient` resolver (`_tx` → class field → `CONTEXT_KEYS.prismaClient` context slot) and `createPrismaCrud(prisma, meta)` factory mirroring the Drizzle adapter; the `prisma` class field is now optional.
  - **Upsert match-and-restore**: upsert/import/batchUpsert now match soft-deleted rows and clear the soft-delete field on update, identically across all three adapters (previously single upsert skipped soft-deleted rows — unique-constraint errors on SQL — while batch upsert overwrote them without restoring). Drizzle native ON CONFLICT paths document their divergence.
  - **BatchDelete** responses go through the full finalize pipeline (computed fields, serialization profile, transform) instead of serializer-only.
  - **like/ilike contract**: one cross-adapter definition — literal substring needle (`%` stripped, `_` inert), `like` follows database collation case behavior, `ilike` always case-insensitive. Drizzle no longer passes live user wildcards into SQL LIKE and no longer emits PostgreSQL-only `ILIKE` on sqlite/mysql.
  - **Workers waitUntil**: logging flush, cache invalidation (`withCacheInvalidation`), api-key `updateLastUsed`, and error-handler hooks now register through `waitUntil` so they survive the response on Cloudflare Workers. `emitAsync` removed (zero call sites). One exported `WaitUntil` type (`WaitUntilFn` removed).
  - **Prisma LIKE wildcard leak**: Prisma's `contains` compiles to SQL LIKE without escaping, so user-supplied `_` acted as a live single-char wildcard in like/ilike filters and search (verified against Postgres). Needles are now escaped via `escapeLikeWildcards`.
  - **Prisma `useTransaction` honored**: Create/Update/Delete now wrap `handle()` in `$transaction` when `useTransaction = true` (mirroring Drizzle) — previously the flag existed but did nothing on single-record verbs, so hooks saw no transaction and an after-hook throw did not roll back the write.

- fd3895f: Cursor pagination is now real on all three adapters. Previously core advertised cursor query params and `next_cursor`/`prev_cursor` response fields, but only the memory adapter implemented them — Drizzle and Prisma silently fell back to offset pagination.

  - **Drizzle**: keyset via `WHERE cursorField > decoded ORDER BY cursorField LIMIT n+1`; **Prisma**: native `cursor` + `skip: 1` + `take: n+1`. All three adapters build the cursor-mode `result_info` envelope through one shared core helper, so the shape is byte-identical.
  - **`prev_cursor` removed** (breaking): cursor walks are next-only (Stripe-style) — SQL keyset "previous" requires a reversed query and was only ever implemented in memory.
  - **`order_by` is forced to the cursor field during cursor walks** (documented on the query param) — previously the three adapters could diverge on sort semantics mid-walk.
  - **No silent degradation**: cursor query params and `next_cursor` only appear in the OpenAPI schema when the endpoint enables cursor pagination AND the adapter supports it; enabling it on an unsupporting adapter throws `ConfigurationException` instead of quietly serving offset pages.
  - List-query logic deduplicated per adapter (`executeDrizzleListQuery` / memory store query helper, mirroring Prisma's existing `executePrismaQuery`) and batch OpenAPI scaffolding shared by the three id-keyed batch verbs.

- bf12169: `hono-crud` is now a peerDependency (caret range) instead of an exact-pinned dependency. Previously, published packages pinned the exact core version (e.g. `0.13.13`), so an app on any other core version got two physical copies of `hono-crud` installed — silently corrupting satellite exception codes through `createErrorHandler` (e.g. `RATE_LIMIT_EXCEEDED` degraded to `HTTP_ERROR`, `details.retryAfter` dropped) and breaking `setLogger()` for all adapter logging. The resolver now dedupes onto the app's single copy. npm >= 7 and pnpm >= 8 auto-install peers, so installs are unchanged.
- 7a7808d: Verb & sugar-surface parity batch:

  - **Config API verb parity**: `defineEndpoints` gains the 5 missing verbs — `bulkPatch`, `versionHistory`, `versionRead`, `versionCompare`, `versionRollback` — completing all 22 `registerCrud` slots. `AdapterBundle` gains the matching optional slots, and all three first-party bundles (Memory/Drizzle/Prisma) now fill every slot. `GeneratedEndpoints` is derived as a `Pick` over `CrudEndpoints`, so the two types can never drift again.
  - **Loud config failure (BREAKING)**: configuring a verb whose adapter bundle lacks the matching base class now throws a plain `Error` at definition time instead of silently skipping the route. Correct configurations are unaffected.
  - **BulkPatch on every adapter**: new `DrizzleBulkPatchEndpoint` (single `UPDATE ... WHERE` + RETURNING) and `PrismaBulkPatchEndpoint` (`updateMany`; count-only, `returnRecords` unsupported). `MemoryBulkPatchEndpoint` now respects soft-delete visibility (soft-deleted rows are never patched) and bumps managed `updatedAt` — previously it patched deleted rows and skipped the timestamp bump. Core `BulkPatchEndpoint` ships a default `getUpdateSchema()` (model schema minus managed fields, partial) so it works from the config API without subclassing. New conformance cell pins the contract on all three adapters.
  - **OpenAPI schema overrides now actually merge (fix)**: user-supplied `responses`/`request`/`security`/`operationId` previously type-checked but were clobbered by the generated blocks on every surface. A shared `mergeRouteSchema` seam (exported from `hono-crud`) now merges user blocks over the generated schema in every endpoint `getSchema()`. Config `openapi` widened to `Partial<OpenAPIRouteSchema>` and the builder gains `.openapi(schema)`.
  - **`searchFieldName` → `searchParamName` (BREAKING)**: the list-endpoint inline-search query-param knob is renamed everywhere (`ListEndpoint`, `ListFilterParseOptions`, functional `ListConfig`, `NormalizedEndpointConfig`); it names a query parameter, not a model field. Builder `.searchParam()` and config `search.paramName` spellings are unchanged. The default divergence is deliberate and now documented: inline list search defaults to `'search'`, the dedicated `/search` route to `'q'`.
  - **Builder alias removal (BREAKING)**: pre-1.0 back-compat aliases `orderBy()` and `defaultOrder()` are deleted — `.sortable()` / `.defaultSort()` are the only spellings. The builder also no longer hardcodes its own copy of factory defaults (20/100/'search'/'id'/'sequential'/false); unset knobs pass `undefined` through so `generateEndpointClass` is the single source of defaults (behavior identical).
  - **`bodySchema` parity**: functional `CreateConfig`/`UpdateConfig` gain `bodySchema` and the Create/Update builders gain `.bodySchema(schema)`, matching the class and config APIs. Fixed a factory bug where the generated `getBodySchema` override crashed body-schema-less verbs.
  - **Honest hook typing**: the core create/update/delete trio across functional/builder/config now types the hook context as the exported `HookContext` (previously the actively-wrong `tx?: unknown`) and reuses the exported `AfterUpdateHook`/`AfterDeleteHook` aliases. Extended-verb config hook bags are retyped to what is actually passed (upsert gets `isCreate: boolean`, batch-create gets per-item `(item, index)`, batch-update gets `(id, data)`, import gets `(row, rowNumber, mode, tx?)`, clone's `before` gets the prepared clone payload; phantom `tx` params that were never passed are dropped). Previously-dead config hooks now fire: `search.hooks.after` is wired to `afterSearch`, `batchUpsert.hooks.before/after` to `beforeBatch`/`afterBatch`, and `AggregateEndpoint` gains an `after(result)` lifecycle hook so `aggregate.hooks.after` works.
  - **Env-generic config middlewares**: `EndpointsConfig<M, E>` threads `E` so per-endpoint `middlewares` are `MiddlewareHandler<E>[]`, matching the functional and builder surfaces.

## 0.1.11

### Patch Changes

- 66f789c: Naming + docs sweep (breaking, patch): one name per role across the whole library, and the docs now document the code that exists.

  - Middleware factories: `idempotency()` → `createIdempotencyMiddleware()`. (`multiTenant()`/`apiVersion()` keep their feature-named forms — each anchors an accessor family sharing its prefix; the doctrine in CLAUDE.md documents the rule and the exceptions.)
  - Surface packages are Hono-idiomatic factories you mount yourself: swagger's `setupSwaggerUI`/`setupReDoc`/`setupDocsIndex` (app mutators) become `swaggerUI()`/`redocUI()`/`docsIndex()` returning `MiddlewareHandler` with `SwaggerUIConfig`/`RedocUIConfig`/`DocsIndexConfig` (adopting scalar's `specUrl`/`pageTitle` vocabulary; `UIOptions` deleted); scalar's `setupScalar` is deleted (`app.get(path, scalarUI(config))`); health's `createHealthEndpoints`/`createHealthHandler` collapse into `createHealthRoutes(config): Hono` mounted via `app.route()`.
  - The word "Versioning" now means record history only: HTTP negotiation renames to `ApiVersioningConfig` (was `VersioningMiddlewareConfig`), `ApiVersionStrategy`, `ApiVersionTransformer`, `apiVersionedResponse()`.
  - Multi-tenant has one source-of-truth union: new exported `TenantIdSource` owned by the model-level `MultiTenantConfig`; the middleware config derives from it and renames to `MultiTenantMiddlewareConfig` (was `*Options`). Runtime defaults unchanged.
  - `CrudMcpOptions` → `CrudMcpConfig` per the now-documented Config-vs-Options rule.
  - Rate-limit key prefix unified: one exported `DEFAULT_RATE_LIMIT_KEY_PREFIX = 'rl'`; the KV and Redis storage prefixes no longer add their own divergent defaults ('rl:'/'ratelimit:'), so all backends build identical keys. In-flight rate-limit windows under old prefixes expire naturally.
  - Vestigial `RouterOptions.base`/`docs_url`/`redoc_url` deleted (UI paths live in the swagger/scalar packages; `openapi_url` stays).
  - One API-key hasher: the canonical `hashAPIKey` moves to `auth/hash.ts` and `defaultHashAPIKey` is now an alias of it — hashing is byte-identical, stored keys keep matching.
  - Sorting aliases removed from the functional config: `orderByFields`/`defaultOrderBy`/`defaultOrderDirection` and `SortingConfig.defaultDirection` are gone — canonical `sortFields`/`defaultSort`/`defaultOrder` only.
  - Drizzle's stale 5-verb `DrizzleAdapters` bundle in factory.ts is deleted; the 17-entry bundle in the package barrel is the only one, mirroring prisma and memory.
  - Docs: CLAUDE.md/AGENTS.md gain the naming doctrine and a corrected Drizzle Adapter Pattern section using the real type names (`DrizzleDatabaseConstraint`, `Database<Row>`, `QueryBuilder<Row>`, `cast<Row>()`); all docs/READMEs/examples migrated to the new names and call patterns.

- Updated dependencies [66f789c]
  - hono-crud@0.13.13

## 0.1.10

### Patch Changes

- Updated dependencies [1b4c5dd]
  - hono-crud@0.13.12

## 0.1.9

### Patch Changes

- 97e92f5: Dedup batch: the edge-safe in-memory TTL machinery, the cache entry wire format, and the relation-batching control flow each now live in exactly one place.

  - New internal `MemoryTtlStore` in core (exported via `hono-crud/internal`) owns lazy cleanup-on-access, expiry-on-read, and insertion-order capacity eviction. The cache, rate-limit, and idempotency memory storages compose it, supplying only their entry shapes and domain indices (cache tag index via an eviction hook, idempotency locks as a second store). Public constructor options are unchanged. The logging memory storage intentionally stays standalone — its newest-first ordering is a different structure, not drift.
  - New cache entry codec (`packages/cache/src/entry.ts`, internal): `buildCacheEntry` / `normalizeStoredEntry` / `isCacheEntryExpired` shared by the memory, Redis, and Cloudflare KV backends — including the single canonical legacy-Date migration guard, so already-persisted entries keep reading identically.
  - New relation-batching orchestrator in core (exported via `hono-crud/internal`): the ORM-agnostic control flow (key collection, grouping, map-back, lookup-map dispatch over hasOne/hasMany/belongsTo) is shared; drizzle, prisma, and memory supply only their query adapters. N+1 batching fixes now land in one place.
  - Two deliberate behavior fixes that the dedup surfaced: (1) single-item relation reads in the memory and drizzle adapters now always set the relation key (`null` / `[]` instead of absent), matching the batch path and prisma — this also fixes memory's belongsTo gating on the row's own `id` instead of the foreign key; (2) the rate-limit fixed window no longer slides its stored expiry on within-window increments — the window keeps its original `windowStart + windowMs` end.
  - Internal-only removals (never publicly exported): memory's `loadRelation`, prisma's `loadPrismaRelation`.

- Updated dependencies [97e92f5]
  - hono-crud@0.13.11

## 0.1.8

### Patch Changes

- 8244828: Storage unification (breaking, patch): one injection story and one contract shape for all eight first-party storages.

  - `createCrudMiddleware` / `CrudMiddlewareConfig` are removed. `createStorageMiddleware` is the single injection middleware and now accepts all eight slots (`loggingStorage`, `auditStorage`, `versioningStorage`, `apiKeyStorage`, `cacheStorage`, `rateLimitStorage`, `idempotencyStorage`, `eventEmitter`), each writing the matching `CONTEXT_KEYS` context var. New single-storage factories: `createCacheStorageMiddleware`, `createRateLimitStorageMiddleware`, `createIdempotencyStorageMiddleware`.
  - `CONTEXT_KEYS` (now exported from `hono-crud` and `hono-crud/internal`) is the complete registry of context-var keys, adding `db`, `cacheStorage`, `rateLimitStorage`, `idempotencyStorage`, `rateLimit`, `rateLimitKey`, `responseEnvelope`, `policies`. All key strings are unchanged; cache/rate-limit/idempotency context resolution is now actually live (previously their context tier read keys no middleware wrote).
  - Every storage feature exposes the same two-getter contract: `getXStorage(): T | null` (never throws) plus `getXStorageRequired(): T`. Consequences: `getAuditStorage` / `getVersioningStorage` / `getCacheStorage` return types are now nullable (`getCacheStorage` stays never-null at runtime via its lazy memory default); `getIdempotencyStorage` no longer throws — the old throwing behavior moved to `getIdempotencyStorageRequired`. New: `getLoggingStorageRequired`, `getAuditStorageRequired`, `getVersioningStorageRequired`, `getCacheStorageRequired`, `getRateLimitStorageRequired`, `getIdempotencyStorageRequired`.
  - `VersioningStorage.save(entry)` is renamed to `store(tableName, entry)` — interface method rename; third-party implementations must update. The `entry.id.split(':')` table-name hack is gone and `VersionManager` no longer duck-types.
  - `CacheStorage.set` option `ttl` (seconds) is now `ttlMs` (milliseconds); cache storage constructors take `defaultTtlMs` (default `300_000`) instead of `defaultTtl`. User-facing `CacheConfig.ttl` stays seconds and is converted once in the mixin.
  - `IdempotencyStorage.destroy` is now optional and `cleanup?(): Promise<number>` is part of the optional contract (the memory implementation's cleanup returns the number of entries removed).
  - `APIKeyConfig.lookupKey` is now optional and `APIKeyConfig.storage?: APIKeyStorage` was added; the API-key middleware resolves storage through the registry (explicit > context > global), so `setAPIKeyStorage` is no longer a silent no-op. Configs with neither `lookupKey` nor a resolvable storage throw `ConfigurationException`.
  - The `CacheStorage` / `RateLimitStorage` / `IdempotencyStorage` contracts now live in core and are re-exported by their plugins via `hono-crud/internal` (type identity preserved).
  - Endpoints now thread the request context into audit/versioning managers, so context-injected storage is honored (previously silently ignored).
  - Non-breaking type tightening: `POLICIES_CONTEXT_KEY` narrows from `string` to its literal type.

- Updated dependencies [8244828]
  - hono-crud@0.13.10

## 0.1.7

### Patch Changes

- dd62008: Aggregate filters now fail closed on unknown operators across all adapters. Memory's `MemoryAggregateEndpoint` delegated to its own inline 6-operator switch with a fail-open default (unknown operators matched every record); it now delegates to `matchesFilter()`, the fail-closed single source of truth, and supports all 12 operators. Prisma's aggregate where-builder forwarded unrecognized operator strings verbatim into the Prisma where clause and 500'd on documented operators like `between`/`ilike`; it now validates with `isFilterOperator()` and delegates to `buildPrismaWhere`. Drizzle's aggregate path cast untrusted operator strings and crashed via `assertNever` on unknown operators; it now validates first and pushes a never-true condition instead. In every adapter an unknown operator now matches nothing (count 0) instead of leaking data or crashing.
- dd62008: Publishing metadata fixes: `CHANGELOG.md` is now included in the published npm artifact (it was missing from the `files` allowlist everywhere except core), and the lazily-loaded libraries `drizzle-zod` (drizzle), `pluralize` and `fastest-levenshtein` (prisma) are now optional peer dependencies — they are dynamically imported with graceful fallbacks, so consumers who don't use those features no longer have to install them.
- Updated dependencies [dd62008]
  - hono-crud@0.13.9

## 0.1.6

### Patch Changes

- 255aaf3: Thread a row/DB type generic through both ORM adapters so query results are typed instead of `unknown`, removing the internal `as ModelObject<...>` laundering casts. Breaking: the Drizzle adapter drops the `DrizzleDatabase`/`DrizzleDB` aliases (use `DrizzleDatabaseConstraint` or the new third `DB` generic on endpoint classes) and its public API no longer references drizzle-orm builder types (`Table`/`Column`/`SQL`); `PrismaModelOperations` gains a `Row` type parameter plus `aggregate`/`groupBy` members.

## 0.1.5

### Patch Changes

- b880e53: Type-safety hardening (phase 1): eliminate type/schema drift and silent fall-throughs.

  - **Unify `HonoOpenAPIApp`.** The publicly re-exported type was a 4-verb subset that disagreed with the 7-verb superset `fromHono` actually returns; both now resolve to one canonical definition, so typing the documented `HonoOpenAPIApp` and calling `.options()`/`.head()`/`.doc()` type-checks.
  - **Closed-union exhaustiveness.** Filter-operator handling now goes through a single shared `matchesFilter` in the in-memory adapter (the four copy-pasted switches had drifted — one was missing `between` and silently matched every row), and the Drizzle/Prisma/aggregate switches gained `assertNever` exhaustiveness guards so a future operator is a compile error rather than a silent gap.
  - **Validate untrusted filter operators.** `parseFilterValue` no longer blindly casts an unrecognized `field[op]=value` token to `FilterOperator` (which downstream adapters silently ignored, disabling the filter); unknown operators now fall back to literal equality. `FilterOperator` is now derived from a single `as const` `FILTER_OPERATORS` source with an `isFilterOperator` guard.
  - **Scalar config.** `@hono-crud/scalar` no longer escapes its own typing via `as Record<string, unknown>`; `ScalarTheme` is derived from the upstream `ApiReferenceConfiguration` and `scalarUI` has an explicit return type.
  - **De-duplicated casts.** Added a localized `readResponseEnvelope(ctx)` accessor and a Drizzle `readCount`/`CountRow` helper, removing repeated inline casts.

  New exports: `FILTER_OPERATORS`, `isFilterOperator`, `assertNever`, `readResponseEnvelope` (from `hono-crud`); `readCount`/`CountRow` (from `@hono-crud/drizzle`). All additive; no breaking changes.

- 18a86c2: Type-safety hardening (phase 2): derive types from single `as const` / Zod sources so the compile-time union and its runtime validators can no longer drift.

  - **Union single-sources.** `SortDirection`, `SearchMode`, `AggregateOperation`, `JWTAlgorithm` (core) and `DrizzleDialect` (drizzle) are now derived from exported `as const` arrays (`SORT_DIRECTIONS`, `SEARCH_MODES`, `AGGREGATE_OPERATIONS`, `JWT_ALGORITHMS`, `DRIZZLE_DIALECTS`). The three `z.enum(['asc','desc'])` schemas and the `z.enum(['any','all','phrase'])` schema now reference these arrays, and the aggregate query parser derives its runtime operation lists from `AGGREGATE_OPERATIONS` instead of hand-maintained copies.
  - **Removed a redundant type.** The JWT middleware's `HonoAlgorithm` type and its hand-maintained `supported` allow-list were exact duplicates of `JWTAlgorithm`; both are gone (and with them two casts) — `validateAlgorithm` checks against `JWT_ALGORITHMS` directly.
  - **`SortSpec`.** The repeated inline `{ field: string; order: 'asc' | 'desc' }` shape across list/search/builder/functional/config is now the named `SortSpec` type.
  - **Schema-derived shapes.** `EncryptedValue` is inferred from a new `encryptedValueSchema` and `isEncryptedValue` validates with `.safeParse` (one shape, not a hand-written twin). `CrudEventType` is single-sourced from `CRUD_EVENT_TYPES`, and the webhook event-filter template-literal type derives from it, so a new event type can't silently become unfilterable.

  New additive exports: `SORT_DIRECTIONS`, `SEARCH_MODES`, `AGGREGATE_OPERATIONS`, `SortDirection`, `SortSpec`, `JWT_ALGORITHMS`, `CRUD_EVENT_TYPES`, `encryptedValueSchema` (from `hono-crud`); `DRIZZLE_DIALECTS`, `readCount`, `CountRow` (from `@hono-crud/drizzle`). All derived types are structurally identical to what they replaced — no breaking changes.

- Updated dependencies [f8e5208]
- Updated dependencies [3ab0514]
- Updated dependencies [0538c4a]
- Updated dependencies [b880e53]
- Updated dependencies [a41b5d7]
- Updated dependencies [18a86c2]
  - hono-crud@0.13.8

## 0.1.4

### Patch Changes

- Updated dependencies [245ca0b]
  - hono-crud@0.13.7

## 0.1.3

### Patch Changes

- Updated dependencies [3278d26]
  - hono-crud@0.13.6

## 0.1.2

### Patch Changes

- Updated dependencies [c95d8dc]
  - hono-crud@0.13.5

## 0.1.1

### Patch Changes

- Updated dependencies [6c22eaa]
  - hono-crud@0.13.4
