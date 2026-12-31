import { AsyncLocalStorage } from "node:async_hooks";

export const WAITS = ["db", "store", "kv", "queue"] as const;
export type WaitKind = (typeof WAITS)[number];
/** The calls to an external directory: who the caller is, the caller's workspaces, and one decision. */
export const DIRECTORY_CALLS = ["me", "list", "check"] as const;
export type DirectoryCall = (typeof DIRECTORY_CALLS)[number];
type Call = WaitKind | `directory.${DirectoryCall}`;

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

export const FILES = ["file", "archive-entry", "extracted-entry", "upstream", "thumbnail"] as const;
export const ACCESS_MODES = ["public", "password", "restricted"] as const;

/** What a request for a file was about. */
export interface FileFacts {
  /** Where the file that was found is. */
  file?: (typeof FILES)[number];
  /** Who may read the asset, also when the request was refused. */
  access?: (typeof ACCESS_MODES)[number];
}

/** What one request waited for, and which route answered it. */
export class RequestTimes {
  readonly #started = clock();
  readonly #tallies = new Map<Call, Tally>();
  #route: Route | null = null;
  #dbRegion: string | undefined;
  #about: FileFacts = {};

  async during<T>(kind: Call, call: () => Promise<T>): Promise<T> {
    const tally = this.#tallies.get(kind) ?? new Tally();
    this.#tallies.set(kind, tally);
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

  /** The place of the database, as the database itself names it. The first one stays. */
  databaseIn(region: string | undefined): void {
    this.#dbRegion ??= region;
  }

  isAbout(facts: FileFacts): void {
    this.#about = { ...this.#about, ...facts };
  }

  soFar(): { ms: number; route: Route | null; dbRegion: string | undefined; about: FileFacts; directory: Partial<Record<DirectoryCall, Wait>> } & Record<WaitKind, Wait> {
    const now = clock();
    const of = (kind: WaitKind) => this.#tallies.get(kind)?.at(now) ?? { calls: 0, ms: 0 };
    const directory: Partial<Record<DirectoryCall, Wait>> = {};
    for (const call of DIRECTORY_CALLS) {
      const tally = this.#tallies.get(`directory.${call}`);
      if (tally) directory[call] = tally.at(now);
    }
    return {
      ms: Math.round(now - this.#started), route: this.#route, dbRegion: this.#dbRegion, about: this.#about,
      db: of("db"), store: of("store"), kv: of("kv"), queue: of("queue"), directory,
    };
  }
}

// The Node server shares its stores between requests, so a call has to find its own request.
const current = new AsyncLocalStorage<RequestTimes>();

export const currentTimes = (): RequestTimes | undefined => current.getStore();

export const within = <T>(times: RequestTimes, work: () => T): T => current.run(times, work);

/** Runs work that a request starts and does not wait for, so that its calls are not counted. */
export const outside = <T>(work: () => T): T => current.exit(work);

/** Runs `call`, and counts it when it belongs to a request that is being logged. */
export function waiting<T>(kind: Call, call: () => Promise<T>): Promise<T> {
  const times = currentTimes();
  return times ? times.during(kind, call) : call();
}
