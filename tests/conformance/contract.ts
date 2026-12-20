/**
 * Cross-adapter conformance contract: descriptor types + exact-assertion helpers.
 *
 * Audit findings 73/74/76: the behavioral surface (soft-delete where-clauses,
 * operator translation, unique-409 detection, finalize pipeline, ...) is
 * reimplemented per adapter, but contracts were pinned almost exclusively
 * against the memory adapter — the structural cause of adapter drift. This
 * suite runs ONE set of contract cells against every adapter through the real
 * HTTP surface, asserting exact status codes and exact error-envelope shapes.
 *
 * Capability skips are explicit and named in test titles; an adapter never
 * goes silently green on a contract it does not actually run.
 */
import { expect } from 'vitest';

// ============================================================================
// Adapter descriptor
// ============================================================================

/** Minimal surface of a mounted conformance app (fromHono wrapper or Hono). */
export interface ConformanceApp {
  request(path: string, init?: RequestInit): Response | Promise<Response>;
}

/**
 * How tenant scoping is wired for a given adapter leg.
 *
 * Memory/drizzle use a dedicated nullable `tenantId` column. The prisma leg
 * reuses the examples schema (`examples/prisma/schema.prisma`), which has no
 * tenant column — there the existing `status` enum column doubles as the
 * tenant discriminator (`active` vs `pending`). Tenant enforcement lives
 * entirely in core (extra equality filter + create-injection), so the
 * contract under test is identical: the adapter must faithfully apply the
 * additional filters core hands it.
 */
export interface TenantWiring {
  /** Model field carrying the tenant discriminator. */
  field: string;
  /** Header read by the `multiTenant()` middleware (its default). */
  headerName: string;
  tenantA: string;
  tenantB: string;
}

export interface ConformanceCapabilities {
  /**
   * Whether the backing store enforces the model's unique column (email).
   * The memory adapter has no constraint surface and the framework has no
   * model-level unique declaration, so it genuinely cannot run the
   * unique-conflict cell. Skips referencing this capability are named.
   */
  uniqueConstraints: boolean;
  /**
   * 'epoch-ms': library-managed timestamps (`Model.timestamps: true`,
   * numbers from `Date.now()`).
   * 'iso-datetime': DB-managed timestamps (Prisma `@default(now())` /
   * `@updatedAt`, serialized as ISO strings).
   * Either way the contract is: both fields set on create, `updatedAt`
   * strictly bumped on update, `createdAt` immutable.
   */
  timestampKind: 'epoch-ms' | 'iso-datetime';
  /**
   * 'rollback': with `useTransaction = true`, an after-hook throw rolls the
   *   parent write back (transactional hook pair).
   * 'noop-sentinel': no transaction machinery; the documented LOUD contract
   *   is `HookContext.db.tx === <frozen sentinel>` and no rollback
   *   (memory adapter, `MEMORY_NOOP_TX`).
   */
  transactionalHooks: 'rollback' | 'noop-sentinel';
  /**
   * Whether this leg's conformance model carries an owner-scoped self-relation
   * (`parent` belongsTo via `parentId`, `scope` tied to the tenant + soft-delete
   * columns), so the relation-include scoping cell can run. False on the prisma
   * leg — it reuses the fixed examples `users` schema, which has no self-relation
   * column; the skip is named.
   */
  relationScoping: boolean;
  /**
   * Whether this leg mounts the `defineModels` registry graph — a circular
   * authors↔articles pair at `/registry-authors` + `/registry-articles`,
   * authored with NO hand-supplied relation `schema`/`table` (both
   * auto-populated by the factory from the sibling entries) — plus a served
   * `/openapi.json` document, so the model-registry cells can assert include
   * resolution, documented include shapes, and nested-write body validation.
   * False on the prisma leg — it reuses the fixed examples schema, which has
   * no registry tables; the skip is named.
   */
  modelRegistry: boolean;
  /**
   * Whether this leg registers batch verbs (`batchDelete` / `batchUpdate` /
   * `batchRestore`) on the multi-tenant model, so the batch owner-scoping cell
   * can assert a tenant cannot batch-mutate another tenant's rows by id. False
   * on the prisma leg — its tenant variant reuses the fixed examples schema and
   * registers no batch verbs there; the skip is named.
   */
  batchTenantScoping: boolean;
  /**
   * Whether this leg registers the extended read/bulk verbs (`aggregate` /
   * `search` / `export` / `bulkPatch`) on the multi-tenant model, so the
   * extended-verb owner-scoping cell can assert none of them ever read,
   * aggregate, or mutate another tenant's rows. These verbs build their WHERE
   * from a parsed filter set (not a client id list), so the contract is: core's
   * `applyTenantScope` injects the owner equality into that set before the
   * adapter runs the query. False on the prisma leg — its tenant variant reuses
   * the fixed examples schema and registers none of these verbs there; the skip
   * is named.
   */
  extendedVerbTenantScoping: boolean;
  /**
   * Whether this leg registers a `fieldEncryption` model (an `/enc-items`
   * route family whose `secret` field is AES-GCM encrypted at rest) AND can
   * inspect the raw stored value via `AdapterContext.inspectStoredField`, so
   * the field-encryption cell can assert ciphertext-at-rest across every write
   * verb and decrypted values on every returning verb.
   *
   * True on memory (schemaless store, raw value read via `getStore`) and
   * drizzle (a `secret` JSON-mode column, raw value read with a direct SQL
   * SELECT). False on the prisma leg — it reuses the fixed examples `users`
   * schema, which has no JSON column to hold the `{ ct, iv, v }` envelope an
   * encrypted field serializes to; the skip is named.
   */
  fieldEncryption: boolean;
  /**
   * Whether this leg's `fieldEncryption` model ALSO wires versioning + audit
   * (version-history endpoints + an inspectable audit store), so the
   * encrypted-consistency cells can assert that audit inputs, version-history
   * snapshots, and rollback-at-rest carry PLAINTEXT / valid historical
   * ciphertext under encryption. True on memory (cheap in-process version +
   * audit stores + `inspectAudit`) and drizzle (its enc leg wires
   * DrizzleVersioningStorage + DrizzleAuditLogStorage + the four version-history
   * endpoints, with `inspectAudit` reading the durable audit store). False on
   * prisma — it wires no version-history endpoints on its enc leg; the skip is
   * named. The behavior under test is core/adapter-agnostic (it lives in the
   * core endpoint layer), so the memory + drizzle legs are sufficient
   * conformance anchors and the core-level unit suite covers the behavior in
   * full.
   */
  encryptedHistoryAudit: boolean;
  /**
   * Whether this leg's bulk-patch verb SURFACES the patched rows back to the
   * core handler (so `returnRecords` works, the patched records are decrypted on
   * return, AND one `bulk_patched` event fires per affected row). True on memory
   * and drizzle — both re-read/return the mutated rows. False on prisma: its
   * bulk-patch is a single count-only `updateMany`, which returns only a row
   * count, never the rows. Core emits `bulk_patched` per record and can only do
   * so when the adapter surfaces them (see core/src/endpoints/bulk-patch.ts —
   * events fire off `decryptedRecords`), so prisma bulk-patch emits NO events.
   * This is a confirmed, documented divergence, PINNED (never fixed) by the
   * prisma-only zero-events cell in cells/events.ts; the encryption cell's
   * bulk-patch return-plaintext assertion is likewise gated on this flag while
   * its ciphertext-at-rest assertion still runs everywhere.
   */
  bulkPatchReturnsRecords: boolean;
  /**
   * Whether this leg's finalize model (`/finalize-items`) is versioned and
   * mounts `update` plus the four version verbs, so the finalize cell can
   * assert that version history, version read, compare and rollback never echo
   * a stored column the schema leaves out. True on memory and drizzle. False on
   * prisma: it reuses the fixed examples `users` schema, which has no version
   * column; the skip is named.
   */
  versionHistory: boolean;
  /**
   * How this leg answers an aggregate request that names a field count
   * (`?count=<field>`). The counts and the response envelope are the same
   * either way; what differs is listed here, and the aggregate cells assert
   * each variant by name.
   *
   * 'in-memory': the adapter reads the matching rows and core's
   *   `computeAggregations` does the rest (memory, drizzle). Grouping builds
   *   its keys from strings, so a numeric group key comes back as a string
   *   (`{ age: '28' }`), and `avg` over no values is `null`.
   * 'native': the database computes it (prisma `_count: { <field>: true }` in
   *   `aggregate` / `groupBy`). Group keys keep their column type
   *   (`{ age: 28 }`; a BigInt column's is a string, as on every leg), `avg`
   *   over no values is `0` (the native mapping's default), and no row is
   *   read into memory: the leg exposes
   *   `AdapterContext.inspectAggregateRowReads` so the cell can prove it.
   */
  aggregateFieldCounts: 'in-memory' | 'native';
  /**
   * What `sum` / `min` / `max` over a BigInt column return. Every leg mounts
   * the BigInt model's aggregate verb at `/big-items/aggregate` and fills it
   * through `AdapterContext.seedBigIntRows`; its rows hold JS bigints. A
   * BigInt group key is not in question: it is a string on every leg.
   *
   * 'skipped': the rows go through core's `computeAggregations`, which sums
   *   and compares JS numbers only, so a bigint is skipped: `sum` is 0 and
   *   `min` / `max` are null (memory, drizzle).
   * 'number': the database computes them and the adapter returns numbers,
   *   the nearest double for a value beyond `Number.MAX_SAFE_INTEGER`
   *   (prisma `aggregate` / `groupBy`, which hand back bigints).
   */
  aggregateBigIntValues: 'skipped' | 'number';
  /**
   * Which rows of one `batchCreate` request share their timestamps. On every
   * leg a row's own `createdAt` and `updatedAt` are the same instant; this
   * says how far that instant reaches.
   *
   * 'batch': the library stamps the rows (`Model.timestamps`) and reads the
   *   clock once for the whole request, so every row of a batch carries the
   *   same instant (memory, drizzle).
   * 'row': the library stamps nothing; Prisma Client fills `@default(now())`
   *   and `@updatedAt` itself, once per statement, and the adapter's
   *   `batchCreate` issues one `create` per row. Each row therefore has its
   *   own instant (prisma).
   */
  batchCreateInstant: 'batch' | 'row';
}

/** A row of the BigInt model (`/big-items`), as `seedBigIntRows` stores it. */
export interface ConformanceBigIntRow {
  id: string;
  ownerId: bigint;
  amount: bigint | null;
}

/** A single audit-store entry as the conformance suite inspects it. */
export interface ConformanceAuditEntry {
  action: string;
  recordId: string | number;
  record?: Record<string, unknown>;
  previousRecord?: Record<string, unknown>;
  changes?: Array<{ field: string; oldValue?: unknown; newValue?: unknown }>;
}

export interface HookObservation {
  phase: 'before' | 'after';
  /** Shallow copy of the record the hook observed. */
  data: Record<string, unknown>;
  /** `HookContext.db.tx` as seen by the hook. */
  tx: unknown;
}

export interface HookRecorder {
  observations: HookObservation[];
  /** When true, the after-hook throws (exercises rollback semantics). */
  failAfter: boolean;
}

export interface AdapterContext {
  app: ConformanceApp;
  hookRecorder: HookRecorder;
  /** Wipe all rows + the hook recorder. Runs in beforeEach. */
  reset(): Promise<void>;
  teardown?(): Promise<void>;
  /**
   * Reads a single field's RAW stored value for the encryption model's row
   * `id`, bypassing the adapter read path (so no decrypt runs). Returns the
   * value exactly as it sits at rest: the `{ ct, iv, v }` envelope as an object
   * (memory) or its JSON-string serialization (drizzle JSON column), or the
   * plaintext when a verb wrote plaintext. `undefined` when the row/field is
   * absent. Present only on legs whose `fieldEncryption` capability is true.
   */
  inspectStoredField?(id: string, field: string): Promise<unknown>;
  /**
   * Returns the audit-store entries recorded so far, for the encrypted
   * consistency cells to assert audit inputs carry plaintext. Present only on
   * legs whose `encryptedHistoryAudit` capability is true. May resolve
   * asynchronously: the memory leg reads its in-process store synchronously,
   * while a durable leg (drizzle) reads its rows back over SQL — callers must
   * `await` the result.
   */
  inspectAudit?(): ConformanceAuditEntry[] | Promise<ConformanceAuditEntry[]>;
  /**
   * How many times the leg's aggregate endpoints (`/items`, `/big-items`) have
   * read rows into memory since the last `reset()`. Present only on legs whose
   * `aggregateFieldCounts` capability is 'native': there a row read means an
   * in-memory aggregation, which is also what a failed native call silently
   * falls back to.
   */
  inspectAggregateRowReads?(): number;
  /**
   * Writes rows of the BigInt model straight into the leg's store, bypassing
   * HTTP: a row holding a bigint cannot go through the create verb, whose JSON
   * request and response carry none. `reset()` removes them.
   */
  seedBigIntRows(rows: readonly ConformanceBigIntRow[]): Promise<void>;
}

export interface AdapterDescriptor {
  name: string;
  capabilities: ConformanceCapabilities;
  tenant: TenantWiring;
  /** Expected `HookContext.db.tx` value for 'noop-sentinel' adapters. */
  noopTxSentinel?: unknown;
  setup(): Promise<AdapterContext>;
}

/** Lazily resolves the context built in the adapter describe's beforeAll. */
export type CtxGetter = () => AdapterContext;

// ============================================================================
// Response envelopes (the canonical shapes, pinned exactly)
// ============================================================================

/** `ApiException.toJSON()` / `OpenAPIRoute.error()` envelope. */
export interface ErrorEnvelope {
  success: false;
  error: { code: string; message: string; details?: unknown };
}

export interface SuccessEnvelope<T> {
  success: true;
  result: T;
}

/** Offset-pagination metadata (PaginatedResult.result_info, core/types.ts). */
export interface ResultInfo {
  page: number;
  per_page: number;
  total_count: number;
  total_pages: number;
  has_next_page: boolean;
  has_prev_page: boolean;
}

export interface ListEnvelope<T> {
  success: true;
  result: T[];
  result_info: ResultInfo;
}

/**
 * Cursor-mode pagination metadata (bidirectional keyset walks). Exact shape
 * pinned by the cursor-pagination cell: `page` is always 0, no
 * `total_pages`; `next_cursor` only while rows exist after the page and
 * `prev_cursor` only while rows exist before it.
 */
export interface CursorResultInfo {
  page: 0;
  per_page: number;
  total_count: number;
  has_next_page: boolean;
  has_prev_page: boolean;
  next_cursor?: string;
  prev_cursor?: string;
}

export interface CursorListEnvelope<T> {
  success: true;
  result: T[];
  result_info: CursorResultInfo;
}

/** Single upsert: `{ success, result, created }`, 201 created / 200 updated. */
export interface UpsertEnvelope<T> {
  success: true;
  result: T;
  created: boolean;
}

/**
 * BatchUpsert request body is a BARE ARRAY of items (unlike batchCreate's
 * `{ items: [...] }`); each result item wraps the record in `data` plus a
 * per-item `created` flag.
 */
export interface BatchUpsertItem<T> {
  data: T;
  created: boolean;
}

export interface BatchUpsertResult<T> {
  items: BatchUpsertItem<T>[];
  createdCount: number;
  updatedCount: number;
  totalCount: number;
}

export interface BatchCreateResult<T> {
  created: T[];
  count: number;
}

export interface BatchDeleteResult<T> {
  deleted: T[];
  count: number;
}

/** A conformance record as returned over HTTP. */
export interface ConformanceRecord {
  id: string;
  name: string;
  email: string;
  role: string;
  age?: number | null;
  deletedAt?: string | null;
  createdAt?: number | string;
  updatedAt?: number | string;
  [field: string]: unknown;
}

// ============================================================================
// HTTP + assertion helpers
// ============================================================================

export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Quoted, 32-hex-char truncated SHA-256 (core/utils/etag.ts). */
export const ETAG_SHAPE = /^"[0-9a-f]{32}"$/;

export function jsonInit(
  method: string,
  body: unknown,
  headers: Record<string, string> = {},
): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

export async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

/**
 * Asserts the exact error contract: status code, `success: false`, exact
 * `error.code`, and a non-empty `error.message` string.
 */
export async function expectError(
  response: Response,
  status: number,
  code: string,
): Promise<ErrorEnvelope> {
  expect(response.status).toBe(status);
  const body = await readJson<ErrorEnvelope>(response);
  expect(body.success).toBe(false);
  expect(body.error.code).toBe(code);
  expect(typeof body.error.message).toBe('string');
  expect(body.error.message.length).toBeGreaterThan(0);
  return body;
}

/** Asserts exact status + `success: true` and returns the result payload. */
export async function expectSuccess<T>(response: Response, status: number): Promise<T> {
  expect(response.status).toBe(status);
  const body = await readJson<SuccessEnvelope<T>>(response);
  expect(body.success).toBe(true);
  return body.result;
}

/** Asserts a 200 list envelope and returns it (result + result_info). */
export async function expectList(response: Response): Promise<ListEnvelope<ConformanceRecord>> {
  expect(response.status).toBe(200);
  const body = await readJson<ListEnvelope<ConformanceRecord>>(response);
  expect(body.success).toBe(true);
  expect(Array.isArray(body.result)).toBe(true);
  return body;
}

/** POSTs a record and asserts the exact create contract (201 + uuid id). */
export async function createRecord(
  app: ConformanceApp,
  basePath: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<ConformanceRecord> {
  const response = await app.request(basePath, jsonInit('POST', body, headers));
  const result = await expectSuccess<ConformanceRecord>(response, 201);
  expect(result.id).toMatch(UUID_V4);
  return result;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Normalizes a timestamp value to epoch milliseconds, asserting the
 * capability-declared representation on the way.
 */
export function timestampToMillis(
  value: unknown,
  kind: ConformanceCapabilities['timestampKind'],
): number {
  if (kind === 'epoch-ms') {
    expect(typeof value).toBe('number');
    return value as number;
  }
  expect(typeof value).toBe('string');
  const millis = Date.parse(value as string);
  expect(Number.isNaN(millis)).toBe(false);
  return millis;
}
