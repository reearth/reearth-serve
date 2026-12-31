import type { Ask, Reply, Server } from "./server";
import type { RequestType } from "./budgets";
import { filenameHeader } from "../../../shared/filename-header";
import { PAGE_ENTRIES } from "../../../core/archive/index-format";
import { MIB, type World } from "./world";
import { sha256 } from "./server";

export interface Case {
  name: string;
  type: RequestType;
  status: number;
  /** Store reads allowed on top of the budget, one for each page of the archive's index. */
  pages?: number;
  /** What the request must have answered for its counts to mean anything. */
  check?: (reply: Reply) => boolean;
  /** The same request on something small. This one must ask the database for as many statements. */
  small?: string;
  /** Reads back what the request must have changed. */
  after?: () => Promise<boolean>;
  /** Runs before each request and is not measured. */
  prepare?: () => Promise<Ask>;
  ask?: Ask;
  /** Moves too many bytes to run with the others. Runs with `--memory`, or when `cpu.ts` or `profile.ts` names it. */
  heavy?: true;
  /** Start without the archives held in memory, or without anything a new process or isolate lacks. */
  cold?: "archives" | "process";
}

const JSON_TYPE = { "Content-Type": "application/json" };

export function casesOf(server: Server, w: World): Case[] {
  const file = (id: string, rest: string, headers: Record<string, string> = {}): Ask => ({ path: `/files/${id}/${rest}`, headers });
  const api = (path: string, headers: Record<string, string> = w.alice): Ask => ({ path: `/api/v1${path}`, headers });
  const bytes = (n: number) => (reply: Reply) => reply.bytes === n;
  const holds = (text: string) => (reply: Reply) => reply.body.toString().includes(text);
  const entries = (n: number) => (reply: Reply) => reply.lines === n;
  const listed = (key: string, n: number) => (reply: Reply) => (JSON.parse(reply.body.toString()) as Record<string, unknown[]>)[key].length === n;
  const etag = async (ask: Ask): Promise<Ask> => {
    const { headers } = await server.send(ask.headers ? { ...ask, headers: { ...ask.headers, Range: "bytes=0-0" } } : ask);
    return { ...ask, headers: { ...ask.headers, "If-None-Match": headers.etag! } };
  };

  const cases: Case[] = [
    { name: "health", type: "health", ask: { path: "/api/v1/health" }, status: 200 },

    { name: "file 1 KiB", type: "file", ask: file(w.file1k, "a.bin"), status: 200, check: bytes(1024) },
    { name: "file 1 MiB", type: "file", ask: file(w.file1m, "b.bin"), status: 200, check: bytes(MIB) },
    { name: "file, 1 MiB range of the largest", type: "file", ask: file(w.huge, "huge.bin", { Range: `bytes=${8 * MIB}-${9 * MIB - 1}` }), status: 206, check: bytes(MIB) },
    { name: "whole largest file", type: "file", heavy: true, ask: file(w.huge, "huge.bin"), status: 200, check: bytes(w.hugeSize) },
    { name: "file, asset with versions", type: "file", ask: file(w.versioned, "v.bin"), status: 200, check: bytes(1024) },
    { name: "file by version ID", type: "file", ask: file(w.version, "v.bin"), status: 200, check: bytes(1024) },
    { name: "file stored gzip, sent as stored", type: "file", ask: file(w.gzipped, "t.txt", { "Accept-Encoding": "gzip" }), status: 200, check: (r) => r.headers["content-encoding"] === "gzip" },
    { name: "file stored gzip, client without gzip", type: "file", ask: file(w.gzipped, "t.txt"), status: 200,
      // The edge asks a Worker for gzip whatever the client accepts, and decodes it itself.
      check: server.runtime === "node" ? bytes(65536) : undefined },
    { name: "extracted entry", type: "file", ask: file(w.extracted.small.id, "tiles/000001.bin"), status: 200, check: bytes(64) },
    { name: "extracted entry, large archive", type: "file", ask: file(w.extracted.large.id, "tiles/000001.bin"), status: 200, check: bytes(64) },
    { name: "file on its site host", type: "file", ask: { path: "/a.bin", host: `${w.file1k}.localhost:${server.port}` }, status: 200, check: bytes(1024) },

    { name: "entry on a named site host", type: "file", ask: { path: "/tiles/000001.bin", host: `named.localhost:${server.port}` }, status: 200, check: bytes(64) },

    { name: "304, 1 KiB", type: "file-not-modified", prepare: () => etag(file(w.file1k, "a.bin")), status: 304 },
    { name: "304, largest", type: "file-not-modified", prepare: () => etag(file(w.huge, "huge.bin", {})), status: 304 },

    { name: "restricted, token", type: "file-restricted", ask: file(w.restricted, `r.bin?serve_token=${w.deliveryToken}`), status: 200, check: bytes(1024) },
    { name: "restricted, member", type: "file-restricted", ask: file(w.restricted, "r.bin", w.alice), status: 200, check: bytes(1024) },

    { name: "zip entry of 100, held index", type: "zip-entry", ask: file(w.zips.small.id, "tiles/000001.bin"), status: 200, check: bytes(64) },
    { name: "zip entry of many, held index", type: "zip-entry", ask: file(w.zips.large.id, "tiles/000001.bin"), status: 200, check: bytes(64) },
    { name: "zip entry of 100, cold", type: "zip-entry-first", ask: file(w.zips.small.id, "tiles/000001.bin"), cold: "archives", status: 200, check: bytes(64) },
    { name: "zip entry of many, cold", type: "zip-entry-first", ask: file(w.zips.large.id, "tiles/000001.bin"), cold: "archives", status: 200, check: bytes(64) },
    { name: "zip entry of 100, no index, held", type: "zip-entry", ask: file(w.unindexed.small.id, "tiles/000001.bin"), status: 200, check: bytes(64) },
    { name: "zip entry of 100, no index, cold", type: "zip-entry-first", ask: file(w.unindexed.small.id, "tiles/000001.bin"), cold: "archives", status: 200, check: bytes(64) },
    { name: "zip entry of many, no index, cold", type: "zip-entry-first", ask: file(w.unindexed.large.id, "tiles/000001.bin"), cold: "archives", status: 200, check: bytes(64) },

    { name: "no such asset", type: "refused", ask: file("ffffffffffffffff", "a.bin"), status: 404 },
    { name: "restricted, no proof", type: "refused", ask: file(w.restricted, "r.bin"), status: 401 },
    { name: "restricted, not a member", type: "refused", ask: file(w.restricted, "r.bin", w.mallory), status: 404 },
    { name: "no such entry, zip", type: "refused", ask: file(w.zips.small.id, "none.bin"), status: 404 },
    { name: "no such entry, extracted", type: "refused-entry", ask: file(w.extracted.small.id, "none.bin"), status: 404 },
    { name: "API asset, not a member", type: "refused", ask: api(`/assets/${w.file1k}`, w.mallory), status: 404 },
    { name: "API asset, no caller", type: "refused", ask: api(`/assets/${w.file1k}`, {}), status: 404 },
    { name: "API bad token", type: "refused", ask: api(`/assets/${w.file1k}`, { Authorization: "Bearer x.y.z" }), status: 401 },

    { name: "GET asset", type: "api-one", ask: api(`/assets/${w.file1k}`), status: 200, check: holds(w.file1k) },
    { name: "GET asset, new process", type: "api-one", ask: api(`/assets/${w.file1k}`), cold: "process", status: 200, check: holds(w.file1k) },
    { name: "GET asset with versions", type: "api-one", ask: api(`/assets/${w.versioned}`), status: 200, check: holds('"versionCount":') },
    { name: "GET project", type: "api-one", ask: api(`/projects/${w.files}`), status: 200, check: holds(w.files) },
    { name: "GET workspace", type: "api-one", ask: api(`/workspaces/${w.workspace}`), status: 200, check: holds(w.workspace) },
    { name: "GET me, 30 workspaces", type: "api-one", small: "GET me", ask: api("/me", w.bob), status: 200, check: listed("workspaces", 30) },
    { name: "GET me", type: "api-one", ask: api("/me"), status: 200, check: holds('"sub":"alice"') },

    { name: "list assets, project of 10", type: "api-list", ask: api(`/assets?limit=100&projectId=${w.small}`), status: 200, check: listed("assets", 10) },
    { name: "list assets, project of many", type: "api-list", small: "list assets, project of 10", ask: api(`/assets?limit=100&projectId=${w.big}`), status: 200, check: listed("assets", 100) },
    { name: "list assets, workspace of many", type: "api-list", ask: api(`/assets?limit=100&workspaceId=${w.manyWorkspace}`), status: 200, check: listed("assets", 100) },
    { name: "list assets, all visible", type: "api-list", ask: api("/assets?limit=100"), status: 200, check: listed("assets", 100) },
    { name: "list assets, session of many", type: "api-list", ask: api("/assets?limit=100", { "X-Session-Id": w.session }), status: 200, check: listed("assets", 100) },
    { name: "list assets, visible from 30 workspaces", type: "api-list", small: "list assets, all visible", ask: api("/assets?limit=100", w.bob), status: 200, check: listed("assets", 30) },
    { name: "list projects, 30 workspaces", type: "api-list", small: "list projects", ask: api("/projects", w.bob), status: 200, check: listed("projects", 30) },
    { name: "list projects", type: "api-list", ask: api("/projects"), status: 200, check: listed("projects", 3) },
    { name: "list jobs", type: "api-list", ask: api(`/jobs?projectId=${w.files}`), status: 200, check: holds('"jobs":[{') },
    { name: "list versions of an asset", type: "api-list", ask: api(`/assets/${w.versioned}/versions`), status: 200, check: holds('"versions":[{') },
    { name: "list versions, 200", type: "api-list", small: "list versions of an asset", ask: api(`/assets/${w.manyVersions}/versions?limit=100`), status: 200, check: listed("versions", 100) },

    { name: "file list, extracted 100", type: "file-list", ask: api(`/assets/${w.extracted.small.id}/files`), status: 200, check: entries(100) },
    { name: "file list, extracted many", type: "file-list", small: "file list, extracted 100", ask: api(`/assets/${w.extracted.large.id}/files`), status: 200, check: entries(w.extracted.large.entries) },
    { name: "file list, zip of 100, cold", type: "file-list", ask: api(`/assets/${w.zips.small.id}/files`), cold: "archives", status: 200, check: entries(100) },
    { name: "file list, zip of many, cold", type: "file-list", small: "file list, zip of 100, cold", pages: Math.ceil(w.zips.large.entries / PAGE_ENTRIES), ask: api(`/assets/${w.zips.large.id}/files`), cold: "archives", status: 200, check: entries(w.zips.large.entries) },
    { name: "file list, zip of many, no index, cold", type: "file-list", ask: api(`/assets/${w.unindexed.large.id}/files`), cold: "archives", status: 200, check: entries(w.unindexed.large.entries) },
  ];

  const project = { ...w.alice, "X-Project-Id": w.files };
  const send = (name: string, body: Uint8Array, headers: Record<string, string>): Ask => ({ method: "POST", path: "/api/v1/assets", headers: { ...filenameHeader(name), "Content-Type": "application/octet-stream", ...headers }, body });
  let salt = 0;
  let doomed = "";
  const fresh = (n: number) => {
    const body = new Uint8Array(n);
    new DataView(body.buffer).setUint32(0, ++salt);
    return body;
  };
  const start = (extra: Record<string, unknown> = {}): Ask => ({
    method: "POST", path: "/api/v1/assets/uploads", headers: { ...project, ...JSON_TYPE },
    body: JSON.stringify({ filename: "d.bin", size: 1024, contentType: "application/octet-stream", contentEncoding: "identity", ...(!extra.partCount && { sha256: sha256(new Uint8Array(1024)) }), ...extra }),
  });
  /** Starts a direct upload and puts its object where the presigned URL would. */
  const started = async (size: number, extra: Record<string, unknown> = {}): Promise<Ask> => {
    const session = await w.json<{ uploadId: string; url?: string; parts?: { url: string }[] }>(start({ size, ...extra }));
    const target = new URL(session.url ?? session.parts![0].url);
    const key = decodeURIComponent(target.pathname.split("/").slice(2).join("/"));
    if (session.url) await server.put(key, new Uint8Array(size));
    const parts = session.parts?.map((_, i) => ({ partNumber: i + 1, etag: '"part"' }));
    return {
      method: "POST", path: `/api/v1/assets/uploads/${session.uploadId}/complete`,
      headers: { ...w.alice, ...(parts && JSON_TYPE) }, body: parts && JSON.stringify({ parts }),
    };
  };
  const change = (id: string, body: unknown): Ask => ({ method: "PATCH", path: `/api/v1/assets/${id}`, headers: { ...w.alice, ...JSON_TYPE }, body: JSON.stringify(body) });

  cases.push(
    { name: "upload 1 KiB, project", type: "upload", prepare: async () => send("u.bin", fresh(1024), project), status: 201, check: holds('"id":"') },
    { name: "upload 1 MiB, project", type: "upload", prepare: async () => send("u.bin", fresh(MIB), project), status: 201, check: holds('"id":"') },
    { name: "upload 8 MiB, project", type: "upload", heavy: true, prepare: async () => send("u.bin", fresh(8 * MIB), project), status: 201, check: holds('"id":"') },
    { name: "upload 64 MiB, project", type: "upload", heavy: true, prepare: async () => send("u.bin", fresh(64 * MIB), project), status: 201, check: holds('"id":"') },
    { name: "upload 1 KiB, declared hash", type: "upload", prepare: async () => { const b = fresh(1024); return send("u.bin", b, { ...project, "X-Content-SHA256": sha256(b) }); }, status: 201, check: holds('"id":"') },
    { name: "upload 1 KiB, new session", type: "upload-new-session", prepare: async () => send("u.bin", fresh(1024), {}), status: 201, check: holds('"id":"') },
    { name: "upload 1 KiB, known session", type: "upload", prepare: async () => send("u.bin", fresh(1024), { "X-Session-Id": w.session }), status: 201, check: holds('"id":"') },
    { name: "upload new version", type: "upload", prepare: async () => ({ ...send("v.bin", fresh(1024), w.alice), path: `/api/v1/assets/${w.versioned}` }), status: 201, check: holds('"id":"') },
    { name: "upload new version, after 200", type: "upload", small: "upload new version", prepare: async () => ({ ...send("v.bin", fresh(1024), w.alice), path: `/api/v1/assets/${w.manyVersions}` }), status: 201, check: holds('"id":"') },

    { name: "start direct upload, new session", type: "upload-start-new-session", ask: { ...start(), headers: JSON_TYPE }, status: 201 },
    { name: "start direct upload", type: "upload-start", ask: start(), status: 201 },
    { name: "start direct upload, 100 parts", type: "upload-start", ask: start({ size: 1024 * MIB, partCount: 100 }), status: 201 },

    { name: "complete direct upload", type: "upload-complete", prepare: () => started(1024), status: 201 },
    { name: "complete direct upload, 3 parts", type: "upload-complete", prepare: () => started(1024, { partCount: 3 }), status: 201 },

    { name: "PATCH description", type: "change", prepare: async () => change(await w.spare(), { description: "x" }), status: 200, check: holds('"description":"x"') },
    { name: "PATCH access", type: "change", prepare: async () => change(await w.spare(), { access: "restricted" }), status: 200, check: holds('"access":"restricted"') },
    { name: "DELETE asset", type: "change", prepare: async () => ({ method: "DELETE", path: `/api/v1/assets/${await w.spare()}`, headers: w.alice }), status: 204 },
    { name: "DELETE archive with 40 files", type: "change", small: "DELETE asset", status: 204,
      prepare: async () => { doomed = await w.spareArchive(); return { method: "DELETE", path: `/api/v1/assets/${doomed}`, headers: w.alice }; },
      after: async () => (await server.stored(`assets/${doomed}/`)) === 0 },
    { name: "scheduled run, nothing expired", type: "scheduled", ask: { method: "POST", path: "/internal/cron", headers: { Authorization: "Bearer budgets-internal" } }, status: 200 },
    {
      name: "scheduled run, 1,000 expired", type: "scheduled", status: 200,
      // One run removes a hundred, so that it stays within the calls a Worker may make.
      after: async () => (await w.expired()) === 900,
      prepare: async () => { await w.expire(1000); return { method: "POST", path: "/internal/cron", headers: { Authorization: "Bearer budgets-internal" } }; },
    },
  );
  return cases;
}
