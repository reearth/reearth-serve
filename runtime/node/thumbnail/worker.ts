import { parentPort, workerData } from "node:worker_threads";
import type { ImageTask, TaskResult } from "./generator";

/** What the codecs use of the browser class. */
class PlainImageData {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;

  constructor(data: Uint8ClampedArray, width: number, height: number) {
    this.data = data;
    this.width = width;
    this.height = height;
  }
}
Object.assign(globalThis, { ImageData: PlainImageData });

const { source, contentType } = workerData as ImageTask;
const { generateThumbnails } = await import("../../../core/thumbnail/generator");
try {
  const thumbnails = await generateThumbnails(source, contentType);
  parentPort?.postMessage({ thumbnails } satisfies TaskResult);
} catch (e) {
  parentPort?.postMessage({ failure: e instanceof Error ? e.message : String(e) } satisfies TaskResult);
}
