/**
 * Cell — Aggregate query params (`GET /items/aggregate`), issue #149.
 *
 * The aggregate query schema used to declare `limit`/`offset` as
 * `z.coerce.number()` and `withDeleted` as `z.coerce.boolean()`. The OpenAPI
 * validator therefore handed the parser numbers and booleans it did not
 * expect: `?limit=` was dropped, `?withDeleted=false` coerced to `true`, and
 * the unreserved `withDeleted` key fell through to the filters (memory
 * counted 0 rows; drizzle looked it up as a column). Pinned contract:
 *
 * - `?limit=` / `?offset=` page grouped results; `totalGroups` is the count
 *   before paging;
 * - `?orderBy=` sorts groups by an aggregate alias or a group key before
 *   paging (prisma's native `groupBy` included);
 * - `?count=<field>` counts non-null values under the `count<Field>` alias
 *   on every adapter, so `?orderBy=count<Field>` can sort by it; the response
 *   carries the requested aliases and nothing else (the row `count` only for
 *   `count=*`), as `values` when ungrouped and as `groups` + `totalGroups`
 *   when grouped;
 * - `?count=_all` counts a field of that name like any other unknown field
 *   (0), never the rows: `_all` is where prisma's `_count` reports the row
 *   count, so it must not be selected as a field;
 * - a leg whose `aggregateFieldCounts` capability is 'native' (prisma) counts
 *   fields in the database and never reads the rows; it also returns a
 *   numeric group key as a number where the 'in-memory' legs return a string,
 *   and averages a group with no values to 0 where they return null (both
 *   asserted per leg, by name);
 * - a non-integer or zero limit is `400 VALIDATION_ERROR`, one above `maxLimit` is
 *   `400 AGGREGATION_ERROR`;
 * - `?withDeleted=true` counts soft-deleted rows, `=false` (or absent) does
 *   not, and neither is ever treated as a filter;
 * - a filter on the soft-delete field narrows the live rows and never brings
 *   deleted ones back (the exclusion and the filter are ANDed);
 * - filters: with no `filterFields`, every model field filters by equality,
 *   with values checked against the field type (400 on an enum typo or a
 *   non-numeric number); any other query key is ignored, never sent to the
 *   adapter as a column.
 */
import { expect, test } from 'vitest';
import type { AdapterDescriptor, ConformanceApp, ConformanceRecord, CtxGetter } from '../contract';
import { createRecord, expectError, expectList, expectSuccess } from '../contract';
import { seedFilterRows } from '../model';

interface AggregateBody {
  values?: Record<string, number | null>;
  groups?: Array<{ key: Record<string, unknown>; values: Record<string, number | null> }>;
  totalGroups?: number;
}

/**
 * Rows added on top of FILTER_SEED (five rows, all with an age) so that row
 * counts and age counts differ and one age repeats: 8 rows, 7 ages, three of
 * them 28.
 */
const NULLABLE_AGE_ROWS = [
  ['Erin', 'user', 28],
  ['Finn', 'guest', null],
  ['Gail', 'guest', 28],
] as const;

async function seedNullableAges(app: ConformanceApp): Promise<void> {
  await seedFilterRows(app, '/items');
  for (const [name, role, age] of NULLABLE_AGE_ROWS) {
    await createRecord(app, '/items', {
      name,
      email: `${name.toLowerCase()}@conformance.test`,
      role,
      age,
    });
  }
}

export function registerAggregateQueryCells(descriptor: AdapterDescriptor, ctx: CtxGetter): void {
  const nativeFieldCounts = descriptor.capabilities.aggregateFieldCounts === 'native';

  const aggregate = async (query: string): Promise<AggregateBody> =>
    expectSuccess<AggregateBody>(await ctx().app.request(`/items/aggregate?${query}`), 200);

  test('aggregate: ?limit and ?offset page grouped results', async () => {
    const { app } = ctx();
    await seedFilterRows(app, '/items');

    // FILTER_SEED has three roles: admin, user, guest.
    const first = await expectSuccess<AggregateBody>(
      await app.request('/items/aggregate?count=*&groupBy=role&limit=1'),
      200,
    );
    expect(first.groups).toHaveLength(1);
    expect(first.totalGroups).toBe(3);

    const rest = await expectSuccess<AggregateBody>(
      await app.request('/items/aggregate?count=*&groupBy=role&limit=5&offset=1'),
      200,
    );
    expect(rest.groups).toHaveLength(2);
  });

  test('aggregate: ?orderBy sorts groups by an aggregate value or a group key before paging', async () => {
    const { app } = ctx();
    await seedFilterRows(app, '/items');

    const firstRole = async (query: string) =>
      (
        await expectSuccess<AggregateBody>(
          await app.request(`/items/aggregate?count=*&groupBy=role&limit=1${query}`),
          200,
        )
      ).groups?.[0]?.key.role;

    // Counts: admin 1, user 2, guest 2, so admin is the only unique extreme.
    expect(await firstRole('&orderBy=count&orderDirection=asc')).toBe('admin');
    // Group keys sort admin < guest < user.
    expect(await firstRole('&orderBy=role&orderDirection=desc')).toBe('user');
    expect(await firstRole('&orderBy=role&offset=1')).toBe('guest');
  });

  test('aggregate: ?count=<field> is keyed count<Field>, skips nulls, and sorts groups', async () => {
    const { app } = ctx();
    await seedFilterRows(app, '/items');
    // user ends with 3 rows and 3 ages, guest with 4 rows and 2 ages, so
    // counting rows instead of ages would put guest on top.
    for (const [name, role, age] of [
      ['Erin', 'user', 30],
      ['Finn', 'guest', null],
      ['Gail', 'guest', null],
    ] as const) {
      await createRecord(app, '/items', {
        name,
        email: `${name.toLowerCase()}@conformance.test`,
        role,
        age,
      });
    }

    const body = await expectSuccess<AggregateBody>(
      await app.request(
        '/items/aggregate?count=age&groupBy=role&orderBy=countAge&orderDirection=desc&limit=1',
      ),
      200,
    );
    expect(body.groups).toEqual([{ key: { role: 'user' }, values: { countAge: 3 } }]);
  });

  test('aggregate: ungrouped ?count=<field> counts non-null values and returns only the requested aliases', async () => {
    await seedNullableAges(ctx().app);

    // The whole result is compared, so an unrequested row `count`, or any
    // key beside `values`, fails here.
    expect(await aggregate('count=age')).toEqual({ values: { countAge: 7 } });
    expect(await aggregate('count=*&count=age')).toEqual({ values: { count: 8, countAge: 7 } });
    // Filters narrow a field count like any other aggregate.
    expect(await aggregate('count=age&role=guest')).toEqual({ values: { countAge: 3 } });
    // Another aggregate in the same request does not bring the row count back.
    expect(await aggregate('count=age&max=age')).toEqual({
      values: { countAge: 7, maxAge: 50 },
    });
  });

  test('aggregate: ?count=_all counts a field of that name (there is none), not the rows', async () => {
    await seedNullableAges(ctx().app);

    // A leg that passed `_all` to prisma's `_count` as a field would answer 8.
    expect(await aggregate('count=_all')).toEqual({ values: { count_all: 0 } });
    expect(await aggregate('count=_all&count=*')).toEqual({ values: { count_all: 0, count: 8 } });
  });

  // Ages group as 22, 28 (three rows), 35, 40, 50 and null (one row): six
  // groups, the 28 group on top by name count. The group key's type is the one
  // thing the legs disagree on; everything else in the result is identical.
  const groupedByAge = async (): Promise<void> => {
    await seedNullableAges(ctx().app);
    const ageKey = nativeFieldCounts ? 28 : '28';

    expect(
      await aggregate('count=name&groupBy=age&orderBy=countName&orderDirection=desc&limit=1'),
    ).toEqual({ groups: [{ key: { age: ageKey }, values: { countName: 3 } }], totalGroups: 6 });
    // A null group key stays null on every leg (and sorts first).
    expect(await aggregate('count=name&groupBy=age&orderBy=age&limit=1')).toEqual({
      groups: [{ key: { age: null }, values: { countName: 1 } }],
      totalGroups: 6,
    });
  };
  if (nativeFieldCounts) {
    test(
      'aggregate: ?count=<field>&groupBy=<numeric field> keeps the group key a number',
      groupedByAge,
    );
  } else {
    test(
      `aggregate: ?count=<field>&groupBy=<numeric field> returns the group key as a string on ${descriptor.name} [PINNED divergence: in-memory grouping builds keys from strings]`,
      groupedByAge,
    );
  }

  // The null-age group averages no values. Core's in-memory path reports
  // null; prisma's native mapping defaults a missing average to 0.
  const emptyGroupAverage = async (): Promise<void> => {
    await seedNullableAges(ctx().app);
    expect(await aggregate('count=name&avg=age&groupBy=age&orderBy=age&limit=1')).toEqual({
      groups: [
        { key: { age: null }, values: { countName: 1, avgAge: nativeFieldCounts ? 0 : null } },
      ],
      totalGroups: 6,
    });
  };
  if (nativeFieldCounts) {
    test(
      `aggregate: ?count=<field>&avg=<field> averages a group with no values to 0 on ${descriptor.name} [PINNED divergence: the native mapping defaults a missing average to 0, in-memory legs return null]`,
      emptyGroupAverage,
    );
  } else {
    test(
      'aggregate: ?count=<field>&avg=<field> averages a group with no values to null',
      emptyGroupAverage,
    );
  }

  if (nativeFieldCounts) {
    test('aggregate: ?count=<field> is counted by the database, never from rows read into memory', async () => {
      const inspectRowReads = ctx().inspectAggregateRowReads;
      if (!inspectRowReads) {
        throw new Error(
          `${descriptor.name} declares native field counts but exposes no inspectAggregateRowReads`,
        );
      }
      await seedNullableAges(ctx().app);

      await aggregate('count=age');
      await aggregate('count=*&count=age&avg=age');
      await aggregate('count=age&groupBy=role');
      await aggregate('count=name&avg=age&groupBy=age&orderBy=countName');
      expect(inspectRowReads()).toBe(0);

      // Control: a distinct count has no native form, so it does read the
      // rows. Without it a counter that never moved would pass the line above.
      expect(await aggregate('countDistinct=role')).toEqual({ values: { countDistinctRole: 3 } });
      expect(inspectRowReads()).toBe(1);
    });
  } else {
    test.skip(`aggregate: ?count=<field> is counted by the database [skipped: ${descriptor.name} computes every aggregate from rows read into memory]`, () => {});
  }

  test('aggregate: a malformed or zero limit is 400 VALIDATION_ERROR, one above maxLimit is 400 AGGREGATION_ERROR', async () => {
    const { app } = ctx();
    await expectError(
      await app.request('/items/aggregate?count=*&limit=abc'),
      400,
      'VALIDATION_ERROR',
    );
    // A zero limit would page as "no limit", skipping defaultLimit and maxLimit.
    await expectError(
      await app.request('/items/aggregate?count=*&groupBy=role&limit=0'),
      400,
      'VALIDATION_ERROR',
    );
    await expectError(
      await app.request('/items/aggregate?count=*&groupBy=role&limit=5000'),
      400,
      'AGGREGATION_ERROR',
    );
  });

  test('aggregate: ?withDeleted=true counts soft-deleted rows, =false does not, and neither filters', async () => {
    const { app } = ctx();
    const byEmail = await seedFilterRows(app, '/items');
    const dave = byEmail.get('dave@conformance.test') as ConformanceRecord;
    expect((await app.request(`/items/${dave.id}`, { method: 'DELETE' })).status).toBe(200);

    const count = async (query: string) =>
      (
        await expectSuccess<AggregateBody>(
          await app.request(`/items/aggregate?count=*${query}`),
          200,
        )
      ).values?.count;

    expect(await count('')).toBe(4);
    expect(await count('&withDeleted=false')).toBe(4);
    expect(await count('&withDeleted=true')).toBe(5);
  });

  test('aggregate: a filter on the soft-delete field never counts deleted rows', async () => {
    const { app } = ctx();
    const byEmail = await seedFilterRows(app, '/items');
    const dave = byEmail.get('dave@conformance.test') as ConformanceRecord;
    expect((await app.request(`/items/${dave.id}`, { method: 'DELETE' })).status).toBe(200);

    const deleted = await expectList(await app.request('/items?onlyDeleted=true'));
    const marker = deleted.result[0]?.deletedAt;
    expect(typeof marker).toBe('string');

    // `deletedAt` is a model field, so it filters by equality. Matching the
    // deleted row's own marker must still count nothing: the filter is ANDed
    // with the exclusion, never a replacement for it.
    const body = await expectSuccess<AggregateBody>(
      await app.request(`/items/aggregate?count=*&deletedAt=${encodeURIComponent(String(marker))}`),
      200,
    );
    expect(body.values?.count).toBe(0);
  });

  test('aggregate: filters are limited to model fields and checked against the field type', async () => {
    const { app } = ctx();
    await seedFilterRows(app, '/items');

    const count = async (query: string) =>
      (
        await expectSuccess<AggregateBody>(
          await app.request(`/items/aggregate?count=*${query}`),
          200,
        )
      ).values?.count;

    expect(await count('&role=guest')).toBe(2);
    expect(await count('&age=35')).toBe(1);
    // Not model fields: ignored instead of reaching the adapter as a column.
    expect(await count('&page=1&notAField=x')).toBe(5);

    await expectError(
      await app.request('/items/aggregate?count=*&role=gust'),
      400,
      'VALIDATION_ERROR',
    );
    await expectError(
      await app.request('/items/aggregate?count=*&age=abc'),
      400,
      'VALIDATION_ERROR',
    );
  });
}
