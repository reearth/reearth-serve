/**
 * One piece of work per key, shared by every request that wants it at once.
 *
 * A Worker drops the work of a request that ended, so a shared promise may
 * never settle. The timers of that request stop as well, so the request that
 * leads the work ticks while it lives, and a waiter that sees no tick for
 * `silenceMs` leads in its place. Slow storage never looks like a dead request.
 *
 * The next leader may be a request about to end as well, so a waiter that has
 * seen the lead change hands `MAX_HANDOVERS` times does the work on its own.
 */
export interface Flight<T> {
  /** Asked before any work starts, and again whenever a waiter looks up. */
  known: () => T | null;
  work: () => Promise<T>;
  keep: (value: T) => void;
}

export interface SingleFlight<K, T> {
  run(key: K, flight: Flight<T>): Promise<T>;
  /** Work already running is no longer shared with anyone who asks from now on, and is not kept. */
  forget(key: K): void;
}

interface Running<T> {
  landed: Promise<T>;
  ticks: number;
}

const CHECKS = 4;
const MAX_HANDOVERS = 2;

export function createSingleFlight<K, T>(silenceMs: number): SingleFlight<K, T> {
  const running = new Map<K, Running<T>>();
  const checkMs = silenceMs / CHECKS;

  const lead = (key: K, { work, keep }: Flight<T>): Promise<T> => {
    const run = { ticks: 0 } as Running<T>;
    running.set(key, run);
    const ticking = setInterval(() => run.ticks++, checkMs / 2);
    const land = async () => {
      try {
        const value = await work();
        if (running.get(key) === run) keep(value);
        return value;
      } finally {
        clearInterval(ticking);
        if (running.get(key) === run) running.delete(key);
      }
    };
    return (run.landed = land());
  };

  const alone = async ({ known, work, keep }: Flight<T>): Promise<T> => {
    const value = await work();
    if (known() === null) keep(value);
    return value;
  };

  return {
    forget: (key) => void running.delete(key),
    async run(key, flight) {
      let watched: { run: Running<T>; landedWithin: LandedWithin<T> } | undefined;
      let ticks = 0;
      // Counted in this request's own checks: a long stretch of CPU work delays both sides alike.
      let silentChecks = 0;
      let handovers = 0;
      for (;;) {
        const hit = flight.known();
        if (hit !== null) return hit;
        const current = running.get(key);
        if (!current || (current === watched?.run && silentChecks >= CHECKS)) return lead(key, flight);
        if (current !== watched?.run) {
          if (watched && ++handovers >= MAX_HANDOVERS) return alone(flight);
          watched = { run: current, landedWithin: watch(current.landed) };
          ticks = current.ticks;
          silentChecks = 0;
        } else if (current.ticks !== ticks) {
          ticks = current.ticks;
          silentChecks = 0;
        }
        const landed = await watched.landedWithin(checkMs);
        if (landed) return landed();
        if (current.ticks === ticks) silentChecks++;
      }
    },
  };
}

type LandedWithin<T> = (ms: number) => Promise<(() => T) | undefined>;

/** Subscribes to `promise` once, however often it is asked: a promise holds every subscription until it settles. */
function watch<T>(promise: Promise<T>): LandedWithin<T> {
  let landed: (() => T) | undefined;
  let wake = () => {};
  promise.then(
    (value) => {
      landed = () => value;
      wake();
    },
    (error) => {
      landed = () => {
        throw error;
      };
      wake();
    },
  );
  return async (ms) => {
    if (landed) return landed;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    return landed;
  };
}
