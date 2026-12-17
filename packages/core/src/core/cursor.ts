/**
 * Cursor-pagination codecs and envelope builders.
 *
 * `encodeCursor`/`decodeCursor` are the original opaque base64 wrapper around
 * a single cursor value (public API, unchanged). The keyset helpers below add
 * bidirectional walks (`next_cursor` + `prev_cursor`) with a primary-key
 * tie-break, while still emitting and accepting the original token format.
 */

import type { PaginatedResult } from './types';

/** Encodes a cursor value to an opaque base64 string. */
export function encodeCursor(value: string | number): string {
  return btoa(String(value));
}

/**
 * Decodes an opaque cursor string back to the original value.
 * Returns null if the cursor is invalid.
 */
export function decodeCursor(cursor: string): string | null {
  try {
    return atob(cursor);
  } catch {
    return null;
  }
}

// ============================================================================
// Keyset cursor tokens (bidirectional)
// ============================================================================

/** Walk direction a cursor token asks for. */
export type CursorDirection = 'next' | 'prev';

/**
 * A decoded keyset cursor: the walk direction plus the boundary row's values
 * for the key fields (see {@link cursorKeyFields}), in key-field order.
 *
 * `values` may be SHORTER than the key-field list: a legacy single-value
 * cursor (pre-bidirectional `next_cursor`) carries only the cursor field, and
 * the keyset predicate then compares that prefix alone — exactly the old
 * `WHERE cursorField > value` window.
 */
export interface DecodedCursor {
  direction: CursorDirection;
  values: unknown[];
  /**
   * True for a legacy {@link encodeCursor} token: its single value is always
   * a string (cursors used to round-trip through `String()`), so adapters
   * with typed query builders coerce it to the column's native type.
   */
  legacy: boolean;
}

/**
 * Prefix of structured cursor tokens. `.` is outside the base64 alphabet, so
 * a structured token can never be mistaken for a legacy {@link encodeCursor}
 * token (and `atob` rejects it, so legacy decoders treat it as invalid).
 */
const TOKEN_PREFIX = 'c2.';

/** JSON tag for Date boundary values (timestamp cursor fields). */
const DATE_TAG = '$date';

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(value: string): Uint8Array {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeTokenValue(value: unknown): unknown {
  if (value instanceof Date) return { [DATE_TAG]: value.toISOString() };
  if (typeof value === 'bigint') return value.toString();
  return value;
}

function decodeTokenValue(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && DATE_TAG in value) {
    const iso = (value as Record<string, unknown>)[DATE_TAG];
    return typeof iso === 'string' ? new Date(iso) : undefined;
  }
  return value;
}

function isTokenScalar(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value instanceof Date
  );
}

/**
 * The ordered key fields of a keyset walk: the cursor field, then every
 * primary-key field not already covered — the same total order the adapters
 * emit for sorted reads (`ORDER BY cursorField, pk…`). The primary-key
 * tie-break makes a non-unique cursor field (e.g. `createdAt`) walk every row
 * exactly once in both directions.
 */
export function cursorKeyFields(
  cursorField: string,
  primaryKeys: readonly string[] = [],
): string[] {
  return [cursorField, ...primaryKeys.filter((key) => key !== cursorField)];
}

/**
 * Encodes a keyset cursor for `row` over `keyFields` in `direction`.
 *
 * Backward compatible by construction: a `next` cursor over a single key
 * field whose value is a string or number is emitted in the original
 * {@link encodeCursor} format (base64 of the value), so `next_cursor` is
 * byte-identical to earlier releases whenever the cursor field is the sole
 * primary key. Every other cursor (prev direction, a primary-key tie-break,
 * Date values) is a structured, URL-safe `c2.` token.
 */
export function encodeKeysetCursor(
  row: Record<string, unknown>,
  keyFields: readonly string[],
  direction: CursorDirection,
): string {
  const values = keyFields.map((field) => row[field]);
  const [first] = values;
  if (
    direction === 'next' &&
    values.length === 1 &&
    (typeof first === 'string' || typeof first === 'number')
  ) {
    return encodeCursor(first);
  }
  const payload = JSON.stringify({
    d: direction === 'prev' ? 'p' : 'n',
    k: values.map(encodeTokenValue),
  });
  return TOKEN_PREFIX + bytesToBase64Url(new TextEncoder().encode(payload));
}

/**
 * Decodes a keyset cursor token produced by {@link encodeKeysetCursor} — or
 * a legacy {@link encodeCursor} token, which decodes as a `next` cursor over
 * the cursor field alone. Returns `null` for anything malformed (callers
 * start the walk from the beginning, as before) or for a structured token
 * carrying more values than `keyFields` (a cursor minted for a different key
 * shape).
 */
export function decodeKeysetCursor(
  token: string,
  keyFields: readonly string[],
): DecodedCursor | null {
  if (!token.startsWith(TOKEN_PREFIX)) {
    const legacy = decodeCursor(token);
    return legacy === null ? null : { direction: 'next', values: [legacy], legacy: true };
  }
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder().decode(base64UrlToBytes(token.slice(TOKEN_PREFIX.length))),
    );
    if (parsed === null || typeof parsed !== 'object') return null;
    const { d, k } = parsed as { d?: unknown; k?: unknown };
    if ((d !== 'n' && d !== 'p') || !Array.isArray(k)) return null;
    if (k.length === 0 || k.length > keyFields.length) return null;
    const values = k.map(decodeTokenValue);
    if (!values.every(isTokenScalar)) return null;
    return { direction: d === 'p' ? 'prev' : 'next', values, legacy: false };
  } catch {
    return null;
  }
}

/**
 * Compares two keyset values the way the memory adapter's sort does: numbers
 * numerically (a string-carried legacy value is coerced), Dates by time, and
 * everything else as strings.
 */
function compareKeyValue(rowValue: unknown, cursorValue: unknown): number {
  if (typeof rowValue === 'number') {
    const other = Number(cursorValue);
    return rowValue === other ? 0 : rowValue < other ? -1 : 1;
  }
  if (rowValue instanceof Date) {
    const a = rowValue.getTime();
    const b =
      cursorValue instanceof Date ? cursorValue.getTime() : new Date(String(cursorValue)).getTime();
    return a === b ? 0 : a < b ? -1 : 1;
  }
  const a = String(rowValue);
  const b = cursorValue instanceof Date ? cursorValue.toISOString() : String(cursorValue);
  return a === b ? 0 : a < b ? -1 : 1;
}

/**
 * In-memory keyset predicate: whether `row` lies strictly after (`next`) or
 * strictly before (`prev`) the decoded boundary in the lexicographic order of
 * `keyFields` (only the first `cursor.values.length` fields are compared).
 * The SQL adapters build the same predicate as a WHERE clause.
 */
export function isPastCursor(
  row: Record<string, unknown>,
  keyFields: readonly string[],
  cursor: DecodedCursor,
): boolean {
  for (let i = 0; i < cursor.values.length; i++) {
    const cmp = compareKeyValue(row[keyFields[i]], cursor.values[i]);
    if (cmp !== 0) return cursor.direction === 'next' ? cmp > 0 : cmp < 0;
  }
  return false;
}

/**
 * Resolved keyset window for one cursor-mode list request — shared by the
 * three adapters so the token/direction rules are defined once.
 */
export interface CursorWindow {
  /** Page size (`?limit=`, falling back to per_page, then the adapter default). */
  limit: number;
  /** Ordered key fields (`cursorField`, then the primary-key tie-break). */
  keyFields: string[];
  /** Walk direction: `prev` fetches the rows before the boundary, descending. */
  direction: CursorDirection;
  /** The decoded boundary, or `null` on the first page / an invalid cursor. */
  cursor: DecodedCursor | null;
}

/** Resolves the {@link CursorWindow} of a cursor-mode list request. */
export function resolveCursorWindow(input: {
  cursor?: string;
  limit?: number;
  perPage?: number;
  defaultPerPage: number;
  cursorField: string;
  primaryKeys: readonly string[];
}): CursorWindow {
  const keyFields = cursorKeyFields(input.cursorField, input.primaryKeys);
  const cursor = input.cursor ? decodeKeysetCursor(input.cursor, keyFields) : null;
  return {
    limit: input.limit || input.perPage || input.defaultPerPage,
    keyFields,
    direction: cursor?.direction ?? 'next',
    cursor,
  };
}

/** Input for {@link buildCursorPage}. */
export interface CursorPageInput<T> {
  /**
   * The overfetched window: up to `limit + 1` rows in WALK order — ascending
   * by the key fields for a `next` walk, descending for a `prev` walk. The
   * extra row is the has-more sentinel; the helper trims it and returns the
   * page in ascending order either way.
   */
  rows: T[];
  /** Page size of the cursor walk (`?limit=`, falling back to per_page). */
  limit: number;
  /** Total rows matching the filters (WITHOUT the cursor window condition). */
  totalCount: number;
  /** Field the cursor encodes — the first key field. */
  cursorField: string;
  /** Whether a valid decoded cursor was applied to this query (not page one). */
  cursorApplied: boolean;
  /**
   * Primary-key fields appended to the cursor key as a tie-break (see
   * {@link cursorKeyFields}). Omitted → the cursor field alone.
   */
  primaryKeys?: readonly string[];
  /** Walk direction of this request. Defaults to `next`. */
  direction?: CursorDirection;
}

/** Output of {@link buildCursorPage}: trimmed page + cursor-mode result_info. */
export interface CursorPage<T> {
  items: T[];
  result_info: PaginatedResult<T>['result_info'];
}

/**
 * Builds the cursor-mode page from an overfetched keyset window.
 *
 * The single source of the cursor-mode `result_info` envelope so the three
 * adapters (memory/drizzle/prisma) return byte-identical shapes:
 * `{ page: 0, per_page: limit, total_count, has_next_page, has_prev_page,
 * next_cursor?, prev_cursor? }` — no `total_pages`. Adapters fetch
 * `limit + 1` rows in walk order; the surplus row proves there is more in the
 * walk direction and is trimmed here.
 *
 * - `next` walk: `has_next_page` = surplus row present, `has_prev_page` = a
 *   cursor was applied (rows exist before the boundary).
 * - `prev` walk: `has_prev_page` = surplus row present, `has_next_page` =
 *   true (the page the prev cursor came from follows); the page is reversed
 *   back to ascending order.
 *
 * `next_cursor` encodes the last returned row (direction `next`) and
 * `prev_cursor` the first returned row (direction `prev`); each is present
 * only when its flag is true and the page is non-empty.
 */
export function buildCursorPage<T>(input: CursorPageInput<T>): CursorPage<T> {
  const { rows, limit, totalCount, cursorField, cursorApplied } = input;
  const direction = input.direction ?? 'next';
  const keyFields = cursorKeyFields(cursorField, input.primaryKeys);

  const hasMore = rows.length > limit;
  const trimmed = hasMore ? rows.slice(0, limit) : rows;
  const items = direction === 'prev' ? [...trimmed].reverse() : trimmed;
  const hasNextPage = direction === 'next' ? hasMore : cursorApplied;
  const hasPrevPage = direction === 'next' ? cursorApplied : hasMore;

  const first = items[0] as unknown as Record<string, unknown> | undefined;
  const last = items[items.length - 1] as unknown as Record<string, unknown> | undefined;

  const resultInfo: PaginatedResult<T>['result_info'] = {
    page: 0,
    per_page: limit,
    total_count: totalCount,
    has_next_page: hasNextPage,
    has_prev_page: hasPrevPage,
    next_cursor:
      hasNextPage && last !== undefined ? encodeKeysetCursor(last, keyFields, 'next') : undefined,
  };
  if (hasPrevPage && first !== undefined) {
    resultInfo.prev_cursor = encodeKeysetCursor(first, keyFields, 'prev');
  }

  return { items, result_info: resultInfo };
}

/** Input for {@link buildOffsetPageInfo}. */
export interface OffsetPageInfoInput {
  /** 1-based page number (`?page=`, falling back to 1). */
  page: number;
  /** Page size (`?per_page=`, falling back to the adapter default). */
  perPage: number;
  /** Total rows matching the filters (WITHOUT the pagination window). */
  totalCount: number;
}

/**
 * Builds the offset-mode `result_info` envelope shared by the three adapters
 * (memory/drizzle/prisma) so their offset pages return byte-identical shapes:
 * `{ page, per_page, total_count, total_pages, has_next_page, has_prev_page }`
 * — no `next_cursor` (that is cursor mode; see {@link buildCursorPage}).
 * `total_pages` is computed here as `ceil(totalCount / perPage)`, so callers
 * pass raw `page`/`perPage`/`totalCount` and never precompute it;
 * `has_next_page` is `page < total_pages` and `has_prev_page` is `page > 1`.
 */
export function buildOffsetPageInfo(
  input: OffsetPageInfoInput,
): PaginatedResult<unknown>['result_info'] {
  const { page, perPage, totalCount } = input;
  const totalPages = Math.ceil(totalCount / perPage);
  return {
    page,
    per_page: perPage,
    total_count: totalCount,
    total_pages: totalPages,
    has_next_page: page < totalPages,
    has_prev_page: page > 1,
  };
}
