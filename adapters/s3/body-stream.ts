import type { IncomingMessage } from "node:http";
import { S3Error } from "./error";
import { systemCode, type Timeouts } from "./transport";

export type ObjectBody = {
  operation: string;
  response: IncomingMessage;
  /** Bytes in the whole body. */
  length: number;
  timeouts: Pick<Timeouts, "idleMs" | "responseMs">;
  /** A response for the same body without its first `skip` bytes. */
  reopen(skip: number): Promise<IncomingMessage>;
};

/**
 * An object's bytes as a web stream that does not depend on its reader.
 *
 * A server may drop a body without reading or cancelling it, for example when
 * its client has left, and the connection would then stay open for good. So a
 * body gives up its connection after `idleMs` without a read, and the next read
 * reopens it where it stopped.
 */
export function bodyStream(body: ObjectBody): ReadableStream<Uint8Array> {
  const { operation, length, timeouts } = body;
  let response: IncomingMessage | undefined = body.response;
  /** Taken from a connection that was given up, but not read yet. */
  let kept: Uint8Array | null = null;
  let position = 0;
  let cancelled = false;
  let idle: NodeJS.Timeout | undefined;

  const waitForReader = () => {
    idle = setTimeout(park, timeouts.idleMs).unref();
  };

  const park = () => {
    // Reading the last byte ends the response, which frees its connection.
    kept = response?.read() ?? null;
    if (position + (kept?.byteLength ?? 0) < length) response?.destroy();
    response = undefined;
  };

  const next = async (): Promise<Uint8Array> => {
    if (kept) {
      const chunk = kept;
      kept = null;
      return chunk;
    }
    response ??= await body.reopen(position);
    if (cancelled) response.destroy();
    return readChunk(response, operation, timeouts.responseMs);
  };

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        if (length > 0) return waitForReader();
        response?.resume();
        controller.close();
      },
      async pull(controller) {
        clearTimeout(idle);
        try {
          const chunk = await next();
          if (cancelled) return;
          position += chunk.byteLength;
          controller.enqueue(chunk);
          if (position === length) controller.close();
          else if (response) waitForReader();
        } catch (e) {
          response?.destroy();
          controller.error(e);
        }
      },
      cancel() {
        cancelled = true;
        clearTimeout(idle);
        response?.destroy();
      },
    },
    { highWaterMark: 0 },
  );
}

function readChunk(response: IncomingMessage, operation: string, timeoutMs: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const settle = () => {
      clearTimeout(timer);
      response.off("readable", read);
      response.off("error", fail);
      response.off("close", fail);
    };
    const fail = (e?: unknown) => {
      settle();
      const code = systemCode(e) ?? "ECONNRESET";
      reject(new S3Error({ operation, status: response.statusCode ?? null, code }));
    };
    const read = () => {
      const chunk: Uint8Array | null = response.read();
      if (chunk === null) return;
      settle();
      resolve(chunk);
    };
    const timer = setTimeout(() => {
      settle();
      reject(new S3Error({ operation, status: response.statusCode ?? null, code: "ResponseTimeout" }));
    }, timeoutMs);
    response.on("readable", read);
    response.on("error", fail);
    response.on("close", fail);
    if (response.destroyed) fail();
    else read();
  });
}
