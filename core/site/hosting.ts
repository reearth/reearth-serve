/**
 * Reading `_headers` and `_redirects` out of an archive (ADR-013 C3).
 *
 * **Who parses, and when.** The Worker does: from the original when the upload
 * of a zip is finalised, and from the extracted files when an extraction job
 * reports `completed`. The Go container does not. The container streams entries
 * and must keep doing exactly that (ADR-011); teaching it a second file format
 * would put parsing, limits and a denylist in the one process that has no
 * business knowing what a header means. The two files are small and named in
 * advance, so reading them is a few bounded `get`s. A zip whose row has neither
 * `container` nor `hosting`, such as one uploaded before the first of these
 * existed, has them read on each request until it is extracted.
 *
 * The parsed result is stored as system metadata — on the version when the job
 * names one, on the asset when it does not (a first upload creates no version
 * row). An extracted archive whose row has no `hosting` has no
 * rules, except where `hostingFor` lets the asset's stand in.
 */

import { createSingleFlight, openArchive, toArchivePath, type ArchiveCache, type ArchiveDeps, type ArchiveReader, type ArchiveSource } from "../archive";
import { decompressStream } from "../asset/compression";
import type { AssetVersion, StoredFile } from "../asset/model";
import type { FileStorage } from "../asset/repository";
import { mayShareAssetPrefix } from "../asset/usecase/resolve-version";
import {
  boundHosting,
  HEADERS_FILE,
  MAX_CONTROL_FILE_BYTES,
  parseHeaders,
  parseRedirects,
  REDIRECTS_FILE,
  type SiteHosting,
} from "./rules";

export { HEADERS_FILE, isControlFile, REDIRECTS_FILE } from "./rules";

/**
 * Where the completed extraction wrote an entry: under the version for a
 * version's job, under the asset otherwise, and never both (ADR-005).
 */
function candidateKeys(assetId: string, versionId: string | undefined, name: string): string[] {
  return [versionId ? `assets/${assetId}/v/${versionId}/files/${name}` : `assets/${assetId}/files/${name}`];
}

type ControlFile = { kind: "text"; text: string } | { kind: "tooLarge" } | { kind: "missing" };

async function readControlFile(
  storage: FileStorage,
  keys: string[],
): Promise<ControlFile> {
  for (const key of keys) {
    const file = await storage.get(key);
    if (file) return controlFileText(file);
  }
  return { kind: "missing" };
}

async function controlFileText(file: StoredFile): Promise<ControlFile> {
  // The stored size bounds the read before a byte is decoded: a 2 GB file
  // named `_headers` must not be pulled into the Worker to be rejected.
  if (file.size > MAX_CONTROL_FILE_BYTES) {
    await file.body.cancel().catch(() => {});
    return { kind: "tooLarge" };
  }
  // The decoded size is bounded as well: a few compressed bytes can stand for many.
  const body = file.contentEncoding === "gzip" ? decompressStream(file.body) : file.body;
  const text = await textUpTo(body, MAX_CONTROL_FILE_BYTES);
  return text === null ? { kind: "tooLarge" } : { kind: "text", text };
}

async function textUpTo(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<string | null> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * Read and parse both control files for one extracted archive.
 *
 * Returns `null` when neither file is present, which is the common case and
 * the one that must leave no trace on the row.
 */
export async function readSiteHosting(
  storage: FileStorage,
  opts: { assetId: string; versionId?: string },
): Promise<SiteHosting | null> {
  return parseControlFiles(
    (name) => readControlFile(storage, candidateKeys(opts.assetId, opts.versionId, name)),
  );
}

const RULES_HELD = 32;
const RULES_SILENCE_MS = 2_000;

type RulesRead = { hosting: SiteHosting | null } | "changed";

/** The rules read last, "none" included. Requests that want the same ones share a read. */
function createRulesCache() {
  const held = new Map<string, RulesRead>();
  const flights = createSingleFlight<string, RulesRead>(RULES_SILENCE_MS);
  const known = (version: string) => {
    const hit = held.get(version);
    if (!hit) return null;
    held.delete(version);
    held.set(version, hit);
    return hit;
  };
  const keep = (version: string, read: RulesRead) => {
    if (read === "changed") return;
    held.set(version, read);
    for (const oldest of held.keys()) {
      if (held.size <= RULES_HELD) break;
      held.delete(oldest);
    }
  };
  return (version: string, work: () => Promise<RulesRead>) =>
    flights.run(version, { known: () => known(version), work, keep: (read) => keep(version, read) });
}

const rulesCaches = new WeakMap<ArchiveCache, ReturnType<typeof createRulesCache>>();

/**
 * The rules inside an archive that is read in place. Each site request needs
 * them, and in a tar.gz without an index each read of one starts at its front.
 */
export async function readSiteHostingInPlace(deps: ArchiveDeps, source: ArchiveSource): Promise<SiteHosting | null> {
  const { archives } = deps;
  const owner = archives.shared ?? archives;
  const cached = rulesCaches.get(owner) ?? createRulesCache();
  rulesCaches.set(owner, cached);
  // Requests share these reads, so they must not end with the client of one.
  const shared = { archives, storage: archives.storage ?? deps.storage };
  for (let attempt = 0; attempt < 2; attempt++) {
    const opened = await openArchive(shared, source);
    if (!opened.ok) return null;
    const { reader } = opened;
    const read = () => readRules(reader);
    const rules = await (reader.etag ? cached(JSON.stringify([source.key, source.filename, reader.etag]), read) : read());
    if (rules !== "changed") return rules.hosting;
  }
  return null;
}

async function readRules(reader: ArchiveReader): Promise<RulesRead> {
  let changed = false;
  const hosting = await parseControlFiles(async (name) => {
    const file = await readInPlace(reader, name);
    if (file !== "changed") return file;
    changed = true;
    return { kind: "missing" };
  });
  return changed ? "changed" : { hosting };
}

async function readInPlace(reader: ArchiveReader, name: string): Promise<ControlFile | "changed"> {
  const path = toArchivePath(name);
  const entry = path && (await reader.stat(path));
  if (!path || !entry) return { kind: "missing" };
  if (entry.size > MAX_CONTROL_FILE_BYTES) return { kind: "tooLarge" };
  const read = await reader.open(path);
  if (read.ok) return controlFileText(read.file);
  return read.reason === "changed" ? "changed" : { kind: "missing" };
}

async function parseControlFiles(read: (name: string) => Promise<ControlFile>): Promise<SiteHosting | null> {
  const [headersFile, redirectsFile] = await Promise.all([read(HEADERS_FILE), read(REDIRECTS_FILE)]);

  if (headersFile.kind === "missing" && redirectsFile.kind === "missing") return null;

  const warnings: string[] = [];
  let headers: SiteHosting["headers"] = [];
  let redirects: SiteHosting["redirects"] = [];

  if (headersFile.kind === "tooLarge") {
    warnings.push(`_headers ignored: the file is larger than ${MAX_CONTROL_FILE_BYTES} bytes`);
  } else if (headersFile.kind === "text") {
    const parsed = parseHeaders(headersFile.text);
    headers = parsed.rules;
    warnings.push(...parsed.warnings);
  }

  if (redirectsFile.kind === "tooLarge") {
    warnings.push(`_redirects ignored: the file is larger than ${MAX_CONTROL_FILE_BYTES} bytes`);
  } else if (redirectsFile.kind === "text") {
    const parsed = parseRedirects(redirectsFile.text);
    redirects = parsed.rules;
    warnings.push(...parsed.warnings);
  }

  return boundHosting({ headers, redirects, warnings });
}

/** Where a freshly parsed rule set belongs. */
export type HostingPlacement =
  | { on: "asset"; hosting: SiteHosting }
  | { on: "version"; versionId: string; hosting: SiteHosting }
  | null;

/**
 * The completion hook: one function, called from the internal job-status
 * route, which is the only place a job becomes `completed` (the Node runtime's
 * only launcher is `none`, and the cleanup cron can only fail a job).
 *
 * It answers *where* the rules go rather than writing them, so the asset-row
 * case can ride the same atomic write as the status mirror (ADR-012 §3) and
 * the version case can follow it immediately. Anything that goes wrong here is
 * logged and swallowed: a site whose `_redirects` could not be read is a site
 * without redirects, not a failed extraction.
 */
export async function hostingOnExtractionComplete(
  storage: FileStorage,
  job: { assetId: string; versionId?: string },
  asset: { type?: string } | null,
): Promise<HostingPlacement> {
  if (!asset || asset.type !== "archive") return null;
  try {
    const hosting = await readSiteHosting(storage, {
      assetId: job.assetId,
      versionId: job.versionId,
    });
    if (!hosting) return null;
    return job.versionId
      ? { on: "version", versionId: job.versionId, hosting }
      : { on: "asset", hosting };
  } catch (e) {
    console.error(`Failed to read site hosting rules for ${job.assetId}:`, e);
    return null;
  }
}

/**
 * The rules in force for one delivered request.
 *
 * The version's rules, or the asset's where `mayShareAssetPrefix` lets its
 * files stand in too, so an upload's rules never outlive its files. A preview
 * host resolves to a version before it reaches here, so `v3--name` gets version
 * 3's rules for free.
 */
export function hostingFor(
  asset: { hosting?: SiteHosting },
  version: Pick<AssetVersion, "version" | "hosting" | "type" | "status" | "createdAt"> | null,
): SiteHosting | null {
  if (version && !mayShareAssetPrefix(version)) return version.hosting ?? null;
  return version?.hosting ?? asset.hosting ?? null;
}
