import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { expect, test, vi } from "vitest";
import { ASSET_ID, VERSION_ID } from "../adapters/memory/fixture";
import { writeZip } from "../adapters/memory/zip";
import { siteFixture } from "../adapters/memory/site-fixture";
import { NO_ARCHIVE_SETTINGS } from "../core/asset/archive-settings";

test.each(["pending", "failed", "interrupted", "failed second read", "damaged line"] as const)(
  "file commands leave the destination alone when the list is %s", { timeout: 60_000 }, async state => {
    const f = await siteFixture({ deps: { archiveSettings: { ...NO_ARCHIVE_SETTINGS, missedFromOriginal: state === "failed second read" } } });
    const version = f.versions.versions.get(VERSION_ID)!;
    const streaming = state !== "pending" && state !== "failed";
    const count = state === "interrupted" ? 100_000 : 3;
    const zip = writeZip([{ name: "missed.txt", data: new Uint8Array(1) }]);
    f.versions.versions.set(VERSION_ID, {
      ...version, archiveFormat: "zip", filename: "site.zip", size: streaming ? zip.length : 100,
      status: streaming ? "ready" : state, fileCount: streaming ? count : undefined,
    });
    if (streaming) {
      const lines = Array.from({ length: count }, (_, i) => JSON.stringify({ path: String(i), size: 1, contentType: "text/plain" }) + "\n");
      if (state === "damaged line") lines[1] = '{"path":\n';
      if (state === "failed second read") {
        vi.spyOn(f.deps.archives, "load").mockImplementation(async (_, build) => {
          const result = await build();
          if (result.ok) result.view.entries = () => { throw new Error("entry read failed"); };
          return result;
        });
      }
      const manifest = () => new ReadableStream({
        async pull(controller) {
          controller.enqueue(new TextEncoder().encode(lines.slice(0, 1000).join("")));
          if (state === "interrupted") {
            await new Promise(resolve => setTimeout(resolve, 50));
            throw new Error("store interrupted");
          }
          controller.close();
        },
      });
      const size = lines.join("").length;
      vi.spyOn(f.storage, "get").mockImplementation(async key => key.endsWith("/_manifest.jsonl")
        ? { body: manifest(), size, contentType: "application/x-ndjson" }
        : { body: new Response(new Uint8Array(zip)).body!, size: zip.length, contentType: "application/zip" });
    }

    const root = mkdtempSync(join(tmpdir(), "serve-file-list-"));
    const dir = join(root, "destination");
    mkdirSync(dir);
    const extra = join(dir, "extra");
    writeFileSync(extra, "keep");
    const requests: string[] = [];
    const server = serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
      const path = new URL(req.url).pathname;
      requests.push(path);
      return f.app.request(path, { headers: f.auth });
    } });
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      const env = { ...process.env, REEARTH_SERVE_CONFIG_DIR: root, REEARTH_SERVE_ENDPOINT: `http://127.0.0.1:${address.port}` };
      const sync = ["sync", ASSET_ID, dir, "--delete"];
      const commands = [sync, ["ls", ASSET_ID], ["cp", "-r", ASSET_ID, dir]];
      for (const command of commands) {
        const args = ["--import", "tsx", "cli/index.ts", "--json", "file", ...command];
        const result = await new Promise<{ code: unknown; stdout: string }>(done =>
          execFile(process.execPath, args, { env }, (err, stdout) => done({ code: err?.code ?? 0, stdout })));
        expect(result.code, result.stdout).toBe(1);
        const failure = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
        if (state === "damaged line") expect(failure.error).toMatch(/JSON/i);
        else if (streaming) expect(failure.error).toContain("File list interrupted");
        else expect(failure.code).toBe(state === "pending" ? "files_not_ready" : "files_not_readable");
        expect(readdirSync(dir)).toEqual(["extra"]);
        expect(readFileSync(extra, "utf8")).toBe("keep");
      }
      expect(requests).toEqual(commands.map(() => `/api/v1/assets/${ASSET_ID}/files`));
    } finally {
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
