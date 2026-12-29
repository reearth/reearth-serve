import { expect } from "vitest";
import { ERROR_CODES, problemSchema } from "../shared/api";
import policy from "./route-policy.snapshot.json";

export const withDetail = (detail: string, status?: number, code?: string) => expect.toSatisfy((body) =>
  body !== null && typeof body === "object" && !("error" in body) && expect.objectContaining({
    detail, code: code ?? expect.any(String), status: status ?? expect.any(Number), title: expect.any(String),
  }).asymmetricMatch(body));

export function expectRegisteredProblem(res: Response, body: unknown, route: string) {
  expect(res.headers.get("Content-Type"), route).toBe("application/problem+json");
  const { code, status } = problemSchema.parse(body);
  const codes: Record<string, number> = ERROR_CODES;
  expect(body, route).not.toHaveProperty("error");
  expect(status, route).toBe(res.status);
  expect(codes[code], route).toBe(status);
}

export async function expectProblem(res: Response, status: number, code: string, field?: string) {
  const body = await res.json();
  expect(res.status).toBe(status);
  expectRegisteredProblem(res, body, code);
  expect(body).toMatchObject({ code });
  if (field) expect(body).toMatchObject({ errors: [{ field, code: expect.any(String), detail: expect.any(String) }] });
  return body;
}

type RequestRoute = (path: string, init: RequestInit) => Promise<Response>;

const jsonRoutes = new Set([
  "POST /api/v1/assets/uploads",
  "POST /api/v1/assets/uploads/:id/complete",
  "PATCH /api/v1/assets/:id/versions/:versionId",
  "PUT /api/v1/assets/:id/active-version",
  "POST /api/v1/assets/:id/hosts",
  "PATCH /api/v1/assets/:id/hosts/:hostname",
  "POST /api/v1/assets/:id/signed-urls",
  "PATCH /api/v1/assets/:id",
  "POST /api/v1/assets/:id/uploads",
  "POST /api/v1/projects/:id/compat/buckets",
  "PATCH /api/v1/projects/:id/compat/buckets/:bucket",
  "POST /api/v1/projects/:id/compat/buckets/:bucket/imports",
  "POST /api/v1/projects/:id/compat/credentials",
  "POST /api/v1/projects/:id/webhooks",
  "PATCH /api/v1/projects/:id/webhooks/:webhookId",
  "POST /api/v1/projects/:id/webhooks/:webhookId/test",
  "POST /api/v1/projects/:id/webhooks/:webhookId/replay",
  "POST /api/v1/projects",
  "POST /api/v1/workspaces",
  "POST /api/v1/workspaces/:id/members",
  "PATCH /api/v1/workspaces/:id/members/:userId",
]);

export async function checkApiErrors(request: RequestRoute, owner: Record<string, string>, project: string) {
  const response = await request("/api/v1/doc", {});
  expect(response.status).toBe(200);
  const doc = await response.json() as {
    paths: Record<string, Record<string, { requestBody?: { content: Record<string, unknown> } }>>;
  };
  const routes = Object.keys(policy.api).filter((route) => route.includes(" /api/v1/"));
  expect(routes.length).toBeGreaterThan(0);
  expect(jsonRoutes.size).toBeGreaterThan(0);
  const documented = new Set(["GET /api/v1/doc", "GET /api/v1/docs"]);
  for (const [path, methods] of Object.entries(doc.paths)) {
    if (!path.startsWith("/api/v1/")) continue;
    for (const method of Object.keys(methods)) {
      documented.add(method.toUpperCase() + " " + path.replace(/\{(\w+)\}/g, ":$1"));
    }
  }
  const visited = new Set<string>();
  const parsed = new Set<string>();
  const validated = new Set<string>();
  const signedOut = new Set<string>();
  const missing = new Set<string>();
  for (const route of routes) {
    const [method, template] = route.split(" ");
    const path = template.replace("/projects/:id", "/projects/" + project).replace(/:\w+/g, "absent");
    async function check(init: RequestInit, status: number, code: string, target = path) {
      const res = await request(target, init);
      expect(res.status, route).toBe(status);
      const body = await res.json() as { code: string };
      expectRegisteredProblem(res, body, route);
      expect(body.code, route).toBe(code);
      expect(body).not.toHaveProperty("type");
      expect(body).not.toHaveProperty("data");
      if (code === "invalid_request") {
        expect(body).toMatchObject({ errors: [expect.objectContaining({ field: expect.any(String), code: expect.any(String), detail: expect.any(String) })] });
      }
      if (init.body === "{") parsed.add(route);
      else if (init.body) validated.add(route);
      else if (res.status === 405) visited.add(route);
      else if (res.status === 401) signedOut.add(route);
      else if (res.status === 404) missing.add(route);
      return res;
    }

    if (path !== "/api/v1/health") await check({ method, headers: { Authorization: "invalid" } }, 401, "invalid_token");
    await check({ method }, 404, "route_not_found", path.replace("/api/v1/", "/api/v1/absent/"));
    const wrong = template.endsWith("/active-version") ? "PATCH" : "PUT";
    const refusal = await check({ method: wrong, headers: owner }, 405, "method_not_allowed");
    const allowed = refusal.headers.get("Allow")?.split(", ");
    expect(allowed, route).toContain(method);
    expect(allowed).not.toContain(wrong);
    if (method === "GET") expect(allowed).toContain("HEAD");

    const operation = doc.paths[template.replace(/:(\w+)/g, "{$1}")]?.[method.toLowerCase()];
    expect(!!operation?.requestBody?.content["application/json"], route).toBe(jsonRoutes.has(route));
    if (jsonRoutes.has(route)) {
      const headers = { ...owner, "Content-Type": "application/json" };
      for (const body of ["{", '["private"]']) {
        // Completion checks the upload session before parsing any parts.
        if (path.endsWith("/complete")) await check({ method, headers, body }, 404, "upload_not_found");
        else await check({ method, headers, body }, 400, body === "{" ? "invalid_json" : "invalid_request");
      }
    }
  }
  expect(visited).toEqual(documented);
  expect(missing).toEqual(new Set(routes));
  expect(signedOut).toEqual(new Set(routes.filter((route) => route !== "GET /api/v1/health")));
  expect(parsed).toEqual(jsonRoutes);
  expect(validated).toEqual(jsonRoutes);
}
