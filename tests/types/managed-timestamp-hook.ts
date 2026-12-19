/**
 * Compile-time assertions for the managed timestamp hook.
 *
 * Checked by `pnpm run typecheck:types` (tsc only — never executed).
 * `managedTimestampValue` took the field alone before it also received the
 * instant of the write. An override, or a `timestampValue` function, written
 * either way must compile against core's classes and an adapter's.
 */
import { DrizzleCreateEndpoint } from '@hono-crud/drizzle';
import { MemoryCreateEndpoint } from '@hono-crud/memory';
import { applyManagedInsertFields, applyManagedUpdateFields } from 'hono-crud';

// ============================================================================
// Overrides on the endpoint classes
// ============================================================================

/** The field alone, as written before `now` existed; `super` takes one argument too. */
export abstract class FieldOnlyOverride extends MemoryCreateEndpoint {
  protected override managedTimestampValue(field: string): unknown {
    return field === 'createdAt' ? 0 : super.managedTimestampValue(field);
  }
}

/** The instant of the write, converted instead of reading the clock. */
export abstract class InstantOverride extends MemoryCreateEndpoint {
  protected override managedTimestampValue(_field: string, now: number = Date.now()): unknown {
    return new Date(now).toISOString();
  }
}

/** On an adapter that overrides the hook itself. */
export abstract class DrizzleFieldOnlyOverride extends DrizzleCreateEndpoint {
  protected override managedTimestampValue(field: string): unknown {
    return super.managedTimestampValue(field);
  }
}

export abstract class DrizzleInstantOverride extends DrizzleCreateEndpoint {
  protected override managedTimestampValue(field: string, now?: number): unknown {
    return super.managedTimestampValue(field, now);
  }
}

// ============================================================================
// The resolvers' `timestampValue` argument
// ============================================================================

const model = { primaryKeys: ['id'], timestamps: true as const };

applyManagedInsertFields({ id: 'a' }, model, 'memory', undefined, (field: string) => field);
applyManagedInsertFields(
  { id: 'a' },
  model,
  'memory',
  undefined,
  (_field: string, now: number) => new Date(now),
  // The instant of a write that spans several rows, read by the caller.
  Date.now(),
);
applyManagedUpdateFields({}, model, (field: string) => field);
applyManagedUpdateFields({}, model, (_field: string, now: number) => now);

// @ts-expect-error the instant is epoch milliseconds, not a Date
applyManagedInsertFields({ id: 'a' }, model, 'memory', undefined, undefined, new Date());
