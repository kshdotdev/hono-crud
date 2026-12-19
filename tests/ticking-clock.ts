/**
 * A clock that advances one millisecond on every read.
 *
 * Two reads of a real clock usually land in the same millisecond, so code that
 * reads it twice where it should read it once passes almost every time and
 * fails only when the two reads straddle a millisecond boundary. Under this
 * clock two reads never agree, which turns that into a deterministic failure.
 *
 * Both ways of reading the clock tick: `Date.now()` and `new Date()` with no
 * arguments. `new Date(value)`, `Date.parse` and the rest are untouched, and
 * the objects built are real `Date`s (`instanceof Date` holds while the clock
 * is installed and after it is restored).
 */
export interface TickingClock {
  /** Every instant handed out so far, oldest first. */
  readonly reads: readonly number[];
  /** Puts the real clock back. */
  restore(): void;
}

export function installTickingClock(): TickingClock {
  const RealDate = Date;
  const reads: number[] = [];
  // Start at the real time so anything else that reads the clock meanwhile
  // (drivers, pools) sees a plausible present.
  let next = RealDate.now();
  const read = (): number => {
    const instant = next++;
    reads.push(instant);
    return instant;
  };

  globalThis.Date = new Proxy(RealDate, {
    construct(target, args: unknown[], newTarget) {
      return Reflect.construct(target, args.length === 0 ? [read()] : args, newTarget);
    },
    get(target, property, receiver) {
      return property === 'now' ? read : Reflect.get(target, property, receiver);
    },
  });

  return {
    reads,
    restore() {
      globalThis.Date = RealDate;
    },
  };
}

/** Runs `run` under a {@link installTickingClock ticking clock}, then restores the real one. */
export async function withTickingClock<T>(run: (clock: TickingClock) => Promise<T>): Promise<T> {
  const clock = installTickingClock();
  try {
    return await run(clock);
  } finally {
    clock.restore();
  }
}
