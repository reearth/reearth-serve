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
    return { calls: this.#calls, ms: Math.round(this.#ms + (this.#open > 0 ? now - this.#since : 0)) };
  }
}

export const SURFACES = ["api", "site", "objects", "gcs", "s3"] as const;
export type Surface = (typeof SURFACES)[number];

/** `pattern` is the one the route was registered with, never the path that was asked for. */
export interface Route {
  surface: Surface;
  pattern: string;
}

/** A clock that cannot go back. */
const clock = () => performance.now();

/** What one request waited for, and which route answered it. */
export class RequestTimes {
  readonly #started = clock();
  readonly #waits: Record<WaitKind, Tally> = { db: new Tally(), store: new Tally(), kv: new Tally(), queue: new Tally() };
  #route: Route | null = null;

  async during<T>(kind: WaitKind, call: () => Promise<T>): Promise<T> {
    const tally = this.#waits[kind];
    tally.begin(clock());
    try {
      return await call();
    } finally {
      tally.end(clock());
    }
  }

  /** The first one stays: an app that hands a request on to another one ends after it. */
  answeredBy(route: Route): void {
    this.#route ??= route;
  }

  soFar(): { ms: number; route: Route | null } & Record<WaitKind, Wait> {
    const now = clock();
    const { db, store, kv, queue } = this.#waits;
    return { ms: Math.round(now - this.#started), route: this.#route, db: db.at(now), store: store.at(now), kv: kv.at(now), queue: queue.at(now) };
  }
}

// The Node server shares its stores between requests, so a call has to find its own request.
const current = new AsyncLocalStorage<RequestTimes>();

export const currentTimes = (): RequestTimes | undefined => current.getStore();

export const within = <T>(times: RequestTimes, work: () => T): T => current.run(times, work);

/** Runs work that a request starts and does not wait for, so that its calls are not counted. */
export const outside = <T>(work: () => T): T => current.exit(work);

/** Runs `call`, and counts it when it belongs to a request that is being logged. */
export function waiting<T>(kind: WaitKind, call: () => Promise<T>): Promise<T> {
  const times = currentTimes();
  return times ? times.during(kind, call) : call();
}
