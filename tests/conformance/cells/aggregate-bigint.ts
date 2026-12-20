/**
 * Cell — Aggregates over BigInt columns (`GET /big-items/aggregate`).
 *
 * A BigInt column's values are JS bigints, and `JSON.stringify` throws on one.
 * The prisma adapter copied what its native `aggregate` / `groupBy` returned
 * into the response, a bigint for a BigInt group key and for `_sum` / `_min` /
 * `_max` over a BigInt column, so `?count=*&groupBy=<BigInt column>` and
 * `?sum=<BigInt column>` answered 500. Pinned contract:
 *
 * - a BigInt group key is its decimal string on every adapter, exact beyond
 *   `Number.MAX_SAFE_INTEGER`, whether or not the request names a field
 *   count;
 * - `?count=<BigInt column>` counts its non-null values on every adapter;
 * - a leg whose `aggregateBigIntValues` capability is 'number' (prisma)
 *   returns `sum` / `min` / `max` over a BigInt column as numbers computed by
 *   the database, and reads no row for any request above; a value beyond
 *   `Number.MAX_SAFE_INTEGER` is the nearest double, not a string and not an
 *   error;
 * - a leg whose capability is 'skipped' (memory, drizzle) computes from rows,
 *   where only JS numbers are summed or compared: `sum` is 0 and `min` /
 *   `max` are null (asserted per leg, by name).
 *
 * The model has a route of its own with the aggregate verb alone, and its
 * rows are written straight to the store (`AdapterContext.seedBigIntRows`):
 * a row holding a bigint cannot go through the create verb, whose JSON
 * request and response carry none. For the same reason the columns are not
 * on the shared `/items` model, whose rows every other cell reads back.
 */
import { expect, test } from 'vitest';
import type { AdapterDescriptor, ConformanceBigIntRow, CtxGetter } from '../contract';
import { expectSuccess } from '../contract';

interface AggregateBody {
  values?: Record<string, number | null>;
  groups?: Array<{ key: Record<string, unknown>; values: Record<string, number | null> }>;
  totalGroups?: number;
}

/** 2^53 + 1: the smallest positive integer a JS number cannot hold. */
const BEYOND_SAFE_INTEGER = BigInt('9007199254740993');

/**
 * Owner 7 has two rows, both with an amount. The other owner's id is beyond
 * `Number.MAX_SAFE_INTEGER`; it has one row and no amount.
 */
const ROWS: readonly ConformanceBigIntRow[] = [
  { id: 'big-1', ownerId: BigInt(7), amount: BigInt(100) },
  { id: 'big-2', ownerId: BigInt(7), amount: BigInt(250) },
  { id: 'big-3', ownerId: BEYOND_SAFE_INTEGER, amount: null },
];

export function registerAggregateBigIntCells(descriptor: AdapterDescriptor, ctx: CtxGetter): void {
  const numbers = descriptor.capabilities.aggregateBigIntValues === 'number';

  const aggregate = async (query: string): Promise<AggregateBody> =>
    expectSuccess<AggregateBody>(await ctx().app.request(`/big-items/aggregate?${query}`), 200);

  test('aggregate: ?count=*&groupBy=<BigInt column> returns the group key as a string, exact beyond MAX_SAFE_INTEGER', async () => {
    await ctx().seedBigIntRows(ROWS);

    // Only the groups are compared: beside them the legs differ in whether a
    // request without a field count carries an overall row count.
    const body = await aggregate('count=*&groupBy=ownerId&orderBy=ownerId');
    expect(body.groups).toEqual([
      { key: { ownerId: '7' }, values: { count: 2 } },
      { key: { ownerId: '9007199254740993' }, values: { count: 1 } },
    ]);
    expect(body.totalGroups).toBe(2);
  });

  test('aggregate: ?count=<BigInt column> counts non-null values, grouped by a BigInt column or not', async () => {
    await ctx().seedBigIntRows(ROWS);

    // A field-count request has one envelope on every leg, so the whole
    // result is compared.
    expect(await aggregate('count=amount')).toEqual({ values: { countAmount: 2 } });
    expect(await aggregate('count=amount&groupBy=ownerId&orderBy=ownerId')).toEqual({
      groups: [
        { key: { ownerId: '7' }, values: { countAmount: 2 } },
        { key: { ownerId: '9007199254740993' }, values: { countAmount: 0 } },
      ],
      totalGroups: 2,
    });
  });

  if (numbers) {
    test('aggregate: sum / min / max over a BigInt column are numbers computed by the database', async () => {
      const inspectRowReads = ctx().inspectAggregateRowReads;
      if (!inspectRowReads) {
        throw new Error(
          `${descriptor.name} declares BigInt aggregates computed by the database but exposes no inspectAggregateRowReads`,
        );
      }
      await ctx().seedBigIntRows(ROWS);

      expect(await aggregate('sum=amount&min=amount&max=amount')).toEqual({
        values: { count: 3, sumAmount: 350, minAmount: 100, maxAmount: 250 },
        groups: [],
      });
      // With a field count the envelope is `values` alone.
      expect(await aggregate('count=amount&sum=amount&max=amount')).toEqual({
        values: { countAmount: 2, sumAmount: 350, maxAmount: 250 },
      });
      // Groups sort by the sum; a group with no amounts sums to 0.
      const bySum = await aggregate(
        'sum=amount&groupBy=ownerId&orderBy=sumAmount&orderDirection=desc',
      );
      expect(bySum.groups).toEqual([
        { key: { ownerId: '7' }, values: { count: 2, sumAmount: 350 } },
        { key: { ownerId: '9007199254740993' }, values: { count: 1, sumAmount: 0 } },
      ]);

      // None of it was computed from rows, and neither are the group-key
      // requests of the cells above.
      await aggregate('count=*&groupBy=ownerId');
      await aggregate('count=amount&groupBy=ownerId');
      expect(inspectRowReads()).toBe(0);

      // Control: a distinct count has no native form, so it does read the
      // rows. Without it a counter that never moved would pass the line above.
      expect(await aggregate('countDistinct=ownerId')).toEqual({
        values: { countDistinctOwnerId: 2 },
      });
      expect(inspectRowReads()).toBe(1);
    });

    test('aggregate: a BigInt sum / min / max beyond MAX_SAFE_INTEGER is the nearest number', async () => {
      // One row, so each aggregate is its amount: 2^53 + 1, which rounds to 2^53.
      await ctx().seedBigIntRows([
        { id: 'big-1', ownerId: BigInt(1), amount: BEYOND_SAFE_INTEGER },
      ]);

      expect(await aggregate('sum=amount&min=amount&max=amount')).toEqual({
        values: { count: 1, sumAmount: 2 ** 53, minAmount: 2 ** 53, maxAmount: 2 ** 53 },
        groups: [],
      });
    });
  } else {
    test(`aggregate: sum over a BigInt column is 0 and min / max are null on ${descriptor.name} [PINNED divergence: in-memory aggregation reads JS numbers only, so bigints are skipped]`, async () => {
      await ctx().seedBigIntRows(ROWS);

      expect(await aggregate('sum=amount&min=amount&max=amount')).toEqual({
        values: { sumAmount: 0, minAmount: null, maxAmount: null },
      });
    });

    test.skip(`aggregate: a BigInt sum / min / max beyond MAX_SAFE_INTEGER is the nearest number [skipped: ${descriptor.name} skips bigints when it sums or compares, so it has no value to round]`, () => {});
  }
}
