// Reading projects through the real app, on the SQL stores.
import { expect, test } from "vitest";
import { siteFixture } from "../../adapters/memory/site-fixture";
import { createApp } from "../../core/app";
import { buildNodeRuntime } from "./deps";

test("reads leave out the workspace of a project that has none", async () => {
  const { auth, deps: site } = await siteFixture();
  const { deps } = buildNodeRuntime({ SIGNING_SECRET: "x".repeat(32) });
  const app = createApp({ ...deps, auth: site.auth });
  const call = async (path: string, body?: object) => {
    const res = await app.request(`https://example.test/api/v1${path}`, {
      method: body ? "POST" : "GET", headers: { ...auth, "Content-Type": "application/json" }, body: body && JSON.stringify(body),
    });
    expect(res.ok, path).toBe(true);
    return res.json() as Promise<Record<string, any>>;
  };
  const { workspace } = await call("/workspaces", { name: "W" });
  const { project: shared } = await call("/projects", { name: "shared", workspaceId: workspace.id });
  const { project: alone } = await call("/projects", { name: "alone" });
  expect(shared.workspaceId).toBe(workspace.id);

  for (const project of [alone, shared]) {
    expect((await call(`/projects/${project.id}`)).project).toStrictEqual({ ...project, storageUsage: null });
  }
  const { projects } = await call("/projects");
  expect(projects).toHaveLength(2);
  expect(projects).toEqual(expect.arrayContaining([alone, shared]));
  expect(projects.find((p: { id: string }) => p.id === alone.id)).not.toHaveProperty("workspaceId");
});
