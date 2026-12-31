import { describe, expect, test } from "vitest";
import { createConfig, lintFromString } from "@redocly/openapi-core";
import { z } from "zod";
import { createApp } from "./app";
import { schemaRef } from "./openapi";
import { declareMiddlewareErrors } from "./openapi-middleware";
import { docOnlyDeps } from "./openapi.testing";
import { ACTOR_TYPES } from "./event/model";
import { assetMetadataSchema, certificateStatusSchema, createUploadSessionBodySchema, ERROR_CODES, responseEnum, roleSchema } from "../shared/api";

test("schemaRef points at a named component and rejects an unnamed schema", () => {
  expect(schemaRef(assetMetadataSchema)).toEqual({ $ref: "#/components/schemas/Asset" });
  expect(() => schemaRef(z.string())).toThrow(/component\(\)/);
});

test("a response enum cannot reuse its request component name", () => {
  expect(() => responseEnum(roleSchema)).toThrow(/distinct/);
  expect(() => responseEnum(roleSchema, "Role")).toThrow(/distinct/);
});

test("a route can refer to its own bad request response", () => {
  const custom = { $ref: "#/components/responses/CustomBadRequest" };
  const responses = { 400: custom };
  declareMiddlewareErrors({
    openapi: "3.1.0", info: { title: "API", version: "1", description: "Response test" },
    tags: [], components: { responses: { CustomBadRequest: { description: "Invalid asset" } } },
    paths: { "/api/v1/assets": { get: { responses } } },
  });
  expect(responses[400]).toEqual(custom);
});

// External clients generate code from /api/v1/doc (oapi-codegen, for
// example), so anything a handler reads or returns must be declared here.
describe("OpenAPI document", () => {
  type Parameter = { $ref?: string; name: string; in: string; required?: boolean; schema?: unknown };
  type Operation = {
    parameters?: Parameter[];
    requestBody?: unknown;
    responses: Record<string, unknown>;
    security?: unknown[];
  };
  type Spec = {
    paths: Record<string, Record<string, Operation>>;
    components: { schemas: Record<string, unknown>; parameters?: Record<string, Parameter> };
  };

  /** An operation's parameters with `#/components/parameters/*` refs followed. */
  function paramsOf(spec: Spec, op: Operation): Parameter[] {
    return (op.parameters ?? []).map((p) =>
      p.$ref ? spec.components.parameters?.[p.$ref.split("/").pop()!] ?? p : p,
    );
  }

  async function loadSpec(): Promise<Spec> {
    const res = await createApp(docOnlyDeps()).request("/api/v1/doc");
    expect(res.status).toBe(200);
    return res.json();
  }

  test("passes Redocly's recommended OpenAPI 3.1 lint", async () => {
    // Covers what codegen trips over: unresolved $refs, undefined security
    // schemes, path templates without a matching path parameter, and schema
    // shapes that are not valid OpenAPI. Warnings (e.g. no info.license) are
    // allowed; errors fail the build.
    const problems = await lintFromString({
      source: JSON.stringify(await loadSpec()),
      absoluteRef: "openapi.json",
      // Examples are checked strictly: an example with a field the schema
      // doesn't declare is as misleading as a wrong type.
      config: await createConfig({
        extends: ["recommended"],
        rules: { "no-invalid-media-type-examples": { severity: "error", allowAdditionalProperties: false } },
      }),
    });
    // The NDJSON listing's schema describes one line (FileEntry) while its
    // examples are whole bodies (several lines of text), which no OpenAPI 3.1
    // schema can express; only that media type is exempt.
    const ndjsonExample = (p: (typeof problems)[number]) =>
      p.ruleId === "no-invalid-media-type-examples" && !!p.location[0]?.pointer?.includes("/content/application~1x-ndjson/");
    const errors = problems
      .filter((p) => p.severity === "error" && !ndjsonExample(p))
      .map((p) => `${p.ruleId} at ${p.location[0]?.pointer}: ${p.message}`);
    expect(errors).toEqual([]);
  });

  test("keeps named components when the app is rebuilt (one createApp per request)", async () => {
    // Regression: hono-openapi resolves schemas in place on module-level
    // routes, so regenerating for a fresh app dropped components.schemas
    // while the $refs stayed.
    const first = await loadSpec();
    const second = await loadSpec();
    expect(Object.keys(second.components.schemas)).toEqual(Object.keys(first.components.schemas));
    expect(second.components.schemas).toHaveProperty("Asset");
  });

  test("show, retry and extract return the same job envelope", async () => {
    const { paths } = await loadSpec();
    for (const op of [paths["/api/v1/jobs/{id}"].get, paths["/api/v1/jobs/{id}/retry"].post, paths["/api/v1/assets/{id}/extract"].post]) {
      expect(op.responses[200]).toMatchObject({ content: { "application/json": { schema: { $ref: "#/components/schemas/JobResponse" } } } });
    }
  });

  test("omits private job fields and leaves the length of reasons open", async () => {
    const { components } = await loadSpec();
    for (const key of ["sessionId", "retryFileCount", "retryExtractedSize"]) expect(components.schemas.Job).not.toHaveProperty(`properties.${key}`);
    expect(components.schemas.Job).not.toHaveProperty("properties.error.maxLength");
  });

  test("names the shared schemas as components", async () => {
    const { components } = await loadSpec();
    for (const name of ["Asset", "AssetVersion", "FileEntry", "Error", "Job", "Project", "Workspace", "Member"]) {
      expect(components.schemas, name).toHaveProperty(name);
    }
  });

  test("no parameter is inlined in more than one operation", async () => {
    // Each copy becomes its own Go field type in oapi-codegen; repeated
    // parameters belong in components.parameters (core/openapi.ts), and a
    // copy that differs from the shared one, e.g. in its description, is
    // left inline and shows up here.
    const { paths, components } = await loadSpec();
    const sharedKeys = new Set(Object.values(components.parameters ?? {}).map((p) => `${p.in} ${p.name}`));
    // Deliberately different from the shared parameter of the same name.
    const ownDefinition = new Set([
      "GET /files/{id}/{path} path id", // asset *or version* ID
      "GET /api/v1/projects/{id}/events query limit", // up to 200
      "GET /api/v1/projects/{id}/events query cursor", // also takes "latest"
    ]);
    const seen = new Map<string, string[]>();
    const drifted: string[] = [];
    for (const [path, ops] of Object.entries(paths)) {
      for (const [method, op] of Object.entries(ops)) {
        for (const p of op.parameters ?? []) {
          if (p.$ref) continue;
          const key = `${p.in} ${p.name}`;
          const at = `${method.toUpperCase()} ${path}`;
          seen.set(key, [...(seen.get(key) ?? []), at]);
          if (sharedKeys.has(key) && !ownDefinition.has(`${at} ${key}`)) drifted.push(`${at} ${key}`);
        }
      }
    }
    expect([...seen].filter(([, ops]) => ops.length > 1)).toEqual([]);
    // Same header/query/path as a shared parameter but not identical to it.
    expect(drifted).toEqual([]);
  });

  test("list routes reference the shared pagination parameters", async () => {
    const { paths } = await loadSpec();
    for (const path of ["/api/v1/assets", "/api/v1/jobs", "/api/v1/assets/{id}/versions"]) {
      const params = paths[path].get.parameters;
      expect(params, path).toContainEqual({ $ref: "#/components/parameters/Limit" });
      expect(params, path).toContainEqual({ $ref: "#/components/parameters/Cursor" });
    }
  });

  test("no response is inlined in more than one operation", async () => {
    // Like parameters: each copy becomes its own Go type. A repeated one
    // belongs in sharedErrorResponses (core/openapi.ts), which swaps it for a
    // $ref; reword it if it really is a different response.
    const spec = await loadSpec() as Spec & { components: { responses?: Record<string, unknown> } };
    expect(spec.components.responses).toHaveProperty("Unauthorized");
    const seen = new Map<string, string[]>();
    for (const [path, ops] of Object.entries(spec.paths)) {
      for (const [method, op] of Object.entries(ops)) {
        for (const [status, res] of Object.entries(op.responses ?? {})) {
          if ((res as { $ref?: string }).$ref) continue;
          const key = `${status} ${JSON.stringify(res)}`;
          seen.set(key, [...(seen.get(key) ?? []), `${method.toUpperCase()} ${path}`]);
        }
      }
    }
    expect([...seen].filter(([, ops]) => ops.length > 1)).toEqual([]);
  });

  test("routes' error responses $ref the shared ones", async () => {
    const { paths } = await loadSpec();
    expect(paths["/api/v1/me"].get.responses["401"]).toEqual({ $ref: "#/components/responses/Unauthorized" });
    expect(paths["/api/v1/assets/{id}"].get.responses["404"]).toEqual({ $ref: "#/components/responses/AssetNotFound" });
  });

  test("no enum is inlined more than once", async () => {
    // Each inline copy becomes its own Go type in oapi-codegen (MemberRole,
    // MeResponseWorkspacesRole, ...). Shared enums belong in components.
    const counts = new Map<string, string[]>();
    const walk = (node: unknown, at: string): void => {
      if (!node || typeof node !== "object") return;
      const { enum: values } = node as { enum?: unknown };
      if (Array.isArray(values)) {
        const key = JSON.stringify(values);
        counts.set(key, [...(counts.get(key) ?? []), at]);
      }
      for (const [k, v] of Object.entries(node)) walk(v, `${at}/${k}`);
    };
    walk(await loadSpec(), "#");
    const repeated = [...counts].filter(([, at]) => at.length > 1);
    // The upload header and the upload session keep their own type names in generated clients.
    expect(repeated).toEqual([
      ['["gzip","identity"]', ["#/components/schemas/ContentEncoding", "#/components/schemas/UploadEncoding"]],
    ]);
  });

  const sharedEnums = [
    "AssetAccess", "Role", "SiteHostKind", "CompatStripRule", "CompatObjectAccess", "CompatProtocol",
    "EventType", "WebhookDeliveryStatus",
  ];

  test("response lists allow new values and request lists stay closed", async () => {
    const spec = await loadSpec();
    const components = spec.components as Record<string, Record<string, unknown>>;
    const seen = { request: new Set<object>(), response: new Set<object>() };
    const constants: Record<string, unknown> = {};
    const open: string[] = [];
    const closed: string[] = [];
    function walk(node: unknown, at: string, side: keyof typeof seen) {
      if (!node || typeof node !== "object" || seen[side].has(node)) return;
      seen[side].add(node);
      if ("$ref" in node && typeof node.$ref === "string") {
        const [, , group, name] = node.$ref.split("/");
        walk(components[group][name], name, side);
      }
      if (side === "request") {
        expect(node, at).not.toHaveProperty("x-extensible-enum");
        if ("enum" in node) closed.push(at);
      } else {
        expect(node, at).not.toHaveProperty("enum");
        if ("const" in node) constants[at] = node.const;
        if ("x-extensible-enum" in node) {
          open.push(at);
          expect(node, at).toMatchObject({ type: "string", "x-extensible-enum": expect.arrayContaining([expect.any(String)]) });
          expect(node, at).not.toHaveProperty("x-enum-varnames");
        }
      }
      for (const [key, child] of Object.entries(node)) {
        walk(child, at + "." + key, side);
      }
    }
    for (const [path, methods] of Object.entries(spec.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        const at = method + " " + path;
        walk(method === "parameters" ? op : op.parameters, at, "request");
        walk(op.requestBody, at, "request");
        walk(op.responses, at, "response");
      }
    }
    walk(components.parameters, "parameters", "request");
    walk(components.requestBodies, "requestBodies", "request");
    walk(components.responses, "responses", "response");
    expect(closed).toEqual(expect.arrayContaining([
      ...sharedEnums, "UploadEncoding", "ContentEncoding", "XSkipExtraction",
    ]));
    expect(open).toEqual(expect.arrayContaining([
      ...sharedEnums.map((name) => name + "Value"),
      "ArchiveFormat", "AssetStatus", "AssetType", "ErrorCode", "FailureClass", "Integrity", "JobType", "ProblemCode",
      "ThumbnailSize", "WebhookDeliveryError", "WebhookDeliveryKind", "WebhookDisabledReason", "Container.anyOf.1.properties.format",
      "Container.anyOf.2.properties.skipped", "Event.properties.type", "Event.properties.actor.properties.type",
      "Job.properties.status", "SiteHost.properties.certificateStatus.anyOf.0",
    ]));
    expect(constants).toEqual({
      "CompatKeyFile.properties.type": "service_account",
      "PresignedUploadSession.properties.method": "PUT",
      "SiteHostResponse.properties.verification.properties.type": "TXT",
      "SiteHostVerificationFailed.properties.verification.properties.type": "TXT",
      "TenancyUnavailable.headers.Retry-After.schema": 5,
      "WriteUnavailable.headers.Retry-After.schema": 5,
    });
  });

  test("event order, replay status and credential role stay closed in requests", async () => {
    const spec = await loadSpec();
    const params = paramsOf(spec, spec.paths["/api/v1/projects/{id}/events"].get);
    expect(params.find((p) => p.in === "query" && p.name === "order")?.schema).toEqual({
      type: "string", enum: ["asc", "desc"],
    });
    const { schemas } = spec.components;
    expect(schemas.ReplayWebhookRequest).toHaveProperty("properties.filter.properties.status", {
      type: "string", const: "failed", "x-enum-varnames": ["ReplayWebhookRequestFilterStatusFailed"],
    });
    expect(schemas.IssueCompatCredentialRequest).toHaveProperty("properties.role", { $ref: "#/components/schemas/Role" });
  });

  test("shared response lists advertise the same values as their request enums", async () => {
    const { schemas } = (await loadSpec()).components;
    for (const name of sharedEnums) {
      const request = schemas[name] as { enum: string[] };
      expect(request, name).toHaveProperty("x-enum-varnames");
      expect(schemas[name + "Value"], name).toMatchObject({ "x-extensible-enum": request.enum });
    }
    expect(schemas.Event).toHaveProperty("properties.actor.properties.type.x-extensible-enum", ACTOR_TYPES);
    expect(schemas.SiteHost).toHaveProperty("properties.certificateStatus.anyOf.0.x-extensible-enum", certificateStatusSchema.options);
    expect(schemas.Job).toMatchObject({ properties: { status: { "x-extensible-enum": ["pending", "running", "completed", "failed"] } } });
    expect(schemas.Event).toMatchObject({ properties: { type: { "x-extensible-enum": (schemas.EventType as { enum: string[] }).enum } } });
  });

  test("JSON requests close every object except userMeta, avoid object unions and leave responses open", async () => {
    type Schema = {
      $ref?: string; type?: string | string[]; properties?: Record<string, Schema>; items?: Schema;
      additionalProperties?: boolean | Schema; oneOf?: Schema[]; anyOf?: Schema[]; allOf?: Schema[];
    };
    type Body = { $ref?: string; content?: Record<string, { schema?: Schema }> };
    const { paths, components } = await loadSpec() as {
      paths: Record<string, Record<string, { requestBody?: Body; responses: Record<string, Body> }>>;
      components: { schemas: Record<string, Schema>; responses: Record<string, Body>; requestBodies: Record<string, Body> };
    };
    const open = new Set<string>();
    const requestSchemas = new Set<Schema>();
    const responseSchemas = new Set<Schema>();
    const name = (ref: string) => ref.split("/").at(-1)!;
    const resolve = (s: Schema) => s.$ref ? components.schemas[name(s.$ref)] : s;
    const isObject = (s: Schema) => s.type === "object" || (Array.isArray(s.type) && s.type.includes("object")) || !!s.properties;

    function walk(schema: Schema, at: string, request: boolean) {
      const s = resolve(schema);
      const seen = request ? requestSchemas : responseSchemas;
      if (seen.has(s)) return;
      seen.add(s);
      if (schema.$ref) at = name(schema.$ref);
      if (!request) expect(s.additionalProperties, at).not.toBe(false);
      else if (isObject(s) && s.additionalProperties !== false) open.add(at);
      for (const union of [s.oneOf, s.anyOf]) {
        if (!union) continue;
        if (request) expect(union.map(resolve).filter(isObject).length, at).toBeLessThan(2);
        for (const part of union) walk(part, at, request);
      }
      for (const part of s.allOf ?? []) walk(part, at, request);
      for (const [key, child] of Object.entries(s.properties ?? {})) walk(child, `${at}.${key}`, request);
      if (s.items) walk(s.items, at + "[]", request);
      if (typeof s.additionalProperties === "object") walk(s.additionalProperties, at + ".*", request);
    }

    for (const methods of Object.values(paths)) {
      for (const { requestBody, responses } of Object.values(methods)) {
        const body = requestBody?.$ref ? components.requestBodies[name(requestBody.$ref)] : requestBody;
        const schema = body?.content?.["application/json"]?.schema;
        if (schema) walk(schema, "request", true);
        for (const response of Object.values(responses)) {
          const answer = response.$ref ? components.responses[name(response.$ref)] : response;
          for (const media of Object.values(answer.content ?? {})) {
            if (media.schema) walk(media.schema, "response", false);
          }
        }
      }
    }
    expect(open).toEqual(new Set(["UpdateAssetRequest.userMeta", "UpdateVersionRequest.userMeta"]));
    expect(components.schemas.CreateCompatBucketRequest.properties?.mount).toEqual({ $ref: "#/components/schemas/CreateCompatMountRule" });
  });

  test("request and response bodies are named, not inlined per route", async () => {
    // An inline object body becomes an anonymous Go struct per operation in
    // oapi-codegen (e.g. `JSON200 *struct{ Asset Asset }` on every asset
    // route, or `PostApiV1ProjectsJSONBody`). Every JSON body should $ref a
    // component instead.
    type Content = { content?: Record<string, { schema?: { $ref?: string } }> };
    const { paths } = await loadSpec();
    const inline: string[] = [];
    for (const [path, ops] of Object.entries(paths)) {
      for (const [method, op] of Object.entries(ops as Record<string, { requestBody?: Content; responses?: Record<string, Content> }>)) {
        const bodies: [string, Content | undefined][] = [["request", op.requestBody], ...Object.entries(op.responses ?? {})];
        for (const [label, body] of bodies) {
          const schema = body?.content?.["application/json"]?.schema;
          if (schema && !schema.$ref) inline.push(`${method.toUpperCase()} ${path} ${label}`);
        }
      }
    }
    expect(inline).toEqual([]);
  });

  test.each([
    ["/api/v1/assets", "post"],
    ["/api/v1/assets/uploads", "post"],
  ])("%s %s declares X-Project-Id and the errors it produces", async (path, method) => {
    const spec = await loadSpec();
    const op = spec.paths[path][method];
    expect(paramsOf(spec, op)).toContainEqual(
      expect.objectContaining({ name: "X-Project-Id", in: "header", required: false }),
    );
    expect(op.responses).toHaveProperty("400");
    expect(op.responses).toHaveProperty("404");
  });

  test("the operations that start an anonymous session declare X-Session-Id on 201, and no others do", async () => {
    const { paths } = await loadSpec();
    const declaring = Object.entries(paths).flatMap(([path, ops]) => Object.entries(ops)
      .filter(([, op]) => (op.responses["201"] as { headers?: Record<string, unknown> } | undefined)?.headers?.["X-Session-Id"])
      .map(([method]) => `${method.toUpperCase()} ${path}`));
    expect(declaring.sort()).toEqual(["POST /api/v1/assets", "POST /api/v1/assets/uploads"]);
  });

  test("upload routes share one schema per header enum", async () => {
    // oapi-codegen generates one Go type per inline enum per route; a $ref'd
    // schema gives both routes the same ContentEncoding / XSkipExtraction.
    const spec = await loadSpec();
    const { paths, components } = spec;
    for (const path of ["/api/v1/assets", "/api/v1/assets/{id}"]) {
      const params = paramsOf(spec, paths[path].post);
      expect(params.find((p) => p.name === "Content-Encoding")?.schema, path).toEqual({ $ref: "#/components/schemas/ContentEncoding" });
      expect(params.find((p) => p.name === "X-Skip-Extraction")?.schema, path).toEqual({ $ref: "#/components/schemas/XSkipExtraction" });
    }
    expect(components.schemas.ContentEncoding).toEqual({
      type: "string", enum: ["gzip", "identity"], "x-enum-varnames": ["ContentEncodingGzip", "ContentEncodingIdentity"],
    });
    expect(components.schemas).toHaveProperty("XSkipExtraction");
  });

  test("declares every tag an operation uses", async () => {
    const spec = await loadSpec() as Spec & { tags: { name: string }[] };
    const declared = new Set(spec.tags.map((t) => t.name));
    const used = new Set(Object.values(spec.paths).flatMap((ops) => Object.values(ops).flatMap((op) => (op as { tags?: string[] }).tags ?? [])));
    expect([...used].filter((t) => !declared.has(t))).toEqual([]);
  });

  test("documents the health check", async () => {
    const spec = await loadSpec();
    const op = spec.paths["/api/v1/health"]?.get as Operation & { responses: Record<string, { content: Record<string, { schema: unknown }> }> };
    expect(op.responses["200"].content["application/json"].schema).toEqual({ $ref: "#/components/schemas/HealthResponse" });
    expect(spec.components.schemas).toHaveProperty("HealthResponse");
  });

  test("shows both upload session shapes and the NDJSON listing by example", async () => {
    type Media = { examples?: Record<string, { value: unknown }> };
    const { paths } = await loadSpec() as unknown as { paths: Record<string, Record<string, { requestBody?: { content: Record<string, Media> }; responses: Record<string, { content?: Record<string, Media> }> }>> };
    const create = paths["/api/v1/assets/uploads"].post;
    expect(Object.keys(create.requestBody?.content["application/json"].examples ?? {})).toEqual(["single", "stated", "multipart"]);
    expect(Object.keys(create.responses["201"].content?.["application/json"].examples ?? {})).toEqual(["gzip", "single", "multipart"]);
    expect(paths["/api/v1/assets/uploads/{id}/complete"].post.requestBody?.content["application/json"].examples).toHaveProperty("multipart");
    const ndjson = paths["/api/v1/assets/{id}/files"].get.responses["200"].content?.["application/x-ndjson"].examples ?? {};
    expect(typeof ndjson.archive?.value).toBe("string");
  });

  test("publishes the error codes and the stated upload encoding", async () => {
    const spec = await loadSpec() as unknown as { components: { schemas: Record<string, { properties?: Record<string, unknown>; enum?: string[]; "x-extensible-enum"?: string[] }> } };
    expect(spec.components.schemas.Error.properties).toHaveProperty("code");
    const types = spec.components.schemas.EventType.enum;
    expect(types).toEqual(expect.arrayContaining(["asset.access_changed", "asset.active_version_changed"]));
    expect(types).not.toContain("asset.access.changed");
    expect(types).not.toContain("asset.active_version.changed");
    expect(spec.components.schemas.ErrorCode["x-extensible-enum"]).toEqual(["checksum_mismatch", "upload_under_verification", "verification_stopped", "blob_unavailable"]);
    expect(spec.components.schemas.CreateUploadSessionRequest.properties).toHaveProperty("contentEncoding");
    expect(spec.components.schemas.UploadEncoding.enum).toEqual(["gzip", "identity"]);
    expect(spec.components.schemas.FileEntry.properties).toHaveProperty("sha256");
  });

  test("names no product in its title", async () => {
    const spec = await loadSpec() as Spec & { info: { title: string } };
    expect(spec.info.title).toBe("Serve API");
  });

  test.each([
    ["/api/v1/workspaces", "post"],
    ["/api/v1/workspaces/{id}", "delete"],
    ["/api/v1/workspaces/{id}/members", "post"],
    ["/api/v1/workspaces/{id}/members/{userId}", "patch"],
    ["/api/v1/workspaces/{id}/members/{userId}", "delete"],
  ])("%s %s declares 405 for an external directory", async (path, method) => {
    expect((await loadSpec()).paths[path][method].responses).toHaveProperty("405");
  });

  test.each([
    ["/api/v1/workspaces/{id}/members", "post"],
    ["/api/v1/workspaces/{id}/members/{userId}", "patch"],
    ["/api/v1/workspaces/{id}/members/{userId}", "delete"],
  ])("%s %s declares 409 with an error body", async (path, method) => {
    type Response = { $ref?: string; content?: Record<string, { schema: unknown }> };
    const spec = await loadSpec() as Spec & { components: { responses: Record<string, Response> } };
    const declared = spec.paths[path][method].responses["409"] as Response | undefined;
    const response = declared?.$ref ? spec.components.responses[declared.$ref.split("/").pop()!] : declared;
    expect(response?.content?.["application/problem+json"].schema).toEqual({ $ref: "#/components/schemas/Problem" });
  });

  test("sizes, counts and times are int64", async () => {
    const spec = await loadSpec();
    const small = /\.(status|partNumber|depth|schemaVersion|httpStatus|Retry-After)(\.anyOf\.0|\.schema)?$/;
    function check(node: unknown, path: string) {
      if (!node || typeof node !== "object") return;
      if ("type" in node && [node.type].flat().some((t) => t === "number" || t === "integer")) {
        expect([node.type].flat(), path).not.toContain("number");
        if (!small.test(path)) expect(node, path).toHaveProperty("format", "int64");
      }
      for (const [key, child] of Object.entries(node)) check(child, path ? path + "." + key : key);
    }
    check(spec, "");
    expect(spec.components.parameters?.OriginalSizeHeader.schema).toEqual({
      type: "integer", format: "int64", minimum: 0, maximum: Number.MAX_SAFE_INTEGER,
    });
  });

  test("a verification time can be null and a new upload can have zero bytes", async () => {
    const { schemas } = (await loadSpec()).components;
    expect(schemas.SiteHost).toHaveProperty("properties.verifiedAt.anyOf", expect.arrayContaining([{ type: "null" }]));
    expect(schemas.CreateUploadSessionRequest).toHaveProperty("properties.size.minimum", 0);
    expect(createUploadSessionBodySchema.safeParse({ filename: "empty", size: 0 }).success).toBe(true);
  });

  test.each([
    ["post", "/api/v1/projects", "workspace_required"],
    ["get", "/api/v1/projects/{id}/events", "cursor_ahead"],
    ["post", "/api/v1/projects/{id}/webhooks", "webhook_url_refused"],
    ["patch", "/api/v1/projects/{id}/webhooks/{webhookId}", "webhook_url_refused"],
    ["post", "/api/v1/projects/{id}/compat/buckets", "unknown_upstream"],
    ["patch", "/api/v1/projects/{id}/compat/buckets/{bucket}", "unknown_upstream"],
    ["post", "/api/v1/projects/{id}/compat/credentials", "project_without_workspace"],
  ])("%s %s describes %s on 400", async (method, path, code) => {
    const spec = await loadSpec();
    expect(spec.paths[path][method].responses[400]).toMatchObject({ description: expect.stringContaining(code) });
  });

  test("operations describe errors from sign-in, validation and body handling", async () => {
    type Reply = { description: string; $ref?: string };
    const spec = await loadSpec() as Spec & { components: { responses: Record<string, Reply> } };
    const shared = spec.components.responses;
    for (const [path, methods] of Object.entries(spec.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        const at = method + " " + path;
        const description = (status: number) => {
          expect(op.responses, at).toHaveProperty(String(status));
          const reply = op.responses[status] as Reply;
          return reply.$ref ? shared[reply.$ref.split("/").pop()!].description : reply.description;
        };
        expect(op.responses, at).toHaveProperty("500");
        if (path.startsWith("/api/v1/")) {
          expect(description(403), at).toMatch(/Node.*address_blocked/);
          expect(description(500), at).toContain("internal_error");
        }
        if (path === "/api/v1/health") {
          expect(op.security).toEqual([]);
          expect(op.responses).not.toHaveProperty("401");
          continue;
        }
        expect(op.responses, at).toHaveProperty("401");
        if (!path.startsWith("/api/v1/")) continue;
        expect(description(401), at).toContain("invalid_session");
        expect(description(401), at).toContain("invalid_token");
        if (op.security) expect(description(401), at).toContain("authentication_required");
        expect(description(400), at).toContain("invalid_request");
        const body = op.requestBody as { content: Record<string, unknown> } | undefined;
        const json = !!body?.content["application/json"];
        const file = !!body?.content["*/*"];
        expect(415 in op.responses, at).toBe(json || file);
        if (file) expect(description(415), at).toMatch(/Content-Encoding.*unsupported_media_type/);
        if (json) expect(description(400), at).toContain("invalid_json");
        const buffered = method !== "get" && !file;
        expect(408 in op.responses, at).toBe(buffered);
        expect(description(503).includes("server_busy"), at).toBe(buffered);
        if (buffered) {
          expect(description(400), at).toContain("body_incomplete");
          expect(op.responses, at).toHaveProperty("413");
          expect(description(408), at).toContain("body_timeout");
        }
      }
    }
    expect(spec.paths["/api/v1/workspaces/{id}/members"].post.responses).toHaveProperty("404");
  });

  test("every route that binds the caller declares 503, and no other route does", async () => {
    const { paths } = await loadSpec();
    const declares = (path: string) =>
      Object.values(paths[path]).every((op) => "503" in op.responses);
    const bound = Object.keys(paths).filter((p) => p.startsWith("/api/v1/") && !["/api/v1/health", "/api/v1/doc", "/api/v1/docs"].includes(p));
    expect(bound.length).toBeGreaterThan(0);
    for (const path of bound) expect(declares(path), path).toBe(true);
    // /files binds no caller through the middleware. Its own 503 covers password
    // misconfiguration and a directory outage on a restricted read.
    expect(paths["/files/{id}/{path}"].get.responses["503"]).not.toEqual({ $ref: "#/components/responses/TenancyUnavailable" });
  });

  test("every operation with a JSON body declares 413, and the uploads of a file keep their own", async () => {
    const { paths } = await loadSpec();
    const shared = { $ref: "#/components/responses/BodyTooLarge" };
    const json = Object.values(paths).flatMap((item) => Object.values(item))
      .filter((op) => "application/json" in ((op as { requestBody?: { content?: object } }).requestBody?.content ?? {}));
    expect(json.length).toBeGreaterThan(10);
    // These can also exceed a storage quota, and say so.
    const own = json.filter((op) => op.responses["413"] !== undefined && (op.responses["413"] as { $ref?: string }).$ref === undefined);
    expect(own).toEqual([
      paths["/api/v1/assets/uploads"].post, paths["/api/v1/assets/uploads/{id}/complete"].post, paths["/api/v1/assets/{id}/uploads"].post,
    ]);
    for (const op of own) expect(op.responses["413"]).toMatchObject({ description: expect.stringMatching(/^The request body is too large, or .*quota/) });
    for (const op of json) if (!own.includes(op)) expect(op.responses["413"]).toEqual(shared);
    expect(paths["/api/v1/assets"].post.responses["413"]).not.toEqual(shared);
  });

  test("documents file delivery as anonymous, or a delivery token or bearer for a restricted asset", async () => {
    const spec = await loadSpec();
    const op = spec.paths["/files/{id}/{path}"]?.get;
    expect(op).toBeDefined();
    expect(op.responses[404]).toHaveProperty(["content", "text/html"]);
    expect(op.responses[500]).toMatchObject({ content: {
      "text/plain": { schema: { type: "string" } },
      "application/json": { schema: { $ref: "#/components/schemas/Error" } },
    } });
    expect(op.security).toEqual([{}, { serveTokenQuery: [] }, { serveTokenHeader: [] }, { bearerAuth: [] }]);
    expect(paramsOf(spec, op).map((p) => `${p.in}:${p.name}`)).toEqual(
      expect.arrayContaining(["path:id", "path:path", "query:thumb", "header:Range", "header:Accept-Encoding", "header:If-None-Match"]),
    );
    expect(Object.keys(op.responses).sort()).toEqual(["200", "206", "301", "302", "304", "307", "308", "400", "401", "403", "404", "412", "416", "429", "500", "501", "502", "503"]);
  });
});

test("only REST errors use Problem, with an open list of codes", async () => {
  const res = await createApp(docOnlyDeps()).request("/api/v1/doc");
  type Reply = { $ref?: string; content: Record<string, { schema: { $ref: string } }> };
  const spec = await res.json() as {
    paths: Record<string, Record<string, { responses: Record<string, Reply> }>>;
    components: { responses: Record<string, Reply>; schemas: Record<string, { required: string[]; properties: Record<string, unknown> }> };
  };
  expect(spec).toHaveProperty("x-error-codes", ERROR_CODES);
  expect(spec).toHaveProperty("x-error-codes", expect.objectContaining({
    checksum_mismatch: 422, upload_under_verification: 409, verification_stopped: 409, blob_unavailable: 409,
    route_not_found: 404, method_not_allowed: 405, invalid_json: 400, invalid_request: 400,
    body_incomplete: 400, body_timeout: 408, body_too_large: 413, server_busy: 503, internal_error: 500,
  }));
  const problem = spec.components.schemas.Problem;
  expect(problem.properties.errors).toMatchObject({
    type: "array", maxItems: 20, items: { required: expect.arrayContaining(["field", "code", "detail"]) },
  });
  const verification = spec.components.schemas.SiteHostVerificationFailed;
  expect(verification.required).toEqual(expect.arrayContaining(problem.required));
  expect(verification.properties).toMatchObject(problem.properties);
  expect(problem.required.sort()).toEqual(["code", "detail", "status", "title"]);
  expect(problem.properties.code).toEqual({ $ref: "#/components/schemas/ProblemCode" });
  expect(spec.components.schemas.ProblemCode).toMatchObject({ type: "string", "x-extensible-enum": Object.keys(ERROR_CODES) });
  expect(problem.properties.code).not.toHaveProperty("enum");
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const operation of Object.values(item)) {
      for (const [status, response] of Object.entries(operation.responses)) {
        if (Number(status) < 400) continue;
        const { content } = response.$ref ? spec.components.responses[response.$ref.split("/").pop()!] : response;
        if (path.startsWith("/api/v1/")) {
          expect(Object.keys(content), path).toEqual(["application/problem+json"]);
          expect(content["application/problem+json"].schema.$ref).toMatch(/^#\/components\/schemas\/(Problem|SiteHostVerificationFailed)$/);
        } else if (content?.["application/json"]) {
          expect(content["application/json"].schema.$ref).toBe("#/components/schemas/Error");
        }
      }
    }
  }
});
