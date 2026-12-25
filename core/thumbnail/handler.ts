import type { Deps } from "../types";
import type { QueueMessage } from "../queue/port";
import { consumeThumbnails } from "./consumer";
// The only import of the wasm codecs, which need a bundler to load.
import { generateThumbnails } from "./generator";
import type { ThumbnailMessage } from "./queue";

export async function handleThumbnailQueue(messages: QueueMessage<ThumbnailMessage>[], deps: Deps): Promise<void> {
  await consumeThumbnails(messages, deps, generateThumbnails);
}
