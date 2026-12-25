import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import type { RawFetch } from "../../core/compat/upstream-client";

const agents = { "http:": new http.Agent({ keepAlive: true }), "https:": new https.Agent({ keepAlive: true }) };
const NO_BODY = new Set([204, 205, 304]);

/** `node:http`, because Node's `fetch` decodes a stored `Content-Encoding` and cannot be told not to. */
export const rawFetch: RawFetch = (url, { method, headers, signal }) => new Promise((resolve, reject) => {
  const { protocol } = new URL(url);
  const secure = protocol === "https:";
  const request = (secure ? https : http).request(url, {
    method, headers: Object.fromEntries(headers), signal, agent: agents[secure ? "https:" : "http:"],
  });
  request.on("error", reject);
  request.on("response", (message) => {
    message.on("error", () => {});
    const answered = new Headers();
    for (let i = 0; i < message.rawHeaders.length; i += 2) {
      try {
        answered.append(message.rawHeaders[i], message.rawHeaders[i + 1]);
      } catch (e) {
        message.destroy();
        return reject(e);
      }
    }
    const status = message.statusCode ?? 0;
    if (status < 200 || status > 599) {
      message.destroy();
      return reject(new Error("not an HTTP status"));
    }
    const empty = method === "HEAD" || NO_BODY.has(status);
    if (empty) message.resume();
    resolve(new Response(empty ? null : Readable.toWeb(message) as ReadableStream<Uint8Array>, { status, headers: answered }));
  });
  request.end();
});
