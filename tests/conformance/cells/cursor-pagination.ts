/**
 * Cell 11 — Keyset cursor pagination: bidirectional walk + exact cursor-mode
 * result_info shape + forced cursor-field ordering + primary-key tie-break.
 *
 * Cursor pagination used to be implemented only by the memory adapter while
 * core advertised it for every adapter (audit findings 45/75) — Drizzle and
 * Prisma silently fell back to offset pagination. This cell pins the real
 * keyset behavior on all three adapters:
 *
 * - the forward walk visits every record exactly once, ordered by the cursor
 *   field (`id`) ascending;
 * - the cursor-mode envelope is exactly `{ page: 0, per_page, total_count,
 *   has_next_page, has_prev_page, next_cursor?, prev_cursor? }` — no
 *   `total_pages`; `next_cursor` only while rows follow the page,
 *   `prev_cursor` only while rows precede it;
 * - following `prev_cursor` walks back through the same pages (ascending
 *   within each page) and the first page reached that way carries no
 *   `prev_cursor`;
 * - a NON-UNIQUE cursor field (`age`) walks every row exactly once in both
 *   directions, ties broken by the primary key (the #144 tie-break);
 * - user `sort`/`order` are IGNORED during a cursor walk (ORDER BY is forced
 *   to the cursor field — keyset pagination is only correct on that order);
 * - plain page/per_page requests on a cursor-enabled endpoint still use
 *   offset pagination with the canonical 6-field result_info;
 * - `limit` is an integer from 1 up to `maxPerPage`; outside that it answers
 *   400 VALIDATION_ERROR, never clamped.
 *
 * The companion loud-failure contract (ConfigurationException when
 * `cursorPaginationEnabled` is set on an adapter without support) is pinned
 * as a unit test in tests/new-features.test.ts, where an endpoint subclass
 * can override `supportsCursorPagination = false`.
 */
import { expect, test } from 'vitest';
import type {
  AdapterDescriptor,
  ConformanceApp,
  ConformanceRecord,
  CtxGetter,
  CursorListEnvelope,
} from '../contract';
import { createRecord, expectError, expectList, readJson } from '../contract';

const BASE = '/cursor-items';
const BY_AGE = '/cursor-items-by-age';

/** Seeds 7 rows and returns them (ages cycle 20/21/22 → cursor-field ties). */
async function seedCursorRows(app: ConformanceApp): Promise<ConformanceRecord[]> {
  const rows: ConformanceRecord[] = [];
  for (let i = 0; i < 7; i++) {
    rows.push(
      await createRecord(app, BASE, {
        name: `Cursor Row ${i}`,
        email: `cursor-${i}@conformance.test`,
        role: 'user',
        age: 20 + (i % 3),
      }),
    );
  }
  return rows;
}

const idsAscending = (rows: ConformanceRecord[]): string[] => rows.map((row) => row.id).sort();

async function fetchCursorPage(
  app: ConformanceApp,
  path: string,
  query: string,
): Promise<CursorListEnvelope<ConformanceRecord>> {
  const response = await app.request(`${path}?${query}`);
  expect(response.status).toBe(200);
  const body = await readJson<CursorListEnvelope<ConformanceRecord>>(response);
  expect(body.success).toBe(true);
  expect(Array.isArray(body.result)).toBe(true);
  return body;
}

/** Cursors may contain base64 `+`/`/`/`=` — always URL-encode them. */
function cursorQuery(cursor: string | undefined, extra = ''): string {
  expect(cursor).toBeDefined();
  return `cursor=${encodeURIComponent(cursor as string)}&limit=3${extra}`;
}

const pageIds = (page: CursorListEnvelope<ConformanceRecord>): string[] =>
  page.result.map((record) => record.id);

export function registerCursorPaginationCells(
  _descriptor: AdapterDescriptor,
  ctx: CtxGetter,
): void {
  test('cursor pagination: forward walk visits every record in cursor-field order with exact result_info', async () => {
    const { app } = ctx();
    const idsSorted = idsAscending(await seedCursorRows(app));

    const infoFor = (hasNext: boolean, hasPrev: boolean) => ({
      page: 0,
      per_page: 3,
      total_count: 7,
      has_next_page: hasNext,
      has_prev_page: hasPrev,
    });

    const page1 = await fetchCursorPage(app, BASE, 'limit=3');
    expect(pageIds(page1)).toEqual(idsSorted.slice(0, 3));
    expect(page1.result_info).toEqual({ ...infoFor(true, false), next_cursor: expect.any(String) });
    expect('prev_cursor' in page1.result_info).toBe(false);
    expect('total_pages' in page1.result_info).toBe(false);

    const page2 = await fetchCursorPage(app, BASE, cursorQuery(page1.result_info.next_cursor));
    expect(pageIds(page2)).toEqual(idsSorted.slice(3, 6));
    expect(page2.result_info).toEqual({
      ...infoFor(true, true),
      next_cursor: expect.any(String),
      prev_cursor: expect.any(String),
    });

    const page3 = await fetchCursorPage(app, BASE, cursorQuery(page2.result_info.next_cursor));
    expect(pageIds(page3)).toEqual(idsSorted.slice(6));
    expect(page3.result_info).toEqual({ ...infoFor(false, true), prev_cursor: expect.any(String) });
    expect('next_cursor' in page3.result_info).toBe(false);

    // The walk covers every record exactly once, in cursor-field order.
    expect([...pageIds(page1), ...pageIds(page2), ...pageIds(page3)]).toEqual(idsSorted);
  });

  test('cursor pagination: prev_cursor walks back through the same pages', async () => {
    const { app } = ctx();
    const idsSorted = idsAscending(await seedCursorRows(app));

    const page1 = await fetchCursorPage(app, BASE, 'limit=3');
    const page2 = await fetchCursorPage(app, BASE, cursorQuery(page1.result_info.next_cursor));
    const page3 = await fetchCursorPage(app, BASE, cursorQuery(page2.result_info.next_cursor));

    // Back from the last page: the middle page, ascending, both cursors set.
    const back2 = await fetchCursorPage(app, BASE, cursorQuery(page3.result_info.prev_cursor));
    expect(pageIds(back2)).toEqual(idsSorted.slice(3, 6));
    expect(back2.result_info).toEqual({
      page: 0,
      per_page: 3,
      total_count: 7,
      has_next_page: true,
      has_prev_page: true,
      next_cursor: expect.any(String),
      prev_cursor: expect.any(String),
    });

    // Back again: the first page, with nothing before it.
    const back1 = await fetchCursorPage(app, BASE, cursorQuery(back2.result_info.prev_cursor));
    expect(pageIds(back1)).toEqual(idsSorted.slice(0, 3));
    expect(back1.result_info).toEqual({
      page: 0,
      per_page: 3,
      total_count: 7,
      has_next_page: true,
      has_prev_page: false,
      next_cursor: expect.any(String),
    });
    expect('prev_cursor' in back1.result_info).toBe(false);

    // And forward again from a page reached backwards.
    const forward2 = await fetchCursorPage(app, BASE, cursorQuery(back1.result_info.next_cursor));
    expect(pageIds(forward2)).toEqual(idsSorted.slice(3, 6));
  });

  test('cursor pagination: a non-unique cursor field walks every row once both ways (primary-key tie-break)', async () => {
    const { app } = ctx();
    const rows = await seedCursorRows(app);
    // Expected total order: age ascending, then id ascending.
    const byAgeThenId = (a: ConformanceRecord, b: ConformanceRecord): number => {
      const ageDiff = (a.age as number) - (b.age as number);
      if (ageDiff !== 0) return ageDiff;
      return a.id < b.id ? -1 : 1;
    };
    const expected = [...rows].sort(byAgeThenId).map((row) => row.id);

    const forward: string[][] = [];
    let page = await fetchCursorPage(app, BY_AGE, 'limit=3');
    forward.push(pageIds(page));
    while (page.result_info.next_cursor) {
      page = await fetchCursorPage(app, BY_AGE, cursorQuery(page.result_info.next_cursor));
      forward.push(pageIds(page));
    }
    expect(forward.flat()).toEqual(expected);
    expect(forward).toHaveLength(3);

    const backward: string[][] = [];
    while (page.result_info.prev_cursor) {
      page = await fetchCursorPage(app, BY_AGE, cursorQuery(page.result_info.prev_cursor));
      backward.unshift(pageIds(page));
    }
    expect(backward).toEqual(forward.slice(0, -1));
  });

  test('cursor pagination: user sort/order are ignored during a cursor walk (ORDER BY forced to cursor field)', async () => {
    const { app } = ctx();
    const idsSorted = idsAscending(await seedCursorRows(app));

    // `sort=email&order=desc` would reverse the seed order; with a cursor
    // walk in play the results MUST come back ordered by the cursor field
    // (`id`) ascending — on the first page and on cursor-following pages,
    // in both directions.
    const page1 = await fetchCursorPage(app, BASE, 'limit=3&sort=email&order=desc');
    expect(pageIds(page1)).toEqual(idsSorted.slice(0, 3));

    const extra = '&sort=email&order=desc';
    const page2 = await fetchCursorPage(
      app,
      BASE,
      cursorQuery(page1.result_info.next_cursor, extra),
    );
    expect(pageIds(page2)).toEqual(idsSorted.slice(3, 6));

    const back1 = await fetchCursorPage(
      app,
      BASE,
      cursorQuery(page2.result_info.prev_cursor, extra),
    );
    expect(pageIds(back1)).toEqual(idsSorted.slice(0, 3));
  });

  test('cursor pagination: plain page/per_page requests on a cursor-enabled endpoint stay offset-paginated', async () => {
    const { app } = ctx();
    await seedCursorRows(app);

    const offset = await expectList(await app.request(`${BASE}?page=2&per_page=3`));
    expect(offset.result).toHaveLength(3);
    expect(offset.result_info).toEqual({
      page: 2,
      per_page: 3,
      total_count: 7,
      total_pages: 3,
      has_next_page: true,
      has_prev_page: true,
    });
    expect('next_cursor' in offset.result_info).toBe(false);
    expect('prev_cursor' in offset.result_info).toBe(false);
  });

  test('cursor pagination: limit outside the documented bounds is refused, never clamped', async () => {
    const { app } = ctx();

    for (const query of ['limit=101', 'limit=0', 'limit=abc', 'limit=2.5', 'limit=']) {
      await expectError(await app.request(`${BASE}?${query}`), 400, 'VALIDATION_ERROR');
    }
  });
}
