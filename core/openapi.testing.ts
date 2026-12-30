import { readFileSync } from "node:fs";
import { expect } from "vitest";
import type { Deps } from "./types";
import type { Session, SessionStore } from "./session/repository";
import type { TenantScope } from "./tenancy/port";

// OpenAPI tests serve the document with minimal dependencies. Route probes read the published file.
class MemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, Session>();
  async save(session: Session): Promise<void> {
    this.sessions.set(session.id, session);
  }
  async find(id: string): Promise<Session | null> {
    return this.sessions.get(id) ?? null;
  }
}

/** Only what serving /api/v1/doc touches; anything else throws if called. */
export function docOnlyDeps(): Deps {
  const unused = new Proxy({}, {
    get(_, name) {
      throw new Error(`fake dependency "${String(name)}" was called unexpectedly`);
    },
  });
  return new Proxy(
    {
      sessions: new MemorySessionStore(),
      sessionTtlSeconds: 60,
      auth: {},
      anonymousUploadEnabled: false,
      blobStorageEnabled: false,
      cleanupScheduled: false,
      siteHostSuffix: undefined,
      compatApiHost: undefined,
      compatS3: null,
      compatUpstreams: null,
      compatNotice: null,
      compatObjectsHost: undefined,
      compatSignedPathPrefix: null,
      webhooks: null,
      tenancy: { enter: async () => ({ user: null, scope: unused as TenantScope }) },
    } as Partial<Deps>,
    { get: (target, key: string) => (key in target ? target[key as keyof Deps] : unused) },
  ) as Deps;
}

type Parameter = { in: string; name: string };
type Operation = {
  security?: unknown[];
  parameters?: (Parameter | { $ref: string })[];
  requestBody?: { required?: boolean; content: Record<string, unknown> };
  responses: Record<string, { description: string } | { $ref: string }>;
};

const requiresAnonymousUploads = new Set([
  "POST /api/v1/assets", "POST /api/v1/assets/:id",
  "POST /api/v1/assets/uploads", "POST /api/v1/assets/:id/uploads",
  "POST /api/v1/assets/:id/extract", "POST /api/v1/assets/:id/thumbnails",
  "POST /api/v1/assets/:id/versions/:versionId/thumbnails",
]);

export function routeContracts() {
  const doc: {
    security: unknown[];
    paths: Record<string, Record<string, Operation>>;
    components: { parameters: Record<string, Parameter>; responses: Record<string, { description: string }> };
  } = JSON.parse(readFileSync(new URL("../docs/openapi.json", import.meta.url), "utf8"));

  const operations = Object.entries(doc.paths)
    .filter(([path]) => path.startsWith("/api/v1/") && path !== "/api/v1/health")
    .flatMap(([path, methods]) => Object.entries(methods).map(([method, op]) => ({
      route: method.toUpperCase() + " " + path.replace(/\{(\w+)\}/g, ":$1"), op,
    })));

  function parameters(op: Operation) {
    return op.parameters?.map((p) => "$ref" in p ? doc.components.parameters[p.$ref.split("/").pop()!] : p) ?? [];
  }

  function expectDeclared(route: string, res: { status: number; text: string }, anonymousUploadsDisabled = false) {
    if (anonymousUploadsDisabled && requiresAnonymousUploads.has(route)) expect(res.status, route).toBe(401);
    const operation = operations.find((entry) => entry.route === route);
    const response = operation?.op.responses[res.status];
    expect(response, route + " " + res.status).toBeDefined();
    if (response && [400, 401, 403].includes(res.status)) {
      const declared = "$ref" in response ? doc.components.responses[response.$ref.split("/").pop()!] : response;
      expect(declared.description, route + " " + res.status).toContain("`" + JSON.parse(res.text).code + "`");
    }
  }

  return { doc, operations, parameters, expectDeclared };
}
