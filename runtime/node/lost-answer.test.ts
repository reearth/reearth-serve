// A row write that commits and then reports an error (the answer of the
// database is lost), on both direct upload routes. The row is live, so its
// bytes must stay, whatever the upload can still find out about it.
import { beforeEach, describe, expect, test, vi } from "vitest";
import { MemoryKeyValue } from "../../adapters/memory/memory-kv";
import { createApp } from "../../core/app";
import { BLOB_GRACE_MS } from "../../core/blob/model";
import { sweepBlobs } from "../../core/blob/usecase";
import { SubrequestBudget } from "../../core/cleanup/usecase";
import { createHash } from "node:crypto";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let sessionId = "";

const headers = () => (sessionId ? { "X-Session-Id": sessionId } : undefined);

function upload(path: string, body: string, declared: boolean): Promise<Response> {
  return Promise.resolve(app.fetch(new Request(`http://localhost${path}`, {
    method: "POST", body,
    headers: {
      "Content-Type": "text/plain", "Content-Length": String(body.length), "X-Filename": "f.txt", ...headers(),
      ...(declared && { "X-Content-SHA256": createHash("sha256").update(body).digest("hex") }),
    },
  })));
}

/** The next `write` commits and then throws; with `blind`, every lookup and ledger call after it fails as well. */
function loseAnswer(write: "createAsset" | "createVersion", blind: boolean): { restore(): void } {
  const { writes, metadata, versions, blobRefs } = runtime.deps;
  const commit = writes[write].bind(writes) as (input: unknown) => Promise<unknown>;
  const spies: { mockRestore(): void }[] = [];
  spies.push(vi.spyOn(writes, write).mockImplementationOnce(async (input: unknown) => {
    await commit(input);
    const down = async () => { throw new Error("database unavailable"); };
    if (blind) {
      spies.push(
        vi.spyOn(metadata, "find").mockImplementation(down), vi.spyOn(versions, "find").mockImplementation(down),
        ...(Object.getOwnPropertyNames(Object.getPrototypeOf(blobRefs)) as (keyof typeof blobRefs)[])
          .filter((name) => (name as string) !== "constructor").map((name) => vi.spyOn(blobRefs, name).mockImplementation(down as never)),
      );
    }
    throw new Error("answer lost");
  }));
  return { restore: () => { for (const spy of spies) spy.mockRestore(); } };
}

describe.each([["off", undefined], ["on", "true"]])("blob storage %s", (_name, setting) => {
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    runtime = buildNodeRuntime({ ANONYMOUS_UPLOAD_ENABLED: "true", BLOB_STORAGE_ENABLED: setting });
    app = createApp(runtime.deps);
    sessionId = "";
    sessionId = (await upload("/api/v1/assets", "seed", false)).headers.get("X-Session-Id")!;
  });

  describe.each([["declared", true], ["undeclared", false]])("%s hash", (_kind, declared) => {
    test.each([["", false], [" and the lookup of the row fails too", true]])("a new asset keeps its bytes%s", async (_how, blind) => {
      const lost = loseAnswer("createAsset", blind);
      expect((await upload("/api/v1/assets", "live bytes", declared)).status).toBe(500);
      lost.restore();
      const { items } = await runtime.deps.metadata.list({ scope: { kind: "session", sessionId } });
      const { id } = items.find((a) => a.size === "live bytes".length)!;
      await served(id);
    });

    test.each([["", false], [" and the lookup of the row fails too", true]])("a new version keeps its bytes%s", async (_how, blind) => {
      const { asset } = (await (await upload("/api/v1/assets", "first", false)).json()) as { asset: { id: string } };
      const lost = loseAnswer("createVersion", blind);
      expect((await upload(`/api/v1/assets/${asset.id}`, "live bytes", declared)).status).toBe(500);
      lost.restore();
      await served(asset.id);
    });
  });
});

/** Now, and after the sweep has had days to act. */
async function served(id: string) {
  for (const days of [0, 3]) {
    if (days > 0) {
      const { blobRefs, storage } = runtime.deps;
      await sweepBlobs({ blobRefs, storage, cache: new MemoryKeyValue() }, new SubrequestBudget(1000), Date.now() + days * BLOB_GRACE_MS);
    }
    const res = await app.fetch(new Request(`http://localhost/files/${id}/f.txt`, { headers: headers() }));
    expect([res.status, await res.text()]).toEqual([200, "live bytes"]);
  }
}
