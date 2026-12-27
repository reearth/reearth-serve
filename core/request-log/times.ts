import { AsyncLocalStorage } from "node:async_hooks";

export const WAITS = ["db", "store", "kv", "queue"] as const;
export type WaitKind = (typeof WAITS)[number];

/** `ms` is the time in which at least one of the calls was open, so calls that overlap do not add up. */
export interface Wait {
  calls: number;
  ms: number;
}

class Tally {
  #calls = 0;
  #ms = 0;
  #open = 0;
  #since = 0;

  begin(now: number): void {
    this.#calls++;
    if (this.#open++ === 0) this.#since = now;
  }

  end(now: number): void {
    if (--this.#open === 0) this.#ms += now - this.#since;
  }

  at(now: number): Wait {
    return { calls: this.#calls, ms: this.#ms + (this.#open > 0 ? now - this.#since : 0) };
  }
}

export const SURFACES = ["api", "site", "objects", "gcs", "s3"] as const;
export type Surface = (typeof SURFACES)[number];

/** `pattern` is the one the route was registered with, never the path that was asked for. */
export interface Route {
  surface: Surface;
  pattern: string;
}

/** What one request waited for, and which route answered it. */
export class RequestTimes {
  readonly #started = Date.now();
  readonly #waits: Record<WaitKind, Tally> = { db: new Tally(), store: new Tally(), kv: new Tally(), queue: new Tally() };
  #route: Route | null = null;

  async during<T>(kind: WaitKind, call: () => Promise<T>): Promise<T> {
    const tally = this.#waits[kind];
    tally.begin(Date.now());
    try {
      return await call();
    } finally {
      tally.end(Date.now());
    }
  }

  /** The first one stays: an app that hands a request on to another one ends after it. */
  answeredBy(route: Route): void {
    this.#route ??= route;
  }

  soFar(): { ms: number; route: Route | null } & Record<WaitKind, Wait> {
    const now = Date.now();
    const { db, store, kv, queue } = this.#waits;
    return { ms: now - this.#started, route: this.#route, db: db.at(now), store: store.at(now), kv: kv.at(now), queue: queue.at(now) };
  }
}

// The Node server shares its stores between requests, so a call has to find its own request.
const current = new AsyncLocalStorage<RequestTimes>();

export const currentTimes = (): RequestTimes | undefined => current.getStore();

export const within = <T>(times: RequestTimes, work: () => T): T => current.run(times, work);

/** Runs `call`, and counts it when it belongs to a request that is being logged. */
export function waiting<T>(kind: WaitKind, call: () => Promise<T>): Promise<T> {
  const times = currentTimes();
  return times ? times.during(kind, call) : call();
}
