import { appendFileSync, cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AssetMetadata } from "../../core/asset/model";
import { newBlobRef } from "../../core/blob/model";
import { openNodeRuntime } from "../../runtime/node/deps";
import { sqlClientContract } from "../contract/sql-client";
import { SqlBlobRefStore } from "../sql/blob-refs";
import {
  DOMAIN_MIGRATIONS, MigrationDrift, NODE_MIGRATIONS, UnledgeredDatabase, type MigrationSource,
} from "../sql/ledger";
import { SqlMetadataStore } from "../sql/stores";
import { SqlAtomicWrites } from "../sql/writes";
import { LibsqlClient, WriteOutcomeUnknown } from "./client";
import type { LibsqlConfig } from "./config";
import { openLibsqlClient } from "./migrate";
import { dropEverything, tables, testConfig as config, testDatabase as db } from "./test-database";

beforeEach(dropEverything);
afterAll(dropEverything);

sqlClientContract(() => db);

test("a server that needs a token refuses a client without one", async () => {
  await expect(new LibsqlClient({ ...config, authToken: null }).execute("SELECT 1")).rejects.toThrow("HTTP 401");
});

test("the Node runtime keeps its state in the database across a restart", async () => {
  const env = { DATABASE_URL: config.origin, DATABASE_AUTH_TOKEN: config.authToken?.reveal() };
  await (await openNodeRuntime(env)).kv.put("k", "v");
  expect(await (await openNodeRuntime(env)).kv.get("k")).toBe("v");
});

test("a blob's count equals the rows that hold it after two instances create and delete at once", async () => {
  const clients = [await openLibsqlClient(config, [DOMAIN_MIGRATIONS]), new LibsqlClient(config)];
  const sha256 = "ab".repeat(32);
  const ref = newBlobRef("w1", sha256);
  const asset = (i: number): AssetMetadata => ({
    id: `a${i}`, filename: "a.txt", contentType: "text/plain", size: 1, createdAt: 1, expiresAt: 0,
    sha256, integrity: "verified", blobKey: ref.key,
  });
  const writes = (i: number) => new SqlAtomicWrites(clients[i % 2]);
  const create = async (i: number) => {
    const reservation = i === 0 ? ref : newBlobRef("w1", sha256);
    await new SqlBlobRefStore(clients[i % 2]).reserve(reservation, 1);
    await writes(i).createAsset({
      asset: asset(i), usageScopes: ["anonymous"],
      original: i === 0 ? { kind: "written", ref } : { kind: "shared", ref, reservation: reservation.key },
    });
  };
  const remove = (i: number) => writes(i + 1).deleteAsset({ asset: asset(i), usageScopes: ["anonymous"] });
  const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

  await create(0);
  await Promise.all(range(1, 40).map(create));
  // Every delete is sent twice, as a client that retries would.
  await Promise.all([...range(40, 60).map(create), ...range(0, 20).flatMap((i) => [remove(i), remove(i)])]);

  const { rows } = await db.execute(
    `SELECT (SELECT COUNT(*) FROM assets WHERE blob_key = ?1) AS holders,
            (SELECT ref_count FROM blob_refs WHERE key = ?1) AS counted,
            (SELECT total_size FROM storage_usage WHERE scope = 'anonymous') AS size`,
    [ref.key],
  );
  expect(rows).toEqual([{ holders: 40, counted: 40, size: 40 }]);
});

describe("a write whose answer is lost", () => {
  const proxies: Server[] = [];
  afterEach(() => {
    for (const proxy of proxies.splice(0)) proxy.close();
  });

  /** Forwards to the database, and drops the connection instead of answering while `losing()`. */
  async function lossyProxy(losing: (body: string) => boolean): Promise<LibsqlConfig> {
    const proxy = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString();
      const answer = await fetch(`${config.origin}${req.url}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: req.headers.authorization ?? "" },
        body,
      });
      const text = await answer.text();
      if (losing(body)) req.socket.destroy();
      else res.writeHead(answer.status, { "Content-Type": "application/json" }).end(text);
    });
    proxies.push(proxy);
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    return { ...config, origin: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` };
  }

  test("is reported as unknown and has run exactly once", async () => {
    await db.execute("CREATE TABLE t (n INTEGER)");
    const client = new LibsqlClient(await lossyProxy((body) => body.includes("INSERT")));
    const insert = "INSERT INTO t VALUES (1)";
    await expect(client.execute(insert)).rejects.toThrow(WriteOutcomeUnknown);
    await expect(client.batch([{ sql: insert }, { sql: insert }])).rejects.toThrow(WriteOutcomeUnknown);
    expect((await db.execute("SELECT COUNT(*) AS n FROM t")).rows).toEqual([{ n: 3 }]);
  });

  test("does not stop startup when it was the migration", async () => {
    const lossy = await lossyProxy((body) => body.includes("CREATE TABLE"));
    const client = await openLibsqlClient(lossy, [NODE_MIGRATIONS]);
    expect((await client.execute("SELECT name FROM _serve_migrations")).rows).toEqual([{ name: "0001_create_queue_and_kv.sql" }]);
  });
});

describe("migrations", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "serve-libsql-"));
    dirs.push(dir);
    return dir;
  }
  const ledger = async () =>
    (await db.execute("SELECT set_name || '/' || name AS file FROM _serve_migrations ORDER BY file")).rows.map(({ file }) => file);

  test("give the schema that a local SQLite database gets", async () => {
    const schema = "SELECT type, name, sql FROM sqlite_master ORDER BY type, name";
    const sources = [DOMAIN_MIGRATIONS, NODE_MIGRATIONS];
    const remote = await openLibsqlClient(config, sources);
    const { createSqliteClient } = await vi.importActual<typeof import("../memory/sqlite-node")>("../memory/sqlite-node");
    const { rows } = await createSqliteClient(":memory:", sources).execute(schema);
    expect((await remote.execute(schema)).rows).toEqual(rows.map((row) => ({ ...row })));
  });

  test("a second start applies only what was added and keeps the data", async () => {
    const dir = tempDir();
    cpSync(NODE_MIGRATIONS.dir, dir, { recursive: true });
    const source: MigrationSource = { set: "node", dir };
    await (await openLibsqlClient(config, [source])).execute("INSERT INTO kv (key, value) VALUES ('k', 'v')");

    writeFileSync(join(dir, "9999_extra.sql"), "CREATE TABLE extra (id TEXT);");
    const reopened = await openLibsqlClient(config, [source]);
    expect(await ledger()).toEqual(["node/0001_create_queue_and_kv.sql", "node/9999_extra.sql"]);
    expect((await reopened.execute("SELECT value FROM kv")).rows).toEqual([{ value: "v" }]);
  });

  test("a database from before the blob layer is upgraded in place, and its rows can then share a blob", async () => {
    const dir = tempDir();
    const files = readdirSync(DOMAIN_MIGRATIONS.dir).filter((file) => file.endsWith(".sql")).sort();
    const older = files.filter((file) => file < "0013");
    for (const file of older) cpSync(join(DOMAIN_MIGRATIONS.dir, file), join(dir, file));
    const before = await openLibsqlClient(config, [{ set: "domain", dir }, NODE_MIGRATIONS]);
    await before.execute(
      "INSERT INTO assets (id, filename, content_type, size, created_at, expires_at) VALUES ('old', 'a.txt', 'text/plain', 1, 1, 0)",
    );

    const upgraded = await openLibsqlClient(config, [DOMAIN_MIGRATIONS, NODE_MIGRATIONS]);
    expect(await ledger()).toEqual([...files.map((file) => `domain/${file}`), "node/0001_create_queue_and_kv.sql"]);

    const sha256 = "ab".repeat(32);
    const ref = newBlobRef("w1", sha256);
    const writes = new SqlAtomicWrites(upgraded);
    const assets = new SqlMetadataStore(upgraded);
    const refs = new SqlBlobRefStore(upgraded);
    await refs.reserve(ref, 1);
    await writes.createAsset({
      asset: { id: "new", filename: "a.txt", contentType: "text/plain", size: 1, createdAt: 2, expiresAt: 0, sha256, integrity: "verified", blobKey: ref.key },
      original: { kind: "written", ref },
    });
    await upgraded.execute("UPDATE assets SET integrity = 'pending' WHERE id = 'old'");
    await writes.saveVerified({
      job: { id: "j", assetId: "old", type: "integrity-verification", status: "completed", createdAt: 1, updatedAt: 1 },
      assetId: "old", sha256,
      adopt: { ref, retire: { key: "assets/old/a.txt", since: 1 } },
    });
    expect(await assets.find("old")).toMatchObject({ blobKey: ref.key, sha256, integrity: "verified" });
    expect(await refs.find(ref.key)).toMatchObject({ refCount: 2 });
  });

  test("an edited file and a database without a ledger are refused", async () => {
    const dir = tempDir();
    cpSync(NODE_MIGRATIONS.dir, dir, { recursive: true });
    await openLibsqlClient(config, [{ set: "node", dir }]);
    appendFileSync(join(dir, "0001_create_queue_and_kv.sql"), "\n-- edited\n");
    await expect(openLibsqlClient(config, [{ set: "node", dir }])).rejects.toThrow(MigrationDrift);

    await db.execute("DROP TABLE _serve_migrations");
    await expect(openLibsqlClient(config, [NODE_MIGRATIONS])).rejects.toThrow(UnledgeredDatabase);
  });

  test("a run that fails halfway leaves nothing behind, and a rerun converges", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "0001_good.sql"), "CREATE TABLE good (id TEXT);");
    writeFileSync(join(dir, "0002_bad.sql"), "CREATE TABLE half (id TEXT);\nINSERT INTO missing VALUES (1);");
    await expect(openLibsqlClient(config, [{ set: "node", dir }])).rejects.toThrow(/missing/);
    expect(await tables()).toEqual([]);

    writeFileSync(join(dir, "0002_bad.sql"), "CREATE TABLE half (id TEXT);");
    await openLibsqlClient(config, [{ set: "node", dir }]);
    expect(await tables()).toEqual(["_serve_migrations", "good", "half"]);
  });

  test("instances starting at once all start, and each file is applied once", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "0001_count.sql"), "CREATE TABLE runs (n INTEGER);\nINSERT INTO runs VALUES (1);");
    const sources = [DOMAIN_MIGRATIONS, { set: "node", dir } as const];
    for (let round = 0; round < 5; round++) {
      await dropEverything();
      await Promise.all(Array.from({ length: 8 }, () => openLibsqlClient(config, sources)));
      expect((await db.execute("SELECT COUNT(*) AS n FROM runs")).rows).toEqual([{ n: 1 }]);
    }
  });
});
