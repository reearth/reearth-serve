import { Worker } from "node:worker_threads";
import { TookTooLong } from "../../../adapters/container/launcher";
import type { GeneratedThumbnail } from "../../../core/thumbnail/generator";

export type ImageTask = { source: ArrayBuffer; contentType: string; maxPixels: number };
/** `failure` is about the image, so another attempt would end the same way. */
export type TaskResult = { thumbnails: GeneratedThumbnail[] } | { failure: string };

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
  /** One image at a time, because each may need hundreds of megabytes. */
  #last: Promise<unknown> = Promise.resolve();

  constructor({ entry = new URL("./worker.mjs", import.meta.url), timeoutMs = TIMEOUT_MS }: { entry?: URL; timeoutMs?: number } = {}) {
    this.#entry = entry;
    this.#timeoutMs = timeoutMs;
  }

  /**
   * Takes over `source`, which is empty afterwards. Rejects when time runs out,
   * because a busy machine may be the reason.
   */
  generate(task: ImageTask): Promise<TaskResult> {
    const result = this.#last.then(() => this.#run(task));
    this.#last = result.catch(() => {});
    return result;
  }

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
        timer = setTimeout(() => reject(new TookTooLong(`no thumbnails after ${this.#timeoutMs / 1000} seconds`)), this.#timeoutMs);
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
