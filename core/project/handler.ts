import { notFoundResponse, problem } from "../errors";
import { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { param, query, jsonBody } from "../request";
import type { AppEnv } from "../types";
import { createProject, listProjects } from "./usecase";
import { accessCtx, authorizeProject, authorizeWorkspace, deniedResponse, ownerIdOf } from "../auth/access";
import { WorkspaceGone } from "../workspace/repository";
import {
  projectResponseSchema, projectDetailResponseSchema, projectListResponseSchema, idParamSchema, projectListQuerySchema, createProjectBodySchema,
} from "../../shared/openapi";
import { registerProjectHostRoutes } from "../site/handler";
import { registerProjectCompatRoutes } from "../compat/handler";
import { registerProjectEventRoutes } from "../event/handler";
import { registerProjectWebhookRoutes } from "../webhook/handler";
import { WebhookService } from "../webhook/service";
import { jsonError, jsonResponse } from "../openapi";
import { projectUsageScope } from "../usage/scope";

export const projectGuards = new Hono<AppEnv>();
export const projectRoutes = new Hono<AppEnv>();

// Site hosts across the project (ADR-013 B6). Registered from core/site so the
// whole hosts API reads in one file.
registerProjectHostRoutes(projectRoutes);
registerProjectCompatRoutes(projectRoutes);
registerProjectEventRoutes(projectRoutes, (c) => c.get("eventLog").store);
registerProjectWebhookRoutes(projectRoutes, (c) => {
  const webhooks = c.get("webhooks");
  return webhooks && new WebhookService(webhooks);
}, projectGuards);

projectRoutes.get("/",
  describeRoute({
    tags: ["Projects"],
    summary: "List projects",
    description: "List projects you created that have no workspace or are in a workspace you still belong to. " +
      "With workspaceId, list all projects in that workspace. Service clients must send workspaceId or they get an empty list. " +
      "Newest first, then by descending ID. Unlike assets and jobs, the default and maximum page size is 200.",
    responses: {
      200: jsonResponse("Project list", projectListResponseSchema),
      400: jsonError("Bad request"),
      401: jsonError("Authentication required"),
      404: jsonError("Workspace not found"),
    },
  }),
  query(projectListQuerySchema),
  async (c) => {
    const user = c.get("user");
    if (!user) {
      return problem(c, "authentication_required", "Authentication required");
    }

    const projects = c.get("projects");
    const { workspaceId, ...page } = c.req.valid("query");
    if (workspaceId) {
      const access = await authorizeWorkspace(accessCtx(c), workspaceId, "read");
      if (!access.ok) return deniedResponse(c, access, { notFound: "workspace_not_found" });
      return c.json(await listProjects(projects, { kind: "workspace", workspaceId }, page));
    }
    if (user.clientId) return c.json({ projects: [] });
    const memberOf = (await c.get("tenancy").members.listForCaller()).map((m) => m.workspaceId);
    return c.json(await listProjects(projects, {
      kind: "created", ownerId: user.id, withoutWorkspace: ownerIdOf(user) !== null, memberOf,
    }, page));
  },
);

projectRoutes.post("/",
  describeRoute({
    tags: ["Projects"],
    summary: "Create a project",
    responses: {
      201: jsonResponse("Project created", projectResponseSchema),
      400: jsonError("This directory requires a workspace for the project (`workspace_required`)"),
      401: jsonError("Authentication required"),
      403: jsonError("Forbidden"),
      404: jsonError("Workspace not found"),
    },
  }),
  jsonBody(createProjectBodySchema),
  async (c) => {
    const user = c.get("user");
    if (!user) {
      return problem(c, "authentication_required", "Authentication required");
    }

    const body = c.req.valid("json");
    if (!body.workspaceId && !c.get("tenancy").admin) {
      return problem(c, "workspace_required", "workspaceId is required");
    }
    if (body.workspaceId) {
      const access = await authorizeWorkspace(accessCtx(c), body.workspaceId, "create_project");
      if (!access.ok) return deniedResponse(c, access, { notFound: "workspace_not_found", forbiddenAs: 403 });
    }

    const projects = c.get("projects");
    // An external directory's workspaces have no row here.
    const workspaceMustExist = Boolean(body.workspaceId && c.get("tenancy").admin);
    try {
      const project = await createProject(projects, body.name, user.id, body.workspaceId, { workspaceMustExist });
      return c.json({ project }, 201);
    } catch (e) {
      if (e instanceof WorkspaceGone) return notFoundResponse(c, "workspace_not_found");
      throw e;
    }
  },
);

projectRoutes.get("/:id",
  describeRoute({
    tags: ["Projects"],
    summary: "Get project",
    responses: {
      200: jsonResponse("Project details", projectDetailResponseSchema),
      401: jsonError("Authentication required"),
      404: jsonError("Project not found"),
    },
  }),
  param(idParamSchema),
  async (c) => {
    const user = c.get("user");
    if (!user) {
      return problem(c, "authentication_required", "Authentication required");
    }

    const { id } = c.req.valid("param");
    // The counter is read beside the access decision to save a round trip.
    const [access, storageUsage] = await Promise.all([
      authorizeProject(accessCtx(c), id, "read"),
      c.get("storageUsage").get(projectUsageScope(id)),
    ]);
    if (!access.ok) return deniedResponse(c, access, { notFound: "project_not_found" });
    return c.json({ project: { ...access.value, storageUsage } });
  },
);

projectRoutes.delete("/:id",
  describeRoute({
    tags: ["Projects"],
    summary: "Delete project",
    responses: {
      204: { description: "Project deleted" },
      401: jsonError("Authentication required"),
      404: jsonError("Project not found"),
      409: jsonError("Project still has assets"),
    },
  }),
  param(idParamSchema),
  async (c) => {
    const user = c.get("user");
    if (!user) {
      return problem(c, "authentication_required", "Authentication required");
    }

    const access = await authorizeProject(accessCtx(c), c.req.valid("param").id, "delete");
    if (!access.ok) return deniedResponse(c, access, { notFound: "project_not_found" });
    if ((await c.get("projects").delete(access.value.id)) === "has_assets") {
      return problem(c, "project_not_empty", "Project still has assets");
    }
    return c.body(null, 204);
  },
);
