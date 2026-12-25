import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { DAY, exporterFixture, idsOf } from "../../adapters/memory/event-fixture";
import type { ArchivedEvent, ArchiveTask } from "../../core/event/archive";
import { runExporter, type ExporterDeps } from "../../core/event/export";
import { exporterApp } from "./app";
import { ContainerEventArchive, type WarehouseService } from "./archive";

// Simulations and real servers: they need longer than the default on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const NOW = Date.parse("2026-06-15T00:00:00Z");
const SECRET = "operator-".repeat(4);
const archived = (id: string, project: string): ArchivedEvent => ({
  seq: 1, id, type: "asset.deleted", schema_version: 1, project_id: project, asset_id: null, timestamp: NOW - 90 * DAY,
  actor_type: "system", actor_id: null, data: "{}",
});

let f: ReturnType<typeof exporterFixture>;
beforeEach(() => { f = exporterFixture(NOW); });

async function runFor(deps: ExporterDeps, days: number) {
  for (let i = 0; i < days * 24; i++) {
    await runExporter(deps);
    f.clock.now += DAY / 24;
  }
}

describe("one request for an erasure that the container refuses", () => {
  /** The rule for IDs as container/event-warehouse/server.py has it. */
  const rule = /SUBJECT_ID = re\.compile\(r"(.+)"\)/.exec(readFileSync("container/event-warehouse/server.py", "utf8"))![1];
  const subject = new RegExp(`^(?:${rule})$`);

  function overHttp(): ExporterDeps {
    const service: WarehouseService = {
      async send(_method, path, body) {
        const { task } = JSON.parse(body) as { task: ArchiveTask };
        const ids = task.kind === "erase" ? task.targets.map((t) => ("projectId" in t ? t.projectId : t.actorId)) : [];
        if (!ids.every((id) => subject.test(id))) return { status: 400, body: '{"error":"bad_request"}' };
        await f.deps.archive.start(path.split("/")[2], task);
        return { status: 202, body: "{}" };
      },
      read: async (path) => ({ status: 200, body: JSON.stringify(await f.deps.archive.status(path.split("/")[2])) }),
    };
    return { ...f.deps, archive: new ContainerEventArchive(service, f.deps.staging) };
  }

  async function ask(deps: ExporterDeps, projectId: string) {
    return exporterApp(SECRET, () => deps).request("/erasures", {
      method: "POST", headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" }, body: JSON.stringify({ projectId }),
    });
  }

  test("a project leaves the warehouse", async () => {
    const deps = overHttp();
    f.deps.archive.rows = [archived("e1", "p1"), archived("e2", "p2")];
    expect((await ask(deps, "p1")).status).toBe(202);
    await runFor(deps, 2);
    expect(idsOf(f.deps.archive.rows)).toEqual(["e2"]);
  });

  test("a project ID with a space at its end does not stop every other erasure", async () => {
    const deps = overHttp();
    f.deps.archive.rows = [archived("e1", "p1"), archived("e2", "p2")];
    const typo = await ask(deps, "p9 ");
    if (typo.status === 202) expect(await typo.json()).toEqual({ changed: 0, complete: true });
    await ask(deps, "p1");
    await runFor(deps, 40);
    expect(idsOf(f.deps.archive.rows)).toEqual(["e2"]);
  });
});
