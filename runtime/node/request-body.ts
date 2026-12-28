import { problemResponse } from "../../core/errors";
import type { HttpBindings } from "@hono/node-server";

type Incoming = HttpBindings["incoming"];
type Limits = { bytes: number; ms: number };

/** An unread rest within these is discarded before the answer, and the connection stays open. */
const KEEP_OPEN: Limits = { bytes: 1024 * 1024, ms: 500 };
/** How much a client may still send after the answer before the connection closes under it. */
const CLOSING: Limits = { bytes: 64 * 1024 * 1024, ms: 2000 };
/** A refusal up to this size is collected, to state its length. */
const SHORT_REFUSAL = 64 * 1024;

/** Statuses a `Response` refuses to carry a body for. */
const NEVER_A_BODY = new Set([204, 205, 304]);

/**
 * Answers a request whose body may be unread, such as a refused upload, without
 * breaking a later request on the same connection.
 *
 * HTTP/1.1 cannot reuse a connection before the previous body is off it. The
 * server library discards that body only after the answer, when the client may
 * already have sent its next request, and closes the connection when that takes
 * too long. So the body goes first here. When it is too large for that, the
 * answer says `Connection: close`, and the connection stays readable for a
 * moment: closing it while the client still sends can lose the answer.
 */
export async function withBodyRead(response: Response, incoming: Incoming, api?: () => boolean): Promise<Response> {
  if (await discard(incoming, KEEP_OPEN)) return response;

  const linger = () => {
    stopReaders(incoming);
    return discard(incoming, CLOSING);
  };
  const headers = new Headers(response.headers);
  headers.set("Connection", "close");
  const { status, statusText } = response;
  if (!response.body && NEVER_A_BODY.has(status)) {
    // There is no end to hold back, so the whole answer waits.
    await linger();
    return new Response(null, { status, statusText, headers });
  }
  // An empty body that is held back still lets the client have its answer now.
  if (!response.body && incoming.method !== "HEAD") headers.set("Content-Length", "0");
  const reader = (response.body ?? emptyBody()).getReader();
  const held: Uint8Array[] = [];
  // With its length stated, a client knows it has the whole refusal before
  // the end that is held back, and can stop sending.
  if (response.body && status >= 400 && !headers.has("Content-Length")) {
    let length: number | null;
    try {
      length = await collect(reader, held, SHORT_REFUSAL);
    } catch (e) {
      console.error("Failed to read an error response:", e);
      const failure = api?.() ? problemResponse("internal_error", "Internal server error.")
        : Response.json({ error: "Internal server error" }, { status: 500 });
      return withBodyRead(failure, incoming);
    }
    if (length !== null) headers.set("Content-Length", String(length));
  }
  return new Response(endingAfter(held, reader, linger), { status, statusText, headers });
}

const emptyBody = () => new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });

type Reader = ReadableStreamDefaultReader<Uint8Array>;

/** Moves chunks into `held` until the end, and gives their length. Null when `limit` was passed first. */
async function collect(reader: Reader, held: Uint8Array[], limit: number): Promise<number | null> {
  let length = 0;
  while (length <= limit) {
    const { done, value } = await reader.read();
    if (done) return length;
    held.push(value);
    length += value.byteLength;
  }
  return null;
}

/** `held` and then the rest, with the end of the stream held back until `settled` resolves. */
function endingAfter(held: Uint8Array[], reader: Reader, settled: () => Promise<unknown>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = held.shift();
      if (next) return controller.enqueue(next);
      const { done, value } = await reader.read();
      if (!done) return controller.enqueue(value);
      await settled();
      controller.close();
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/**
 * Fails whoever still reads the body. The rest is dropped from here on, and
 * they would take the part they have for the whole.
 */
function stopReaders(incoming: Incoming): void {
  if (incoming.readableEnded) return;
  if (incoming.listenerCount("error") > 0) incoming.emit("error", new Error("The request was answered before its body was read"));
  incoming.removeAllListeners("data");
}

/** Reads the rest of the body, for no one but its current readers. False when it did not end within the limits. */
function discard(incoming: Incoming, limits: Limits): Promise<boolean> {
  if (incoming.readableEnded) return Promise.resolve(true);
  if (incoming.destroyed) return Promise.resolve(false);
  return new Promise((resolve) => {
    let received = 0;
    const settle = (ended: boolean) => {
      clearTimeout(timer);
      incoming.off("data", onData).off("pause", onPause).off("end", onEnd).off("close", onClose);
      // A reader that is left pauses it when it has enough.
      if (!ended && incoming.listenerCount("data") === 0) incoming.pause();
      resolve(ended);
    };
    const onData = (chunk: Uint8Array) => {
      received += chunk.byteLength;
      if (received > limits.bytes) settle(false);
    };
    // The web stream over this request pauses it once its own buffer is full.
    const onPause = () => { incoming.resume(); };
    const onEnd = () => settle(true);
    const onClose = () => settle(false);
    const timer = setTimeout(settle, limits.ms, false);
    incoming.on("data", onData).on("pause", onPause).on("end", onEnd).on("close", onClose);
    incoming.resume();
  });
}
