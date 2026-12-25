import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { storeCredentials } from "../memory/service-fixture";
import { fixture } from "../memory/fixture";
import { BUCKET, bodyOf, k, meta, MOUNT, written } from "../memory/mount-fixture";
import { createSqliteClient } from "../memory/sqlite-node";
import { upstreamServer, type UpstreamServer } from "../memory/upstream-fixture";
import type { CredentialId, BucketName } from "../../core/compat/model";
import { IMPORT_COST, runImports } from "../../core/compat/import";
import { HOLD_STALE_MS, objectLayer } from "../../core/compat/layer";
import { SubrequestBudget } from "../../core/cleanup/usecase";
import { SqlBlobRefStore } from "./blob-refs";
import { SqlCompatStore } from "./compat";
import { SqlSiteHostStore } from "./site-hosts";
import { SqlCleanupPendingStore, SqlMetadataStore, SqlProjectStore, SqlVersionStore } from "./stores";
import { SqlAtomicWrites } from "./writes";

const media = BUCKET as BucketName;
const FILE = "assets/aa/bb/report.pdf";
let server: UpstreamServer;
beforeAll(async () => { server = await upstreamServer(); });
afterAll(() => server.close());

/** `target`, with every call of its methods counted. */
function counted<T extends object>(target: T, count: () => void): T {
  return new Proxy(target, {
    get(on, name) {
      const value = Reflect.get(on, name, on) as unknown;
      return typeof value === "function" ? (...args: unknown[]) => { count(); return value.apply(on, args); } : value;
    },
  });
}

async function onSql() {
  let calls = 0;
  const count = () => { calls++; };
  const sql = counted(createSqliteClient(), count);
  const { storage: bytes } = await fixture();
  const compat = new SqlCompatStore(sql);
  const f = await fixture({
    compat, storage: counted(bytes, count), metadata: new SqlMetadataStore(sql), versions: new SqlVersionStore(sql), writes: new SqlAtomicWrites(sql),
    blobRefs: new SqlBlobRefStore(sql),
    projects: new SqlProjectStore(sql), pendingCleanup: new SqlCleanupPendingStore(sql), siteHosts: new SqlSiteHostStore(sql),
    compatUpstreams: server.upstreams({ maxImportBytes: 1024, timeouts: { answerMs: 500, idleMs: 500 } }),
  });
  await f.deps.projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "ws1" });
  await compat.insertBucket({ name: media, projectId: "p1", mount: MOUNT, createdAt: 0, defaultObjectAccess: "public", upstream: "old" });
  await storeCredentials(compat, ["c1"]);
  const clock = { at: Date.now() };
  const editor = objectLayer(f.deps, { kind: "service", id: "c1" as CredentialId, grant: { projectId: "p1", bucket: media, role: "editor" }, revokedAt: null }, () => clock.at);
  const step = async () => {
    const budget = new SubrequestBudget(IMPORT_COST);
    calls = 0;
    server.requests.length = 0;
    const pass = await runImports(f.deps, budget, () => clock.at);
    return { pass, charged: budget.spent, made: calls + server.requests.length };
  };
  return { compat, clock, step, put: async (key: string) => written(await editor.put(media, k(key), meta(), bodyOf("x"))) };
}

test.each([
  ["a key of its own", "docs/a.txt", [], false, false],
  ["the first file of its folder", FILE, [], false, false],
  ["a file beside another", FILE, ["assets/aa/bb/one.txt"], false, false],
  ["content of an imported archive", FILE, ["assets/aa/bb/one.txt", `${FILE}.zip`], false, false],
  ["the same, refused at the end", FILE, ["assets/aa/bb/one.txt", `${FILE}.zip`], true, false],
  ["the same, after a pass that died", FILE, ["assets/aa/bb/one.txt", `${FILE}.zip`], false, true],
  ["content of two archives, refused, after a pass that died", FILE, ["assets/aa/bb/one.txt", `${FILE}.zip`, `${FILE}.7z`], true, true],
])("an import makes no more requests than it is charged for: %s", async (_, key, before, refused, died) => {
  server.objects.clear();
  for (const name of [key, ...before]) server.put(name, "x");
  const f = await onSql();
  for (const name of before) {
    await f.compat.imports.enqueue(media, [k(name)], f.clock.at, false);
    expect((await f.step()).pass).toMatchObject({ done: 1 });
  }
  await f.compat.imports.enqueue(media, [k(key)], f.clock.at, false);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const bind = vi.spyOn(f.compat.imports, "bind");
  if (died) {
    bind.mockRejectedValueOnce(new Error("the database is away"));
    const release = vi.spyOn(f.compat, "releaseClaim").mockRejectedValue(new Error("the database is away"));
    expect((await f.step()).pass).toMatchObject({ interrupted: 1 });
    release.mockRestore();
    f.clock.at += HOLD_STALE_MS + 1;
  }
  if (refused) bind.mockResolvedValueOnce(false);
  const { pass, charged, made } = await f.step();
  errors.mockRestore();
  expect(pass).toMatchObject(refused ? { retried: 1 } : { done: 1 });
  expect(made).toBeGreaterThan(15);
  expect(made).toBeLessThanOrEqual(charged);
});

test("fifteen imports fit what a scheduled run on Cloudflare may spend", () => {
  expect(IMPORT_COST * 15).toBeLessThanOrEqual(700);
});
