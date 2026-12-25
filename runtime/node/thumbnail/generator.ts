import { Worker } from "node:worker_threads";
import type { GeneratedThumbnail, InlineGenerator } from "../../../core/thumbnail/consumer";
import type { InlineFormat } from "../../../core/thumbnail/plan";
import { PermanentThumbnailFailure, ThumbnailTimeout, type InlineLimits } from "../../../core/thumbnail/port";

export type ImageTask = { source: ArrayBuffer; format: InlineFormat; maxPixels: number };
/** `failure` is about the image, so another attempt would end the same way. */
export type TaskResult = { thumbnails: GeneratedThumbnail[] } | { failure: string };

/** The encoded image is held in memory, next to its pixels. */
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;

/** 0 leaves every image to a container. */
export function inlineLimits(maxMegapixels: number): InlineLimits | null {
  return maxMegapixels === 0 ? null : { maxBytes: MAX_SOURCE_BYTES, maxPixels: maxMegapixels * 1_000_000 };
}

/** Many times what the largest allowed image takes on a free processor. */
const TIMEOUT_MS = 120_000;
/** The heap of the thread. Pixels live outside it, in the memory of the codecs. */
const HEAP_MIB = 128;

/**
 * Generates thumbnails in a thread that lives for one image.
 *
 * Decoding keeps a thread busy for seconds, which would stop every request, and
 * a codec never gives memory back. Ending the thread solves both, and is the
 * only way out of a decoder that does not return.
 */
export class ThumbnailThread {
  readonly #entry: URL;
  readonly #timeoutMs: number;
  readonly #maxPixels: number;
  /** One image at a time, because each may need hundreds of megabytes. */
  #last: Promise<unknown> = Promise.resolve();

  constructor({ maxPixels, entry = new URL("./worker.mjs", import.meta.url), timeoutMs = TIMEOUT_MS }: { maxPixels: number; entry?: URL; timeoutMs?: number }) {
    this.#entry = entry;
    this.#timeoutMs = timeoutMs;
    this.#maxPixels = maxPixels;
  }

  /**
   * Takes over `source`, which is empty afterwards. Running out of time is not
   * a permanent failure, because a busy machine may be the reason.
   */
  readonly generate: InlineGenerator = async (source, format) => {
    const running = this.#last.then(() => this.#run({ source, format, maxPixels: this.#maxPixels }));
    this.#last = running.catch(() => {});
    const result = await running;
    if ("failure" in result) throw new PermanentThumbnailFailure(result.failure);
    return result.thumbnails;
  };

  async #run(task: ImageTask): Promise<TaskResult> {
    const worker = new Worker(this.#entry, {
      workerData: task,
      transferList: [task.source],
      // The settings of the server hold secrets, and a decoder needs none.
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: HEAP_MIB },
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<TaskResult>((resolve, reject) => {
        timer = setTimeout(() => reject(new ThumbnailTimeout(`no thumbnails after ${this.#timeoutMs / 1000} seconds`)), this.#timeoutMs);
        worker.once("message", resolve);
        worker.once("error", (e: Error & { code?: string }) => {
          if (e.code === "ERR_WORKER_OUT_OF_MEMORY") resolve({ failure: "out of memory" });
          else reject(e);
        });
        worker.once("exit", (status) => reject(new Error(`the thumbnail thread ended with status ${status}`)));
      });
    } finally {
      clearTimeout(timer);
      await worker.terminate();
    }
  }
}
