import { expect } from "vitest";
import { ERROR_CODES } from "../shared/api";
import policy from "./route-policy.snapshot.json";

export const withDetail = (detail: string) => expect.objectContaining({
  detail, code: expect.any(String), status: expect.any(Number), title: expect.any(String),
});

type RequestRoute = (path: string, init: RequestInit) => Promise<Response>;

export async function checkApiErrors(request: RequestRoute, owner: Record<string, string>, project: string) {
  const doc = await (await request("/api/v1/doc", {})).json() as {
    paths: Record<string, Record<string, { requestBody?: { content: Record<string, unknown> } }>>;
  };
  const codes: Record<string, number> = { unauthorized: 401, not_found: 404, ...ERROR_CODES };
  const routes = Object.keys(policy.api).filter((route) => route.includes(" /api/v1/"));
  for (const route of routes) {
    const [method, template] = route.split(" ");
    const path = template.replace("/projects/:id", "/projects/" + project).replace(/:\w+/g, "absent");
    async function check(init: RequestInit, status: number, code?: string, target = path) {
      const res = await request(target, init);
      expect(res.status, route).toBe(status);
      expect(res.headers.get("Content-Type"), route).toBe("application/problem+json");
      const body = await res.json() as { code: string };
      expect(body, route).toMatchObject({ status, title: expect.any(String), code: code ?? expect.any(String), detail: expect.any(String) });
      expect(body).not.toHaveProperty("type");
      expect(body).not.toHaveProperty("data");
      expect(body).not.toHaveProperty("error");
      expect(codes[body.code], route).toBe(status);
      if (code === "invalid_request") {
        expect(body).toMatchObject({ errors: [expect.objectContaining({ field: expect.any(String), code: expect.any(String), detail: expect.any(String) })] });
      }
      return res;
    }

    if (path !== "/api/v1/health") await check({ method, headers: { Authorization: "invalid" } }, 401);
    await check({ method }, 404, "route_not_found", path.replace("/api/v1/", "/api/v1/absent/"));
    const wrong = template.endsWith("/active-version") ? "PATCH" : "PUT";
    const refusal = await check({ method: wrong, headers: owner }, 405, "method_not_allowed");
    const allowed = refusal.headers.get("Allow")?.split(", ");
    expect(allowed, route).toContain(method);
    expect(allowed).not.toContain(wrong);
    if (method === "GET") expect(allowed).toContain("HEAD");

    const operation = doc.paths[template.replace(/:(\w+)/g, "{$1}")]?.[method.toLowerCase()];
    if (operation?.requestBody?.content["application/json"]) {
      const headers = { ...owner, "Content-Type": "application/json" };
      for (const body of ["{", '["private"]']) {
        // Completion checks the upload session before parsing any parts.
        if (path.endsWith("/complete")) await check({ method, headers, body }, 404);
        else await check({ method, headers, body }, 400, body === "{" ? "invalid_json" : "invalid_request");
      }
    }
  }
}
