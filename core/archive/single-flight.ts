/**
 * One piece of work per key, shared by every request that wants it at once.
 *
 * A Worker drops the work of a request that ended, so a shared promise may
 * never settle. The work therefore reports that it is alive, and a waiter
 * takes over when it has been silent for too long. Work that still makes
 * progress is never started twice. Work that was taken over stops at its next
 * report, and what it produced is not kept.
 */
export interface Flight<T> {
  /** Asked before any work starts, and again whenever a waiter looks up. */
  known: () => T | null;
  work: (alive: () => void) => Promise<T>;
  keep: (value: T) => void;
}

export interface SingleFlight<K, T> {
  run(key: K, flight: Flight<T>): Promise<T>;
  /** Work already running is no longer shared with anyone who asks from now on, and is not kept. */
  forget(key: K): void;
}

interface Running<T> {
  landed: Promise<T>;
  heardAt: number;
  patienceMs: number;
  takenOver: boolean;
}

/** Requests that end mid-work look like stalled storage, so the wait they cause must stay short. */
const MAX_PATIENCE = 4;

export function createSingleFlight<K, T>(silenceMs: number): SingleFlight<K, T> {
  const running = new Map<K, Running<T>>();

  const start = (key: K, { work, keep }: Flight<T>, silent: Running<T> | undefined): Running<T> => {
    if (silent) silent.takenOver = true;
    const run: Running<T> = {
      landed: Promise.resolve() as Promise<never>,
      heardAt: Date.now(),
      patienceMs: silent ? Math.min(silent.patienceMs * 2, silenceMs * MAX_PATIENCE) : silenceMs,
      takenOver: false,
    };
    const alive = () => {
      if (run.takenOver) throw new Error("another request took this work over");
      run.heardAt = Date.now();
    };
    const land = async () => {
      try {
        const value = await work(alive);
        if (running.get(key) === run) keep(value);
        return value;
      } finally {
        if (running.get(key) === run) running.delete(key);
      }
    };
    running.set(key, run);
    run.landed = land();
    run.landed.catch(() => {});
    return run;
  };

  return {
    forget: (key) => void running.delete(key),
    async run(key, flight) {
      let own: Running<T> | undefined;
      for (;;) {
        const hit = flight.known();
        if (hit !== null) return hit;
        const current = running.get(key);
        const silent = current && Date.now() - current.heardAt >= current.patienceMs;
        const run = own && !own.takenOver ? own : current && !silent ? current : (own = start(key, flight, current));
        try {
          const landed = await settledWithin(run.landed, silenceMs / 4);
          if (landed) return landed.value;
        } catch (e) {
          if (!run.takenOver) throw e;
        }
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
