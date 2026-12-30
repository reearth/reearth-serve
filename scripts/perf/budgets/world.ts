/** The data the requests run against: one small and one large case of everything a request could grow with. */
import { gzipSync } from "node:zlib";
import { filenameHeader } from "../../../shared/filename-header";
import { writeZip } from "../../../adapters/memory/zip";
import type { Ask, Reply, Server } from "./server";

const KIB = 1024;
export const MIB = 1024 * KIB;
export const GIB = 1024 * MIB;
const DAY = 24 * 60 * 60 * 1000;

export interface Zip { id: string; entries: number }

export type World = Awaited<ReturnType<typeof buildWorld>>;

export async function buildWorld(server: Server, { large, entries }: { large: boolean; entries?: number }) {
  const many = large ? 10_000 : 1_000;
  // Large enough that the archive's directory does not fit in one read from its end, so it gets an index.
  const manyEntries = entries ?? (large ? 100_000 : 20_000);
  const tokens = { alice: `Bearer ${await server.token("alice")}`, mallory: `Bearer ${await server.token("mallory")}` };
  const alice = { Authorization: tokens.alice };

  const json = async <T>(ask: Ask): Promise<T> => {
    const reply = await server.send({ method: "POST", ...ask, headers: { "Content-Type": "application/json", ...ask.headers } });
    if (reply.status >= 300) throw new Error(`${ask.path}: ${reply.status} ${reply.body.toString().slice(0, 300)}`);
    return JSON.parse(reply.body.toString()) as T;
  };
  const post = <T>(path: string, body: unknown) => json<T>({ path, headers: alice, body: JSON.stringify(body) });

  const newWorkspace = async (name: string) => {
    if (!server.directory) return (await post<{ workspace: { id: string } }>("/api/v1/workspaces", { name })).workspace.id;
    server.directory.set(name, ["alice"]);
    return name;
  };
  const workspace = await newWorkspace("budgets");
  const manyWorkspace = await newWorkspace("many");
  const project = (name: string, workspaceId: string) =>
    post<{ project: { id: string } }>("/api/v1/projects", { name, workspaceId }).then((r) => r.project.id);
  const files = await project("files", workspace);
  const small = await project("small", workspace);
  const big = await project("big", manyWorkspace);

  const upload = async (name: string, body: Uint8Array, { type = "application/octet-stream", projectId = files as string | null, headers = {} as Record<string, string>, to = "" } = {}): Promise<string> => {
    const owner: Record<string, string> = projectId ? { ...alice, "X-Project-Id": projectId } : {};
    const result = await json<{ asset?: { id: string }; id?: string }>({
      path: `/api/v1/assets${to}`, headers: { ...owner, ...filenameHeader(name), "Content-Type": type, ...headers }, body,
    });
    return (result.asset?.id ?? result.id)!;
  };
  const patch = (id: string, body: unknown) => json({ method: "PATCH", path: `/api/v1/assets/${id}`, headers: alice, body: JSON.stringify(body) });

  const text = Buffer.from("plain text that compresses well\n".repeat(2 * KIB));
  const file1k = await upload("a.bin", new Uint8Array(KIB));
  const file1m = await upload("b.bin", new Uint8Array(MIB));
  const gzipped = await upload("t.txt", gzipSync(text), { type: "text/plain", headers: { "Content-Encoding": "gzip", "X-Original-Size": String(text.byteLength) } });
  const versioned = await upload("v.bin", new Uint8Array(KIB));
  await upload("v.bin", new Uint8Array(KIB), { to: `/${versioned}` });
  const [[{ id: version }]] = await server.sql({ sql: "SELECT id FROM asset_versions WHERE asset_id = ? ORDER BY version DESC LIMIT 1", args: [versioned] });

  /** Stands in for an upload of that size: the row says so, and the store has that many bytes. */
  const huge = await upload("huge.bin", new Uint8Array(KIB + 1));
  const [[row]] = await server.sql({ sql: "SELECT blob_key FROM assets WHERE id = ?", args: [huge] });
  await server.put((row.blob_key as string | null) ?? `assets/${huge}/huge.bin`, large ? GIB : 16 * MIB);
  await server.sql({ sql: "UPDATE assets SET size = ?, store_etag = NULL, sha256 = NULL, integrity = NULL WHERE id = ?", args: [large ? GIB : 16 * MIB, huge] });

  const restricted = await upload("r.bin", new Uint8Array(KIB));
  await patch(restricted, { access: "restricted" });
  const { token } = await post<{ token: string }>(`/api/v1/assets/${restricted}/signed-urls`, {});

  const zipOf = async (entries: number): Promise<Zip> => {
    const data = new Uint8Array(64).map((_, i) => i);
    const bytes = writeZip([
      ...Array.from({ length: entries - 1 }, (_, i) => ({ name: `tiles/${String(i).padStart(6, "0")}.bin`, data })),
      { name: "index.html", data: Buffer.from("<!doctype html>") },
    ]);
    return { id: await upload(`z${entries}.zip`, bytes, { type: "application/zip" }), entries };
  };
  const zips = { small: await zipOf(100), large: await zipOf(manyEntries) };
  const [[indexed]] = await server.sql({ sql: "SELECT id FROM assets WHERE id = ? AND json_extract(meta, '$.container') IS NOT NULL", args: [zips.large.id] });
  if (!indexed) throw new Error(`the archive of ${manyEntries} entries has no index`);
  /** The same archives, as they are when nothing has written an index for them. */
  const unindexed = { small: await zipOf(101), large: await zipOf(manyEntries - 1) };
  for (const zip of Object.values(unindexed)) {
    await server.sql({ sql: "UPDATE assets SET meta = json_remove(meta, '$.container') WHERE id = ?", args: [zip.id] });
  }
  const extractedOf = async (entries: number): Promise<Zip> => {
    const { id } = await zipOf(entries + 2);
    const lines = Array.from({ length: entries }, (_, i) => JSON.stringify({ path: `tiles/${String(i).padStart(6, "0")}.bin`, size: 64, contentType: "application/octet-stream" }));
    await server.put(`assets/${id}/_archive/_manifest.jsonl`, Buffer.from(`${lines.join("\n")}\n`), "application/x-ndjson");
    await server.put(`assets/${id}/files/tiles/000001.bin`, new Uint8Array(64));
    await server.sql({ sql: `UPDATE assets SET status = 'ready', meta = json_remove(json_set(meta, '$.fileCount', ${entries}), '$.container') WHERE id = ?`, args: [id] });
    return { id, entries };
  };
  const extracted = { small: await extractedOf(100), large: await extractedOf(manyEntries) };

  const session = (await server.send({ method: "POST", path: "/api/v1/assets", headers: { "X-Filename": "first.txt" }, body: "first" })).headers["x-session-id"] as string;
  await fillAssets(server, file1k, { project_id: small, session_id: null }, 10);
  await fillAssets(server, file1k, { project_id: big, session_id: null }, many);
  await fillAssets(server, file1k, { project_id: null, session_id: session }, many);
  await fillRows(server, "asset_versions", version as string, { asset_id: "'0000000000000001'", version: "seq.n" }, 200);

  /** Bob belongs to 30 workspaces, with one project and one asset in each. */
  const joined = Array.from({ length: 30 }, (_, i) => `joined-${i}`);
  for (const id of joined) {
    if (server.directory) server.directory.set(id, ["bob"]);
    else {
      await server.sql(
        { sql: "INSERT INTO workspaces (id, name, created_at, updated_at) VALUES (?, ?, 0, 0)", args: [id, id] },
        { sql: "INSERT INTO members (workspace_id, user_id, role, created_at, updated_at) VALUES (?, 'bob', 'editor', 0, 0)", args: [id] },
      );
    }
    await server.sql({ sql: "INSERT INTO projects (id, name, owner_id, workspace_id, created_at, updated_at) VALUES (?, ?, 'bob', ?, 0, 0)", args: [`p-${id}`, id, id] });
    await fillAssets(server, file1k, { project_id: `p-${id}`, session_id: null }, 1);
  }

  await server.sql({
    sql: "INSERT INTO site_hosts (hostname, asset_id, project_id, kind, verified_at, created_at) VALUES (?, ?, ?, 'name', 0, 0)",
    args: [`named.localhost:${server.port}`, zips.small.id, files],
  });

  /** A project asset of its own for a request that changes or removes it. */
  const spare = () => upload("spare.bin", new Uint8Array(KIB));

  /** An archive with 40 extracted files, to be removed. */
  const spareArchive = async () => {
    const { id } = await zipOf(100);
    await server.sql({ sql: "UPDATE assets SET status = 'ready', meta = json_set(meta, '$.fileCount', 40) WHERE id = ?", args: [id] });
    for (let i = 0; i < 40; i++) await server.put(`assets/${id}/files/${i}.bin`, new Uint8Array(8));
    return id;
  };
  const expired = async () => Number((await server.sql({ sql: "SELECT COUNT(*) n FROM assets WHERE expires_at = 1" }))[0][0].n);
  /** Assets whose time is up, for the scheduled run. */
  const expire = async (count: number) => {
    const n = await expired();
    if (n >= count) return;
    await fillRows(server, "assets", file1k, { project_id: "NULL", session_id: "'expired'", expires_at: "1" }, count - n);
  };

  return {
    alice, bob: { Authorization: `Bearer ${await server.token("bob")}` }, spareArchive, expire, expired, mallory: { Authorization: tokens.mallory }, workspace, manyWorkspace, files, small, big, session,
    file1k, file1m, gzipped, versioned, version: version as string, huge, hugeSize: large ? GIB : 16 * MIB,
    restricted, deliveryToken: token, zips, unindexed, extracted, spare, upload, json, manyVersions: "0000000000000001",
  };
}

let filled = 0;

async function fillAssets(server: Server, template: string, owner: Record<"project_id" | "session_id", string | null>, count: number): Promise<void> {
  const literal = (value: string | null) => (value === null ? "NULL" : `'${value}'`);
  await fillRows(server, "assets", template, { project_id: literal(owner.project_id), session_id: literal(owner.session_id) }, count);
}

/** Copies one row `count` times, a second apart, with new IDs. */
async function fillRows(server: Server, table: string, template: string, over: Record<string, string>, count: number): Promise<void> {
  const [[row]] = await server.sql({ sql: `SELECT * FROM ${table} WHERE id = ?`, args: [template] });
  const columns = Object.keys(row);
  const values = columns.map((column) => {
    if (column === "id") return `printf('%016x', seq.n + ${filled})`;
    if (column === "created_at") return `t.created_at - ${DAY} + (seq.n * 7919 % 86400) * 1000`;
    if (column === "blob_key") return "NULL";
    return over[column] ?? `t.${column}`;
  });
  await server.sql({
    sql: `INSERT INTO ${table} (${columns.join(", ")})
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ${count})
      SELECT ${values.join(", ")} FROM ${table} t, seq WHERE t.id = ?`,
    args: [template],
  });
  filled += count;
}

export type { Reply };
