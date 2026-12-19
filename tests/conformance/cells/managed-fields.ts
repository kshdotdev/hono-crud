/**
 * Cell 5 — Managed fields: id generation + createdAt/updatedAt semantics.
 *
 * Contract (representation is capability-declared, semantics identical):
 * - `id` is generated per the model's strategy (uuid default here) and
 *   returned on create.
 * - `createdAt` and `updatedAt` are both set on create.
 * - A created row's `createdAt` and `updatedAt` are the same instant (compared
 *   as instants: a leg returns epoch ms or an ISO string).
 * - `batchCreate`: each row's two timestamps agree; whether the rows of one
 *   batch share that instant is capability-declared (`batchCreateInstant`).
 * - Update bumps `updatedAt` strictly and never touches `createdAt`.
 *
 * The same-instant cells run under a clock that advances on every read, so a
 * second read anywhere on the write path makes them fail every time instead of
 * only when two reads straddle a millisecond.
 */
import { expect, test } from 'vitest';
import { withTickingClock } from '../../ticking-clock';
import {
  type AdapterDescriptor,
  type BatchCreateResult,
  type ConformanceRecord,
  type CtxGetter,
  UUID_V4,
  createRecord,
  expectSuccess,
  jsonInit,
  readJson,
  sleep,
  timestampToMillis,
} from '../contract';

export function registerManagedFieldCells(descriptor: AdapterDescriptor, ctx: CtxGetter): void {
  const kind = descriptor.capabilities.timestampKind;
  const batchInstant = descriptor.capabilities.batchCreateInstant;

  test(`managed fields: create sets uuid id + createdAt/updatedAt (${kind})`, async () => {
    const { app } = ctx();
    const created = await createRecord(app, '/items', {
      name: 'Managed',
      email: 'managed@conformance.test',
      role: 'user',
      age: 33,
    });

    expect(created.id).toMatch(UUID_V4);

    const createdAt = timestampToMillis(created.createdAt, kind);
    const updatedAt = timestampToMillis(created.updatedAt, kind);
    // Sanity: a real recent timestamp, not a zero value or garbage.
    expect(createdAt).toBeGreaterThan(Date.parse('2020-01-01T00:00:00Z'));
    expect(updatedAt).toBeGreaterThan(Date.parse('2020-01-01T00:00:00Z'));
  });

  test('managed fields: a created row carries one instant in createdAt and updatedAt', async () => {
    const { app } = ctx();
    const created = await withTickingClock(() =>
      createRecord(app, '/items', {
        name: 'One Instant',
        email: 'one-instant@conformance.test',
        role: 'user',
        age: 35,
      }),
    );

    expect(timestampToMillis(created.updatedAt, kind)).toBe(
      timestampToMillis(created.createdAt, kind),
    );
  });

  test(`managed fields: batchCreate stamps one instant per ${batchInstant}`, async () => {
    const { app } = ctx();
    const body = await withTickingClock(async () => {
      const response = await app.request(
        '/items/batch',
        jsonInit('POST', {
          items: [
            { name: 'Batch One', email: 'batch-one@conformance.test', role: 'user', age: 36 },
            { name: 'Batch Two', email: 'batch-two@conformance.test', role: 'user', age: 37 },
            { name: 'Batch Three', email: 'batch-three@conformance.test', role: 'user', age: 38 },
          ],
        }),
      );
      expect(response.status).toBe(201);
      return readJson<{ success: true; result: BatchCreateResult<ConformanceRecord> }>(response);
    });
    expect(body.result.created).toHaveLength(3);

    // On every leg: a row's own two timestamps are the same instant.
    const instants = body.result.created.map((row) => {
      const createdAt = timestampToMillis(row.createdAt, kind);
      expect(timestampToMillis(row.updatedAt, kind)).toBe(createdAt);
      return createdAt;
    });

    if (batchInstant === 'batch') {
      // Library-stamped: one clock read for the whole request.
      expect(new Set(instants).size).toBe(1);
    } else {
      // Stamped by Prisma Client, one `create` statement per row: under a clock
      // that never repeats, every row has an instant of its own.
      expect(new Set(instants).size).toBe(instants.length);
    }
  });

  test('managed fields: update bumps updatedAt strictly and leaves createdAt untouched', async () => {
    const { app } = ctx();
    const created = await createRecord(app, '/items', {
      name: 'Before Bump',
      email: 'bump@conformance.test',
      role: 'user',
      age: 34,
    });

    // Ensure the clock can advance past epoch-ms resolution.
    await sleep(15);

    const updated = await expectSuccess<ConformanceRecord>(
      await app.request(`/items/${created.id}`, jsonInit('PATCH', { name: 'After Bump' })),
      200,
    );

    expect(updated.id).toBe(created.id);
    expect(updated.name).toBe('After Bump');
    expect(updated.createdAt).toEqual(created.createdAt);
    expect(timestampToMillis(updated.updatedAt, kind)).toBeGreaterThan(
      timestampToMillis(created.updatedAt, kind),
    );
  });
}
