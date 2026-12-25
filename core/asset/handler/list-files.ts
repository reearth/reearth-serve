import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { resolver, validator as zValidator } from "hono-openapi";
import type { AppEnv } from "../../types";
import { activeVersion, getAssetMetadata } from "../usecase";
import { archiveSource, manifestKey, servedLayouts, type Layout } from "../layout";
import { PathSet } from "../path-set";
import { openArchive, type ArchiveDeps, type ArchiveReader, type ArchiveSource } from "../../archive";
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
    const { layouts, inPlace, missed } = servedLayouts(asset, await activeVersion(c.get("versions"), asset), c.get("archiveSettings"));
    const archiveDeps = { storage, archives: c.get("archives") };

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
        const extracted = missed ? new PathSet() : null;
        const stored = manifest.body
          .pipeThrough(new TextDecoderStream())
          .pipeThrough(filterNdjsonByPrefix(prefix, extracted ? (path) => extracted.add(path) : undefined))
          .pipeThrough(new TextEncoderStream());
        if (!missed || !extracted) return ndjson(stored);
        return ndjson(followedBy(stored, () => linesInPlace(archiveDeps, missed, prefix, (path) => !extracted.has(path))));
      }
      const source = layout === layouts[0] ? (inPlace ?? missed ?? zipSource(layout)) : null;
      const lines = source && (await linesInPlace(archiveDeps, source, prefix));
      if (lines) return ndjson(lines);
    }
    return ndjson("");
  });
}

/** A zip is listed from its original whenever its manifest is gone, extracted or not. */
function zipSource(layout: Layout): ArchiveSource | null {
  return layout.archiveFormat === "zip" ? archiveSource(layout) : null;
}

async function linesInPlace(
  deps: ArchiveDeps,
  source: ArchiveSource,
  prefix: string,
  wanted?: (path: string) => boolean,
): Promise<ReadableStream<Uint8Array> | null> {
  const opened = await openArchive(deps, source);
  if (opened.ok && (await opened.reader.listable())) return entryLines(opened.reader, prefix, wanted);
  console.warn(`list-files: ${source.key} is not listable in place (${opened.ok ? "too many replaced entries" : opened.reason})`);
  return null;
}

function followedBy(
  first: ReadableStream<Uint8Array>,
  openNext: () => Promise<ReadableStream<Uint8Array> | null>,
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = first.getReader();
  let opened = false;
  return new ReadableStream({
    async pull(controller) {
      while (reader) {
        const { done, value } = await reader.read();
        if (!done) return controller.enqueue(value);
        reader = opened ? null : ((await openNext())?.getReader() ?? null);
        opened = true;
      }
      controller.close();
    },
    async cancel(reason) {
      await reader?.cancel(reason);
    },
  });
}

export function entryLines(
  reader: Pick<ArchiveReader, "entries">,
  prefix: string,
  wanted: (path: string) => boolean = () => true,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const batches = reader.entries(prefix)[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      for (;;) {
        const { done, value } = await batches.next();
        if (done) return controller.close();
        const listed = value.filter((e) => wanted(e.path));
        if (listed.length === 0) continue;
        const lines = listed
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

/** `onPath` is told every path that passes the filter. */
export function filterNdjsonByPrefix(prefix: string, onPath?: (path: string) => void): TransformStream<string, string> {
  let buffer = "";
  return new TransformStream({
    transform(chunk, controller) {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop()!; // keep incomplete last line
      for (const line of lines) {
        if (!line) continue;
        if (!prefix && !onPath) {
          controller.enqueue(line + "\n");
          continue;
        }
        try {
          const entry = JSON.parse(line) as { path: string };
          if (entry.path.startsWith(prefix)) {
            controller.enqueue(line + "\n");
            onPath?.(entry.path);
          }
        } catch {
          // skip malformed lines
        }
      }
    },
    flush(controller) {
      if (!buffer) return;
      if (!prefix && !onPath) {
        controller.enqueue(buffer + "\n");
        return;
      }
      try {
        const entry = JSON.parse(buffer) as { path: string };
        if (entry.path.startsWith(prefix)) {
          controller.enqueue(buffer + "\n");
          onPath?.(entry.path);
        }
      } catch {
        // skip
      }
    },
  });
}
