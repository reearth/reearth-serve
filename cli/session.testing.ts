import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { vi } from "vitest";

export async function savedSessionHeaders({ filename, bytes }: { filename: string; bytes: string }) {
  if (basename(filename) !== filename) throw Error("Expected a session file name");
  const dir = mkdtempSync(join(tmpdir(), "serve-session-"));
  try {
    writeFileSync(join(dir, filename), bytes);
    vi.stubEnv("REEARTH_SERVE_CONFIG_DIR", dir);
    vi.resetModules();
    return await (await import("./helpers")).commonHeaders();
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
    rmSync(dir, { recursive: true, force: true });
  }
}
