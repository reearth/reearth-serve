import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { resolver, validator as zValidator } from "hono-openapi";
import type { AppEnv } from "../../types";
import { activeVersion, getAssetMetadata } from "../usecase";
import { archiveSource, manifestKey, servedLayouts } from "../layout";
import { openArchive, type ArchiveReader } from "../../archive";
import { accessCtx, authorizeAsset, deniedResponse } from "../../auth/access";
import { fileListExamples } from "../../openapi-examples";
import { fileEntrySchema, idParamSchema, fileListQuerySchema } from "../../../shared/openapi";
import { jsonError } from "../../openapi";
import { storedMediaType } from "../../file/media-type";

export function registerListFilesRoute(app: Hono<AppEnv>) {
  app.get("/:id/files",
    describeRoute({
      tags: ["Assets"],
      summary: "List files in asset (NDJSON stream)",
      description: "Returns a stream of newline-delimited JSON (`application/x-ndjson`): one `FileEntry` object per line, each terminated by `\\n`. The schema below describes a single line. Read the body line by line rather than as one JSON document.",
      responses: {
        200: { description: "NDJSON stream of file entries", content: { "application/x-ndjson": { schema: resolver(fileEntrySchema), examples: fileListExamples } } },
        404: jsonError("Asset not found"),
      },
    }),
    zValidator("param", idParamSchema),
    zValidator("query", fileListQuerySchema),
    async (c) => {
      const metadata = c.get("metadata");
      const storage = c.get("storage");
      const { id } = c.req.valid("param");
      const prefix = c.req.valid("query").prefix || "";

    const access = await authorizeAsset(accessCtx(c), await getAssetMetadata(metadata, id), "read_asset");
    if (!access.ok) return deniedResponse(c, access, { notFound: "Asset not found" });
    const asset = access.value;
    const { layouts } = servedLayouts(asset, await activeVersion(c.get("versions"), asset));

    // Body framing is the runtime's business, not ours: an explicit
    // `Transfer-Encoding: chunked` next to the empty-string bodies below makes
    // Node emit both that header and `Content-Length: 0`, which is not valid
    // HTTP/1.1 and undici refuses to parse. Workers already chunks a streaming
    // body on its own, so dropping the header changes nothing there.
    const ndjson = (body: BodyInit) => new Response(body, { status: 200, headers: { "Content-Type": "application/x-ndjson" } });

    if (!layouts[0].archive) {
      const layout = layouts[0];
      if (prefix && !layout.filename.startsWith(prefix)) return ndjson("");
      const head = await storage.head(layout.originalKey);
      const etag = head && (layout.etag ?? head.etag);
      const hash = etag ? `md5:${etag.replace(/"/g, "")}` : undefined;
      // The ledger's hash of the stored bytes (ADR-017), with its integrity
      // so a client can tell a confirmed hash from a declared one still
      // being verified. `contentEncoding` says whether those stored bytes
      // are what a download gives a decompressing client.
      const entry = {
        path: layout.filename, size: layout.size, contentType: storedMediaType(layout.contentType),
        ...(layout.contentEncoding && { contentEncoding: layout.contentEncoding }),
        ...(hash && { hash }),
        ...(layout.sha256 && { sha256: layout.sha256 }),
        ...(layout.integrity && { integrity: layout.integrity }),
      };
      return ndjson(JSON.stringify(entry) + "\n");
    }

    for (const layout of layouts.filter((l) => l.archive)) {
      const manifest = await storage.get(manifestKey(layout));
      if (manifest) {
        return ndjson(manifest.body
          .pipeThrough(new TextDecoderStream())
          .pipeThrough(filterNdjsonByPrefix(prefix))
          .pipeThrough(new TextEncoderStream()));
      }
      const source = layout === layouts[0] ? archiveSource(layout) : null;
      if (!source) continue;
      const opened = await openArchive({ storage, archives: c.get("archives") }, source);
      if (opened.ok) return ndjson(entryLines(opened.reader, prefix));
      console.warn(`list-files: ${source.key} is not listable in place (${opened.reason})`);
    }
    return ndjson("");
  });
}

export function entryLines(reader: Pick<ArchiveReader, "entries">, prefix: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const batches = reader.entries(prefix)[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      for (;;) {
        const { done, value } = await batches.next();
        if (done) return controller.close();
        if (value.length === 0) continue;
        const lines = value
          .map((e) => JSON.stringify({ path: e.path, size: e.size, contentType: e.contentType, hash: `crc32:${e.crc32.toString(16).padStart(8, "0")}` }) + "\n")
          .join("");
        return controller.enqueue(encoder.encode(lines));
      }
    },
    async cancel() {
      await batches.return?.();
    },
  });
}

export function filterNdjsonByPrefix(prefix: string): TransformStream<string, string> {
  let buffer = "";
  return new TransformStream({
    transform(chunk, controller) {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop()!; // keep incomplete last line
      for (const line of lines) {
        if (!line) continue;
        if (!prefix) {
          controller.enqueue(line + "\n");
          continue;
        }
        try {
          const entry = JSON.parse(line) as { path: string };
          if (entry.path.startsWith(prefix)) {
            controller.enqueue(line + "\n");
          }
        } catch {
          // skip malformed lines
        }
      }
    },
    flush(controller) {
      if (!buffer) return;
      if (!prefix) {
        controller.enqueue(buffer + "\n");
        return;
      }
      try {
        const entry = JSON.parse(buffer) as { path: string };
        if (entry.path.startsWith(prefix)) {
          controller.enqueue(buffer + "\n");
        }
      } catch {
        // skip
      }
    },
  });
}
