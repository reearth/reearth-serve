import { AsyncLocalStorage } from "node:async_hooks";
import type { StoredFile } from "../../core/asset/model";
import type { FileStorage } from "../../core/asset/repository";

/**
 * The stored files opened while answering one request.
 *
 * A body that nobody reads keeps its connection to the store. The response does
 * not lead to every such body: Hono answers HEAD by dropping the one GET made.
 */
export class OpenBodies {
  static readonly #current = new AsyncLocalStorage<OpenBodies>();
  readonly #giveUps = new Set<() => void>();

  /** `storage`, with each body it opens recorded for the request being answered. */
  static recordedBy(storage: FileStorage): FileStorage {
    return {
      put: (...args) => storage.put(...args),
      digest: (...args) => storage.digest(...args),
      get: async (...args) => {
        const file = await storage.get(...args);
        const request = OpenBodies.#current.getStore();
        return file && request ? request.#record(file) : file;
      },
      head: (key) => storage.head(key),
      delete: (key) => storage.delete(key),
      deleteMany: storage.deleteMany && ((keys) => storage.deleteMany!(keys)),
      list: (...args) => storage.list(...args),
    };
  }

  during<T>(answer: () => T): T {
    return OpenBodies.#current.run(this, answer);
  }

  /** Give up whatever was not read. Finished bodies are not affected. */
  release(): void {
    for (const giveUp of this.#giveUps) giveUp();
    this.#giveUps.clear();
  }

  /** Reads through a reader held here, because a stream locked by a decoder cannot be cancelled. */
  #record(file: StoredFile): StoredFile {
    const reader = file.body.getReader();
    const body = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.#giveUps.add(() => {
            // An error, because an early end would pass for a shorter file.
            controller.error(new Error("the stored file was given up: its request has ended"));
            reader.cancel().catch(() => {});
          });
        },
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        cancel: (reason) => reader.cancel(reason),
      },
      { highWaterMark: 0 },
    );
    return { ...file, body };
  }
}
