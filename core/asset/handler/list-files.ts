import type { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { resolver } from "hono-openapi";
import { param, query } from "../../request";
import type { AppEnv } from "../../types";
import { archiveSource, manifestKey, originalReplaced, servedLayouts, type Layout } from "../layout";
import type { StoredFile } from "../model";
import { PathSet } from "../path-set";
import { contentTypeOf, openArchive, type ArchiveDeps, type ArchiveReader, type ArchiveSource } from "../../archive";
import { accessCtx, authorizeAsset, deniedResponse } from "../../auth/access";
import { fileListExamples } from "../../openapi-examples";
import { fileEntrySchema, idParamSchema, fileListQuerySchema } from "../../../shared/openapi";
import { isOpen } from "../../job/model";
import { problem } from "../../errors";
import { jsonError } from "../../openapi";
import { storedMediaType } from "../../file/media-type";

export function registerListFilesRoute(app: Hono<AppEnv>) {
  app.get("/:id/files",
    describeRoute({
      tags: ["Assets"],
      summary: "List files in asset (NDJSON stream)",
      description: "Returns a stream of newline-delimited JSON (`application/x-ndjson`): one `FileEntry` object per line, each terminated by `\\n`. The schema below describes a single line. A readable list with no matches returns an empty stream. In-place entries take precedence over the manifest. A version still served from both its own and the original extraction folders lists both, with its own files first and duplicate paths omitted. After extraction, Serve checks the original if missed entries are enabled. If the reader refuses a zip or an archive without a recorded index, Serve can use the manifest alone. Refusal of another indexed format or an open reader unable to list returns 409 even for an unmatched prefix. An unrecovered storage error before streaming returns 500. Discard interrupted lists.",
      responses: {
        200: { description: "NDJSON stream of file entries", content: { "application/x-ndjson": { schema: resolver(fileEntrySchema), examples: fileListExamples } } },
        404: jsonError("Asset not found"),
        409: jsonError("No list is available. Extraction is pending or running (`files_not_ready`), or it finished, failed or was skipped (`files_not_readable`). If cleanup or a manual retry restarts a failed extraction, the code returns to `files_not_ready` while the job is open."),
      },
    }),
    param(idParamSchema),
    query(fileListQuerySchema),
    async (c) => {
      const storage = c.get("storage");
      const { id } = c.req.valid("param");
      const prefix = c.req.valid("query").prefix || "";

    const served = await c.get("versions").findServed(id);
    // A version's ID names files, not a list of them.
    const access = await authorizeAsset(accessCtx(c), served?.asset.id === id ? served.asset : null, "read_asset");
    if (!access.ok) return deniedResponse(c, access, { notFound: "asset_not_found" });
    const asset = access.value;
    const { layouts, inPlace, missed } = servedLayouts(asset, served?.version ?? null, c.get("archiveSettings"));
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
      const replaced = head && originalReplaced(layout, head.etag);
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
        ...(!replaced && layout.sha256 && { sha256: layout.sha256 }),
        ...(!replaced && layout.integrity && { integrity: layout.integrity }),
      };
      return ndjson(JSON.stringify(entry) + "\n");
    }

    for (const layout of layouts.filter((l) => l.archive)) {
      if (inPlace) {
        const original = await listingReader(archiveDeps, inPlace);
        if (original === "unlistable") break;
        if (original) return ndjson(entryLines(original, prefix));
      }
      const manifest = await storage.get(manifestKey(layout));
      const source = missed ?? (!manifest && !inPlace && layout === layouts[0] ? zipSource(layout) : null);
      const reader = source && await listingReader(archiveDeps, source).catch(async error => {
        await manifest?.body.cancel();
        throw error;
      });
      if (reader === "unlistable") {
        await manifest?.body.cancel();
        break;
      }
      if (manifest) {
        if (layouts.length > 1) return ndjson(legacyList(storage, layouts, layout, manifest, prefix));
        const extracted = reader ? new PathSet() : null;
        const stored = manifest.body
          .pipeThrough(new TextDecoderStream())
          .pipeThrough(filterNdjsonByPrefix(prefix, extracted ? (path) => extracted.add(path) : undefined))
          .pipeThrough(new TextEncoderStream());
        if (!reader || !extracted) return ndjson(stored);
        return ndjson(followedBy(stored, () => entryLines(reader, prefix, path => !extracted.has(path))));
      }
      if (reader) return ndjson(entryLines(reader, prefix));
    }
    const { status, jobId } = served?.version ?? asset;
    const waiting = status === "pending" || status === "extracting";
    const job = !waiting && jobId ? await c.get("jobs").find(jobId) : null;
    return waiting || (job && isOpen(job))
      ? problem(c, "files_not_ready", "The file list is not ready. Try again after extraction.")
      : problem(c, "files_not_readable", "The archive cannot be listed.");
  });
}

/** Legacy versions can serve files from both roots, including writes made before a manifest is published. */
function legacyList(storage: ArchiveDeps["storage"], layouts: Layout[], first: Layout, manifest: StoredFile, prefix: string) {
  const seen = new Set<string>();
  const take = (path: string) => {
    if (seen.has(path)) return false;
    seen.add(path);
    return true;
  };
  const start = layouts.indexOf(first);
  let pending: StoredFile | null = manifest;
  let reader: ReadableStreamDefaultReader<string> | undefined;
  let cancelled = false;

  async function* blocks() {
    for (const [index, layout] of layouts.entries()) {
      if (index > start) pending = await storage.get(manifestKey(layout));
      if (cancelled) return;
      if (index >= start && pending) {
        reader = pending.body.pipeThrough(new TextDecoderStream()).pipeThrough(filterNdjsonByPrefix(prefix, take)).getReader();
        pending = null;
        while (!cancelled) {
          const block = await reader.read();
          if (block.done) break;
          yield block.value;
        }
        reader = undefined;
      }
      const root = `${layout.root}/files/`;
      let cursor: string | undefined;
      do {
        if (cancelled) return;
        const page = await storage.list(root + prefix, { cursor });
        cursor = page.cursor;
        for (const key of page.keys) {
          if (cancelled) return;
          const path = key.slice(root.length);
          if (seen.has(path)) continue;
          const head = await storage.head(key);
          if (!head) throw new Error("An extracted file disappeared during listing");
          seen.add(path);
          yield JSON.stringify({ path, size: head.size, contentType: contentTypeOf(path), contentEncoding: head.contentEncoding }) + "\n";
        }
      } while (cursor);
    }
  }

  const entries = blocks();
  return new ReadableStream<string>({
    async pull(controller) {
      try {
        const next = await entries.next();
        if (cancelled) return;
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        await pending?.body.cancel();
        throw error;
      }
    },
    async cancel(reason) {
      cancelled = true;
      await reader?.cancel(reason);
      await entries.return();
      await pending?.body.cancel();
    },
  }).pipeThrough(new TextEncoderStream());
}

/** A zip is listed from its original whenever its manifest is gone, extracted or not. */
function zipSource(layout: Layout): ArchiveSource | null {
  return layout.archiveFormat === "zip" ? archiveSource(layout) : null;
}

async function listingReader(deps: ArchiveDeps, source: ArchiveSource): Promise<ArchiveReader | "unlistable" | null> {
  const opened = await openArchive(deps, source);
  if (opened.ok && await opened.reader.listable()) return opened.reader;
  console.warn(`list-files: ${source.key} is not listable in place (${opened.ok ? "too many replaced entries" : opened.reason})`);
  return opened.ok || (source.index && source.format) ? "unlistable" : null;
}

function followedBy(
  first: ReadableStream<Uint8Array>,
  openNext: () => ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  let reader = first.getReader();
  let opened = false;
  let cancelled = false;
  return new ReadableStream({
    async pull(controller) {
      for (;;) {
        const { done, value } = await reader.read();
        if (cancelled) return;
        if (!done) return controller.enqueue(value);
        if (opened) return controller.close();
        reader = openNext().getReader();
        opened = true;
      }
    },
    async cancel(reason) {
      cancelled = true;
      await reader.cancel(reason);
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

/**
 * `onPath` can exclude a path by returning false. The lines of one chunk go
 * on as one chunk: a chunk per line is most of the cost of a long list.
 */
export function filterNdjsonByPrefix(prefix: string, onPath?: (path: string) => boolean | void): TransformStream<string, string> {
  const passes = (line: string): boolean => {
    if (!line) return false;
    let path: unknown;
    try {
      path = JSON.parse(line).path;
    } catch {
      throw new Error("Invalid file list entry");
    }
    if (typeof path !== "string") throw new Error("Invalid file list entry");
    if (!path.startsWith(prefix)) return false;
    return onPath?.(path) !== false;
  };
  const handOn = (lines: string[], controller: TransformStreamDefaultController<string>) => {
    const passed = lines.filter(prefix || onPath ? passes : Boolean);
    if (passed.length > 0) controller.enqueue(passed.join("\n") + "\n");
  };
  let rest = "";
  return new TransformStream({
    transform(chunk, controller) {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop()!;
      handOn(lines, controller);
    },
    flush(controller) {
      if (!rest) return;
      try {
        fileEntrySchema.parse(JSON.parse(rest));
      } catch {
        throw new Error("Invalid file list entry");
      }
      handOn([rest], controller);
    },
  });
}
