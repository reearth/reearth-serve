import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, mkdtempSync, rmSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { createArchiveCache, openArchive, toArchivePath, type ArchiveReader, type ArchiveSource } from "../../core/archive";
import { FORMATS, checkWithItsProgram, makeArchive, makeLargeTree, makeTree, makeWithDictionary, type Format, type Tree } from "./archives";
import { startStand, type Store } from "./image";

// Its base class needs the Workers runtime.
vi.mock("@cloudflare/containers", () => ({ Container: class {} }));

const GIB = 1024 ** 3;
const SMALL_SECONDS = 120;
const LARGE_SECONDS = 15 * 60;
const GO_MEMORY_LIMIT_MIB = 5 * 1024;
/** That limit, GOMEMLIMIT in the Dockerfile, and one more decoder with the largest dictionary, since a single allocation can pass that limit. */
const LARGEST_PEAK_MIB = GO_MEMORY_LIMIT_MIB + 2.6 * 1024;
/** "on" runs with the settings that ask for an index, as far as the checked out release has them. */
const indexed = process.env.ARCHIVE_SETTINGS === "on";
const settings: Record<string, string> = indexed ? { SERVE_ALL_ARCHIVES_ON_ARRIVAL: "true", SERVE_MISSED_ENTRIES_FROM_ORIGINAL: "true", ACCEPT_MORE_ARCHIVE_FORMATS: "true" } : {};
const REPACKED: Format[] = ["tar.bz2", "tar.xz", "tar.zst", "7z"];

const dir = mkdtempSync(path.join(tmpdir(), "extractor-image-"));
const smallTree = path.join(dir, "small");
let stand: Awaited<ReturnType<typeof startStand>>;
let small: Tree;

const report = (line: string) => {
  process.stdout.write(`${line}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
};

beforeAll(async () => {
  small = makeTree(smallTree);
  stand = await startStand(settings, dir);
  report(`\nInstance: ${stand.limits.cpus} vCPU, ${stand.limits.memoryMiB} MiB. Settings: ${indexed ? "on" : "off"}.\n`);
  report("| Archive | Size | Ended as | Files | Index | Repacked copy | Seconds | Peak MiB, with page cache | Peak MiB, process | Reason |\n|---|---|---|---|---|---|---|---|---|---|");
}, 600_000);

afterAll(async () => {
  await stand?.stop();
  rmSync(dir, { recursive: true, force: true });
}, 60_000);

async function extract(file: string, format: Format, seconds: number, store?: Store) {
  const filename = path.basename(file);
  const assetId = `t${filename.replace(/[^a-z0-9]/g, "")}`;
  const key = `assets/${assetId}/${filename}`;
  const size = statSync(file).size;
  await stand.storage.put(key, Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>, "application/octet-stream", size);
  const run = await stand.extract({ jobId: `job-${assetId}`, assetId, archiveKey: key, archiveFilename: filename, archiveFormat: format as "zip" }, seconds, store);
  const last = run.calls.at(-1)?.body;
  const container = run.calls.filter((c) => c.body.container).at(-1)?.body.container;
  const reason = last?.error?.split("\n")[0] ?? "";
  report(`| ${filename} | ${size} | ${last?.status ?? "no status call"} | ${last?.fileCount ?? ""} | ${container ? "yes" : "no"} | ${container?.pack ? "yes" : "no"} | ${run.seconds.toFixed(1)} | ${run.peakMiB} | ${run.peakProcessMiB} | ${reason.replaceAll("|", "\\|")} |`);
  const told = `\n${run.log.slice(-3000)}`;
  expect(run.outOfMemory, `killed for memory${told}`).toBe(false);
  expect(run.calls.length, `no status call arrived${told}`).toBeGreaterThan(0);
  expect(run.calls.filter((c) => !c.authorized || c.jobId !== `job-${assetId}`)).toEqual([]);
  expect(run.unknownRequests).toEqual([]);
  expect(run.log).toContain(`memory limit of the Go runtime: ${GO_MEMORY_LIMIT_MIB} MiB`);
  return { run, last: last!, container, reason, key, size, root: `assets/${assetId}`, filename };
}

type Extracted = Awaited<ReturnType<typeof extract>>;

async function hashOf(body: ReadableStream<Uint8Array>, encoding: string | undefined): Promise<string> {
  const bytes = Readable.fromWeb(body as never);
  const hash = createHash("sha256");
  for await (const chunk of encoding === "gzip" ? bytes.pipe(createGunzip()) : bytes) hash.update(chunk as Uint8Array);
  return hash.digest("hex");
}

/** The path of each stored file to its content type. */
async function manifestOf({ root }: Extracted): Promise<Map<string, string>> {
  const manifest = await stand.storage.get(`${root}/_archive/_manifest.jsonl`);
  const lines = (await new Response(manifest!.body).text()).trimEnd().split("\n").map((line) => JSON.parse(line) as { path: string; contentType: string });
  return new Map(lines.map(({ path, contentType }) => [path, contentType]));
}

async function expectExtracted(extracted: Extracted, tree: Tree) {
  const { run, last, root } = extracted;
  expect(last, run.log.slice(-3000)).toMatchObject({ status: "completed", fileCount: tree.size });
  expect(run.exitCode).toBe(0);
  expect([...(await manifestOf(extracted)).keys()].sort()).toEqual([...tree.keys()].sort());
  for (const [name, want] of tree) {
    const file = await stand.storage.get(`${root}/files/${name}`);
    expect(file, `${name} is not stored`).not.toBeNull();
    expect([name, await hashOf(file!.body, file!.contentEncoding)]).toEqual([name, want]);
  }
}

function expectMeasuredBelowLimit({ run }: Extracted) {
  // The dictionary alone takes this much.
  expect(run.peakProcessMiB, "the memory of the container was not measured").toBeGreaterThan(1.5 * 1024);
  expect(run.peakProcessMiB).toBeLessThan(LARGEST_PEAK_MIB);
}

/** What the extractor wrote is read with the code that serves it. */
async function openInPlace({ container, key, size, filename, root }: Extracted, format: Format) {
  // The index of a repacked archive describes the copy.
  const repacked = REPACKED.includes(format);
  expect(container).toMatchObject({ index: `${root}/_archive/container.v2`, format: repacked ? "pack" : format });
  expect(container!.pack).toBe(repacked ? `${root}/_archive/pack.v1` : undefined);
  const source = { key, size, filename, format, index: container!.index, pack: container!.pack } as ArchiveSource;
  return open(source);
}

async function open(source: ArchiveSource): Promise<ArchiveReader> {
  const opened = await openArchive({ storage: stand.storage, archives: createArchiveCache() }, source);
  if (!opened.ok) throw new Error(`${source.filename} cannot be read in place: ${opened.reason}`);
  return opened.reader;
}

async function expectReadable(reader: ArchiveReader, tree: Tree) {
  expect(await listed(reader)).toEqual([...tree.keys()].sort());
  for (const [name, want] of tree) {
    const read = await reader.open(toArchivePath(name)!);
    if (!read.ok) throw new Error(`${name}: ${read.reason}`);
    expect([name, await hashOf(read.file.body, read.file.contentEncoding)]).toEqual([name, want]);
  }
}

const listed = async (reader: ArchiveReader) => (await reader.list({ limit: 10_000 })).entries.map((e) => e.path as string).sort();

describe.each(FORMATS)("%s", (format) => {
  test("is extracted, and what is stored is what was archived", { timeout: 300_000 }, async () => {
    const file = path.join(dir, `sample.${format}`);
    makeArchive(format, smallTree, file);
    const extracted = await extract(file, format, SMALL_SECONDS);
    await expectExtracted(extracted, small);
    // Go knows this type from the image's /etc/mime.types only.
    expect((await manifestOf(extracted)).get("a/book.epub")).toBe("application/epub+zip");
    if (!indexed || format === "zip") {
      expect(extracted.container).toBeUndefined();
      expect(await stand.storage.head(`${extracted.root}/_archive/container.v2`)).toBeNull();
      return;
    }
    await expectReadable(await openInPlace(extracted, format), small);
  });
});

function expectFailed({ run, last, reason }: Extracted) {
  expect(last.status, run.log.slice(-3000)).toBe("failed");
  expect(run.exitCode).toBe(1);
  expect(reason).not.toBe("");
}

test.each(["zip", "tar.xz", "7z"] as const)("a %s that was cut off ends as failed", { timeout: 300_000 }, async (format) => {
  const file = path.join(dir, `cut.${format}`);
  makeArchive(format, smallTree, file);
  truncateSync(file, Math.floor(statSync(file).size / 2));
  expectFailed(await extract(file, format, SMALL_SECONDS));
});

test.each([401, 403] as const)("a zip whose storage answers %i to the extractor ends as failed at once, and stays readable in place", { timeout: 300_000 }, async (status) => {
  const file = path.join(dir, `refused-${status}.zip`);
  makeArchive("zip", smallTree, file);
  const before = stand.refusals.length;
  const extracted = await extract(file, "zip", SMALL_SECONDS, stand.refusedBy[status]);
  expectFailed(extracted);
  expect(extracted.reason).toContain(`StatusCode: ${status}`);
  expect(extracted.run.seconds).toBeLessThan(30);
  if (status === 401) {
    const asked = stand.refusals.slice(before);
    report(`\nRequests to the storage that answers 401: ${asked.join(", ")}\n`);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.length).toBeLessThan(10);
  }
  const { key, size, filename } = extracted;
  await expectReadable(await open({ key, size, filename }), small);
});

test.each(["zip", "tar.xz"] as const)("a %s none of whose files can be stored ends as failed, and the next run extracts it", { timeout: 300_000 }, async (format) => {
  const file = path.join(dir, `lost-${format}.${format}`);
  makeArchive(format, smallTree, file);
  const failed = await extract(file, format, SMALL_SECONDS, stand.without(() => true));
  expectFailed(failed);
  expect(failed.reason).toContain("the storage refuses uploads: 20 in a row");
  await expectExtracted(await extract(file, format, SMALL_SECONDS), small);
});

test("a zip one of whose files cannot be stored completes in the fourth run and says so", { timeout: 600_000 }, async () => {
  const file = path.join(dir, "lost-one.zip");
  makeArchive("zip", smallTree, file);
  const [lost] = small.keys();
  const store = stand.without((name) => name === lost);
  // The other uploads end within the retries of this file, about 6 seconds, so its refusal comes last.
  for (let stops = 0; stops < 3; stops++) {
    const stopped = await extract(file, "zip", SMALL_SECONDS, store);
    expectFailed(stopped);
    expect(stopped.reason).toContain("the storage refuses uploads: 1 at the end of this run");
  }
  const { last, reason } = await extract(file, "zip", SMALL_SECONDS, store);
  expect(last).toMatchObject({ status: "completed", totalFiles: small.size, fileCount: small.size - 1, failedFiles: 1 });
  expect(reason).toContain(`1 of ${small.size} entries failed to extract; first: ${lost}`);
});

// More data than the largest dictionary allowed holds, so that a decoder uses all of it. A 7z states
// the size of its data, and no decoder needs a dictionary larger than that.
describe("1.75 GiB of data", () => {
  const largeTree = path.join(dir, "large");
  let large: Tree;
  beforeAll(() => { large = makeLargeTree(largeTree, 1.75 * GIB); }, 300_000);
  afterAll(() => rmSync(largeTree, { recursive: true, force: true }));

  test.each(["tar.xz", "7z"] as const)("a %s that needs more decoder memory than allowed is refused before it takes it", { timeout: 600_000 }, async (format) => {
    const file = path.join(dir, `dictionary-2g.${format}`);
    makeWithDictionary(format, "2 GiB", largeTree, file);
    const extracted = await extract(file, format, SMALL_SECONDS);
    rmSync(file);
    expectFailed(extracted);
    expect(extracted.last.permanent).toBe(true);
    expect(extracted.reason).toContain("MAX_DECODER_MEMORY_BYTES");
    expect(extracted.run.peakProcessMiB).toBeLessThan(512);
    await stand.storage.delete(extracted.key);
  });

  test.each(["tar.xz", "7z"] as const)("a %s with the largest dictionary allowed is extracted within the memory of the instance", { timeout: 2 * LARGE_SECONDS * 1000 }, async (format) => {
    const file = path.join(dir, `dictionary-1-5g.${format}`);
    makeWithDictionary(format, "1.5 GiB", largeTree, file);
    checkWithItsProgram(format, file);
    const extracted = await extract(file, format, LARGE_SECONDS);
    rmSync(file);
    await expectExtracted(extracted, large);
    expectMeasuredBelowLimit(extracted);
    expect(extracted.run.health).toBe(200);
    if (indexed) await expectReadable(await openInPlace(extracted, format), large);
    await Promise.all([`files/a/large.bin`, "_archive/pack.v1"].map((name) => stand.storage.delete(`${extracted.root}/${name}`)));
    await stand.storage.delete(extracted.key);
  });
});

// Each block needs a decoder of its own, with the largest dictionary allowed.
test("a 7z of three blocks with the largest dictionary allowed is extracted within the memory of the instance", { timeout: 2 * LARGE_SECONDS * 1000 }, async () => {
  const tree = path.join(dir, "blocks");
  const files = makeLargeTree(tree, 1.6 * GIB, ["a/1.bin", "a/2.bin", "a/3.bin"]);
  const file = path.join(dir, "three-blocks-1-5g.7z");
  makeWithDictionary("7z", "1.5 GiB", tree, file, files.size);
  checkWithItsProgram("7z", file);
  const extracted = await extract(file, "7z", LARGE_SECONDS);
  await expectExtracted(extracted, files);
  expectMeasuredBelowLimit(extracted);
  if (indexed) expect(await listed(await openInPlace(extracted, "7z"))).toEqual([...files.keys()]);
});
