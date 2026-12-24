import type { JobPhase } from "../object-gateway/runs";

/** Starting takes a few minutes at most, and the extractor reports as soon as it runs. */
const START_MS = 30 * 60 * 1000;
/** The extractor reports every two minutes, also after Serve could not be reached for a while. */
const LAST_CHANCE_MS = 5 * 60 * 1000;

/**
 * Tells which extraction runs to stop, although they are not too old. The cron
 * sets a silent job back to pending. If the run is alive, its next report undoes
 * that, so it gets the time for one.
 */
export class RunWatch {
  readonly #silentSince = new Map<string, number>();

  /** Asked at each sweep. Times are in Unix milliseconds. */
  shouldStop(run: { id: string; createdAt: number }, phase: JobPhase, now: number): boolean {
    if (phase === "pending" && now - run.createdAt > START_MS) {
      const since = this.#silentSince.get(run.id) ?? now;
      this.#silentSince.set(run.id, since);
      if (now - since < LAST_CHANCE_MS) return false;
    } else {
      this.#silentSince.delete(run.id);
      if (phase !== "over") return false;
    }
    return true;
  }

  /** Forgets the runs that are gone. */
  keepOnly(ids: Iterable<string>): void {
    const listed = new Set(ids);
    for (const id of this.#silentSince.keys()) if (!listed.has(id)) this.#silentSince.delete(id);
  }
}

/**
 * For a job that has a run already. While the job is pending, that run is still
 * starting, ending or silent, so nobody knows yet whether it does the work.
 */
export function requireReported(phase: JobPhase): void {
  if (phase === "pending") throw new Error("another container of this job has not reported or not ended yet");
}
