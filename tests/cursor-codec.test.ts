import {
  buildCursorPage,
  cursorKeyFields,
  decodeCursor,
  decodeKeysetCursor,
  encodeCursor,
  encodeKeysetCursor,
  isPastCursor,
} from 'hono-crud/internal';
import { describe, expect, it } from 'vitest';

describe('keyset cursor tokens', () => {
  it('orders the cursor field first, then the remaining primary keys', () => {
    expect(cursorKeyFields('id', ['id'])).toEqual(['id']);
    expect(cursorKeyFields('createdAt', ['id'])).toEqual(['createdAt', 'id']);
    expect(cursorKeyFields('b', ['a', 'b'])).toEqual(['b', 'a']);
  });

  it('emits the original base64 format for a next cursor over a single key field', () => {
    expect(encodeKeysetCursor({ id: 'abc' }, ['id'], 'next')).toBe(encodeCursor('abc'));
    expect(encodeKeysetCursor({ id: 42 }, ['id'], 'next')).toBe(encodeCursor(42));
    expect(decodeCursor(encodeKeysetCursor({ id: 'abc' }, ['id'], 'next'))).toBe('abc');
  });

  it('decodes a legacy token as a next cursor over the cursor field alone', () => {
    expect(decodeKeysetCursor(encodeCursor('abc'), ['createdAt', 'id'])).toEqual({
      direction: 'next',
      values: ['abc'],
      legacy: true,
    });
  });

  it('round-trips prev cursors, tie-break keys, unicode and Date values', () => {
    const at = new Date('2026-12-05T10:00:00.000Z');
    const token = encodeKeysetCursor(
      { title: 'Ação 🎮', at, id: 7 },
      ['title', 'at', 'id'],
      'prev',
    );
    expect(token.startsWith('c2.')).toBe(true);
    expect(token).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(decodeKeysetCursor(token, ['title', 'at', 'id'])).toEqual({
      direction: 'prev',
      values: ['Ação 🎮', at, 7],
      legacy: false,
    });
    // Structured tokens are never valid legacy tokens.
    expect(decodeCursor(token)).toBeNull();
  });

  it('rejects malformed tokens and tokens minted for a wider key', () => {
    const wide = encodeKeysetCursor({ a: 1, b: 2 }, ['a', 'b'], 'next');
    expect(decodeKeysetCursor(wide, ['a'])).toBeNull();
    expect(decodeKeysetCursor('c2.not-json', ['a'])).toBeNull();
    expect(decodeKeysetCursor('c2.', ['a'])).toBeNull();
    expect(decodeKeysetCursor('%%%', ['a'])).toBeNull();
    const nested = `c2.${btoa(JSON.stringify({ d: 'n', k: [{ x: 1 }] }))}`;
    expect(decodeKeysetCursor(nested, ['a'])).toBeNull();
  });

  it('compares lexicographically over the decoded prefix in walk direction', () => {
    const keys = ['role', 'id'];
    const next = { direction: 'next' as const, values: ['user', 'b'], legacy: false };
    expect(isPastCursor({ role: 'user', id: 'c' }, keys, next)).toBe(true);
    expect(isPastCursor({ role: 'user', id: 'b' }, keys, next)).toBe(false);
    expect(isPastCursor({ role: 'admin', id: 'z' }, keys, next)).toBe(false);
    const prev = { ...next, direction: 'prev' as const };
    expect(isPastCursor({ role: 'user', id: 'a' }, keys, prev)).toBe(true);
    expect(isPastCursor({ role: 'zeta', id: 'a' }, keys, prev)).toBe(false);
    // Legacy prefix: only the cursor field is compared (numeric coercion).
    const legacy = { direction: 'next' as const, values: ['10'], legacy: true };
    expect(isPastCursor({ n: 9, id: 'x' }, ['n', 'id'], legacy)).toBe(false);
    expect(isPastCursor({ n: 11, id: 'x' }, ['n', 'id'], legacy)).toBe(true);
  });
});

describe('buildCursorPage', () => {
  const rows = (ids: number[]) => ids.map((id) => ({ id }));

  it('keeps the next-walk envelope (no prev_cursor on the first page)', () => {
    const page = buildCursorPage({
      rows: rows([1, 2, 3]),
      limit: 2,
      totalCount: 5,
      cursorField: 'id',
      cursorApplied: false,
    });
    expect(page.items).toEqual(rows([1, 2]));
    expect(page.result_info).toEqual({
      page: 0,
      per_page: 2,
      total_count: 5,
      has_next_page: true,
      has_prev_page: false,
      next_cursor: encodeCursor(2),
    });
    expect('prev_cursor' in page.result_info).toBe(false);
  });

  it('reverses a prev walk to ascending order and sets both cursors', () => {
    const page = buildCursorPage({
      rows: rows([4, 3, 2]),
      limit: 2,
      totalCount: 5,
      cursorField: 'id',
      cursorApplied: true,
      direction: 'prev',
    });
    expect(page.items).toEqual(rows([3, 4]));
    expect(page.result_info.has_next_page).toBe(true);
    expect(page.result_info.has_prev_page).toBe(true);
    expect(page.result_info.next_cursor).toBe(encodeCursor(4));
    expect(decodeKeysetCursor(page.result_info.prev_cursor as string, ['id'])).toEqual({
      direction: 'prev',
      values: [3],
      legacy: false,
    });
  });

  it('omits prev_cursor when a prev walk reaches the start', () => {
    const page = buildCursorPage({
      rows: rows([2, 1]),
      limit: 2,
      totalCount: 5,
      cursorField: 'id',
      cursorApplied: true,
      direction: 'prev',
    });
    expect(page.items).toEqual(rows([1, 2]));
    expect(page.result_info.has_prev_page).toBe(false);
    expect('prev_cursor' in page.result_info).toBe(false);
  });
});
