/**
 * One piece of work per key, shared by every request that wants it at once.
 *
 * A Worker drops the work of a request that ended, so a shared promise may
 * never settle. The work therefore reports that it is alive, and a waiter
 * takes over only when it has been silent for `silenceMs`. Slow work that
 * still makes progress is never started twice.
 */
export interface SingleFlight<K, T> {
  /** `known` is asked first, and again whenever a waiter looks up. */
  run(key: K, known: () => T | null, work: (alive: () => void) => Promise<T>): Promise<T>;
  /** Work already running is no longer shared with anyone who asks from now on. */
  forget(key: K): void;
}

export function createSingleFlight<K, T>(silenceMs: number): SingleFlight<K, T> {
  const flights = new Map<K, { promise: Promise<T>; heardAt: number }>();

  const start = (key: K, work: (alive: () => void) => Promise<T>): Promise<T> => {
    const flight = { heardAt: Date.now() } as { promise: Promise<T>; heardAt: number };
    flights.set(key, flight);
    flight.promise = work(() => {
      flight.heardAt = Date.now();
    });
    const land = () => {
      if (flights.get(key) === flight) flights.delete(key);
    };
    flight.promise.then(land, land);
    return flight.promise;
  };

  return {
    forget: (key) => void flights.delete(key),
    async run(key, known, work) {
      for (;;) {
        const hit = known();
        if (hit !== null) return hit;
        const flight = flights.get(key);
        if (!flight || Date.now() - flight.heardAt >= silenceMs) return start(key, work);
        const landed = await settledWithin(flight.promise, silenceMs / 4);
        if (landed) return landed.value;
      }
    },
  };
}

async function settledWithin<T>(promise: Promise<T>, ms: number): Promise<{ value: T } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([promise.then((value) => ({ value })), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
