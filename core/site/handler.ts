/**
 * The site-hosts API (ADR-013 B6).
 *
 * ```
 * GET    /api/v1/assets/:id/hosts
 * POST   /api/v1/assets/:id/hosts   {hostname, kind?}
 * PATCH  /api/v1/assets/:id/hosts/:hostname   {disabled?, previews?}
 * DELETE /api/v1/assets/:id/hosts/:hostname
 * GET    /api/v1/projects/:id/hosts
 * ```
 *
 * The asset routes hang off `assetRoutes` and the project one off
 * `projectRoutes`; both live here so the whole surface of one feature reads in
 * one file. Authorization is the asset's: `authorizeAsset` with the
 * `manage_hosts` action, which is editor-and-above (the same rule as an asset
 * update), so a viewer can list names but not claim or release one.
 */

import { notFoundResponse, problem, type Refusal } from "../errors";
import type { Hono } from "hono";
import { jsonError } from "../openapi";
import { describeRoute, resolver } from "hono-openapi";
import { param, jsonBody, query } from "../request";
import type { Context } from "hono";
import type { AppEnv, Deps } from "../types";
import { accessCtx, authorizeAsset, authorizeProject, deniedResponse } from "../auth/access";
import { getAssetMetadata } from "../asset/usecase";
import type { SiteHost as SiteHostRow } from "./repository";
import {
  claimSiteHost, cnameTarget, getAssetSiteHost, listAssetSiteHosts,
  listProjectSiteHosts, refreshCertificateStatus, releaseSiteHost, siteHostUrl,
  updateSiteHost, verifySiteHost, VERIFY_ATTEMPT_WINDOW_SECONDS, type SiteHostDeps,
} from "./usecase";
import { customHostInstructions, type CustomHostInstructions } from "./custom";
import type { SiteHost as SiteHostDto } from "../../shared/api";
import {
  claimSiteHostBodySchema, idParamSchema, projectHostsQuerySchema,
  siteHostListResponseSchema, siteHostParamSchema, siteHostResponseSchema,
  siteHostVerificationFailedSchema, updateSiteHostBodySchema,
} from "../../shared/openapi";

export type SiteHostSources = Pick<
  Deps, "siteHosts" | "cache" | "siteHostSuffix" | "baseUrl" | "dns" | "customHostnames" | "siteFallbackOrigin"
>;

export function siteHostDepsFrom(d: SiteHostSources): SiteHostDeps {
  return {
    hosts: d.siteHosts,
    cache: d.cache,
    suffix: d.siteHostSuffix,
    baseUrl: d.baseUrl,
    dns: d.dns,
    provisioner: d.customHostnames,
    fallbackOrigin: d.siteFallbackOrigin,
  };
}

export function siteHostDeps(c: Context<AppEnv>): SiteHostDeps {
  return siteHostDepsFrom({
    siteHosts: c.get("siteHosts"),
    cache: c.get("cache"),
    siteHostSuffix: c.get("siteHostSuffix"),
    baseUrl: c.get("baseUrl"),
    dns: c.get("dns"),
    customHostnames: c.get("customHostnames"),
    siteFallbackOrigin: c.get("siteFallbackOrigin"),
  });
}

/** The row as the API shows it: internal-only columns dropped, URL added. */
export function toSiteHostDto(host: SiteHostRow, baseUrl: string): SiteHostDto {
  return {
    hostname: host.hostname,
    assetId: host.assetId,
    projectId: host.projectId,
    kind: host.kind,
    previews: host.previews,
    previewsOriginal: host.previews && host.previewsOriginal === true,
    verifiedAt: host.verifiedAt,
    certificateStatus: host.certificateStatus,
    disabledAt: host.disabledAt,
    releasedAt: host.releasedAt,
    createdAt: host.createdAt,
    url: siteHostUrl(host.hostname, baseUrl),
  };
}

/**
 * The DNS the customer still has to publish (ADR-013 B5), or nothing.
 *
 * Shown while a custom row is unverified and left out once it is: after
 * verification there is nothing left to publish.
 */
function pendingInstructions(
  host: SiteHostRow,
  deps: SiteHostDeps,
): CustomHostInstructions | Record<string, never> {
  if (host.kind !== "custom" || host.verifiedAt !== null) return {};
  return customHostInstructions(host, cnameTarget(deps));
}

function hostProblem(c: Context<AppEnv>, refusal: Refusal) {
  if (refusal.code === "rate_limited") c.header("Retry-After", String(VERIFY_ATTEMPT_WINDOW_SECONDS));
  return problem(c, refusal.code, refusal.detail);
}

export function registerAssetHostRoutes(app: Hono<AppEnv>) {
  app.get("/:id/hosts",
    describeRoute({
      tags: ["Assets"],
      summary: "List site hosts of an asset",
      description: "Named hosts (ADR-013 B2) currently pointing at this asset. Released names are not listed.",
      responses: {
        200: { description: "Host list", content: { "application/json": { schema: resolver(siteHostListResponseSchema) } } },
        404: jsonError("Asset not found"),
      },
    }),
    param(idParamSchema),
    async (c) => {
      const access = await authorizeAsset(accessCtx(c), await getAssetMetadata(c.get("metadata"), c.req.valid("param").id), "read_asset");
      if (!access.ok) return deniedResponse(c, access, { notFound: "asset_not_found" });
      const asset = access.value;
      const hosts = await listAssetSiteHosts(siteHostDeps(c), asset.id);
      return c.json({ hosts: hosts.map((h) => toSiteHostDto(h, c.get("baseUrl"))) });
    },
  );

  app.post("/:id/hosts",
    describeRoute({
      tags: ["Assets"],
      summary: "Claim a site host for an asset",
      description:
        "Claims a name (ADR-013 B2) or registers a custom domain (B5). For `subdomain`, " +
        "`hostname` may be the bare label or the full host. Only the same project can reclaim a released subdomain. " +
        "For `custom` it is the whole " +
        "hostname the customer owns; the response carries the TXT record to publish and " +
        "the CNAME target, and the host does not resolve until `POST …/verify` passes. " +
        "A domain that another project claimed but did not verify can be claimed once this " +
        "project's TXT record is published. Until then the 409 names that record. " +
        "Project archive assets only; editor or above; 20 active names per project. " +
        "A new subdomain requires fewer than 100 released subdomains and fewer than 20 active hosts. " +
        "Reclaiming moves a released subdomain to active. Releasing it does the reverse. " +
        "At 119 subdomains in total, an operator must free at least one before the project can claim a new name.",
      responses: {
        201: { description: "Host claimed", content: { "application/json": { schema: resolver(siteHostResponseSchema) } } },
        400: jsonError("Name invalid (`name_invalid`) or reserved (`name_reserved`), or the asset is not an archive (`asset_not_archive`) or has no project (`asset_without_project`)"),
        404: jsonError("Asset not found"),
        409: jsonError("Name taken, custom domain on cooldown, or project name limit reached"),
        429: jsonError("Too many verification attempts. Retry-After gives the wait in seconds."),
        501: jsonError("Site hosts are not enabled on this server"),
      },
    }),
    param(idParamSchema),
    jsonBody(claimSiteHostBodySchema),
    async (c) => {
      const access = await authorizeAsset(accessCtx(c), await getAssetMetadata(c.get("metadata"), c.req.valid("param").id), "manage_hosts");
      if (!access.ok) return deniedResponse(c, access, { notFound: "asset_not_found" });
      const asset = access.value;

      const deps = siteHostDeps(c);
      const body = c.req.valid("json");
      const result = await claimSiteHost(deps, {
        asset,
        hostname: body.hostname,
        kind: body.kind,
        userId: c.get("user")?.id ?? null,
      });
      if (!result.ok) return hostProblem(c, result);

      const host = toSiteHostDto(result.host, c.get("baseUrl"));
      return c.json(
        { host, siteUrl: host.url, ...pendingInstructions(result.host, deps) },
        201,
      );
    },
  );

  app.get("/:id/hosts/:hostname",
    describeRoute({
      tags: ["Assets"],
      summary: "Get one site host of an asset",
      description:
        "The row, plus — while a custom domain (ADR-013 B5) is unverified — the TXT record " +
        "to publish and the CNAME target. On a verified custom domain whose certificate is " +
        "not active yet, the status is refreshed from the provider before answering.",
      responses: {
        200: { description: "The host", content: { "application/json": { schema: resolver(siteHostResponseSchema) } } },
        404: jsonError("Asset or host not found"),
      },
    }),
    param(siteHostParamSchema),
    async (c) => {
      const { id, hostname } = c.req.valid("param");
      const access = await authorizeAsset(accessCtx(c), await getAssetMetadata(c.get("metadata"), id), "read_asset");
      if (!access.ok) return deniedResponse(c, access, { notFound: "asset_not_found" });
      const asset = access.value;

      const deps = siteHostDeps(c);
      const row = await getAssetSiteHost(deps, { assetId: asset.id, hostname });
      if (!row) return notFoundResponse(c, "host_not_found");

      // One provider call, and only while something is still outstanding: it
      // is what turns "pending" into "active" without the operator polling.
      const fresh = await refreshCertificateStatus(deps, row);
      if (!fresh) return notFoundResponse(c, "host_not_found");
      const host = toSiteHostDto(fresh, c.get("baseUrl"));
      return c.json({ host, siteUrl: host.url, ...pendingInstructions(fresh, deps) }, 200);
    },
  );

  app.post("/:id/hosts/:hostname/verify",
    describeRoute({
      tags: ["Assets"],
      summary: "Verify a custom domain",
      description:
        "Looks up `TXT _reearth-serve-verify.<hostname>` (ADR-013 B5). When it carries this " +
        "row's token the host is verified, certificate issuance starts and the domain begins " +
        "resolving; otherwise the record to publish is returned with a 409. Attempts are rate " +
        "limited per project and hostname. Verifying an already-verified domain refreshes its certificate " +
        "status.",
      responses: {
        200: { description: "Verified", content: { "application/json": { schema: resolver(siteHostResponseSchema) } } },
        400: jsonError("Not a custom domain (`not_custom_domain`)"),
        404: jsonError("Asset or host not found"),
        409: { description: "The verification record was not found", content: { "application/problem+json": { schema: resolver(siteHostVerificationFailedSchema) } } },
        429: jsonError("Too many verification attempts. Retry-After gives the wait in seconds."),
      },
    }),
    param(siteHostParamSchema),
    async (c) => {
      const { id, hostname } = c.req.valid("param");
      // Verification publishes a hostname, so it is a change to the asset's
      // site, not a read of it: the same bar as claim and release.
      const access = await authorizeAsset(accessCtx(c), await getAssetMetadata(c.get("metadata"), id), "manage_hosts");
      if (!access.ok) return deniedResponse(c, access, { notFound: "asset_not_found" });
      const asset = access.value;

      const deps = siteHostDeps(c);
      const result = await verifySiteHost(deps, { assetId: asset.id, hostname });
      if (!result.ok) {
        if (result.code !== "domain_not_verified") return hostProblem(c, result);
        const row = await getAssetSiteHost(deps, { assetId: asset.id, hostname });
        return problem(c, result.code, result.detail, row ? customHostInstructions(row, cnameTarget(deps)) : undefined);
      }

      const host = toSiteHostDto(result.host, c.get("baseUrl"));
      return c.json({ host, siteUrl: host.url }, 200);
    },
  );

  app.patch("/:id/hosts/:hostname",
    describeRoute({
      tags: ["Assets"],
      summary: "Update a site host's publish state or preview flag",
      description:
        "Disables or enables a name (ADR-013 B3) and toggles `v{n}--` / `latest--` " +
        "preview hosts (B4). Turning previews on also covers `v0--`, the asset's first upload, once it " +
        "has a version 0 (ADR-005). A disabled name is held and answers 503. Released names " +
        "cannot be updated.",
      responses: {
        200: { description: "Host updated", content: { "application/json": { schema: resolver(siteHostResponseSchema) } } },
        400: jsonError("Neither field was given, or previews were asked for on a custom domain (`previews_unavailable`)"),
        404: jsonError("Asset or host not found"),
        409: jsonError("The name has been released"),
      },
    }),
    param(siteHostParamSchema),
    jsonBody(updateSiteHostBodySchema),
    async (c) => {
      const { id, hostname } = c.req.valid("param");
      // Same bar as claiming and releasing: taking a public site down is a
      // change to it, not a read of it.
      const access = await authorizeAsset(accessCtx(c), await getAssetMetadata(c.get("metadata"), id), "manage_hosts");
      if (!access.ok) return deniedResponse(c, access, { notFound: "asset_not_found" });
      const asset = access.value;

      const body = c.req.valid("json");
      const result = await updateSiteHost(siteHostDeps(c), {
        assetId: asset.id,
        projectId: asset.projectId,
        hostname,
        disabled: body.disabled,
        previews: body.previews,
      });
      if (!result.ok) return problem(c, result.code, result.detail);

      const host = toSiteHostDto(result.host, c.get("baseUrl"));
      return c.json({ host, siteUrl: host.url }, 200);
    },
  );

  app.delete("/:id/hosts/:hostname",
    describeRoute({
      tags: ["Assets"],
      summary: "Release a site host",
      description:
        "A released subdomain answers 410 until the same project claims it again. " +
        "A verified custom domain is held for 30 days. An unverified one is free immediately.",
      responses: {
        204: { description: "Host released" },
        404: jsonError("Asset or host not found"),
      },
    }),
    param(siteHostParamSchema),
    async (c) => {
      const { id, hostname } = c.req.valid("param");
      const access = await authorizeAsset(accessCtx(c), await getAssetMetadata(c.get("metadata"), id), "manage_hosts");
      if (!access.ok) return deniedResponse(c, access, { notFound: "asset_not_found" });
      const asset = access.value;

      const result = await releaseSiteHost(siteHostDeps(c), { assetId: asset.id, hostname });
      if (!result.ok) return problem(c, result.code, result.detail);
      return c.body(null, 204);
    },
  );
}

export function registerProjectHostRoutes(app: Hono<AppEnv>) {
  app.get("/:id/hosts",
    describeRoute({
      tags: ["Projects"],
      summary: "List site hosts of a project",
      description: "By default, lists active hosts. Set released=true for held subdomains and verified custom " +
        "domains released in the last 30 days, newest release first.",
      responses: {
        200: { description: "Hosts in the project", content: { "application/json": { schema: resolver(siteHostListResponseSchema) } } },
        400: jsonError("Invalid released filter"),
        401: jsonError("Authentication required"),
        404: jsonError("Project not found"),
      },
    }),
    param(idParamSchema),
    query(projectHostsQuerySchema),
    async (c) => {
      const user = c.get("user");
      if (!user) return problem(c, "authentication_required", "Authentication required");

      // Same visibility rule and the same 404 as GET /projects/:id, so the
      // endpoint does not confirm that a project exists.
      const access = await authorizeProject(accessCtx(c), c.req.valid("param").id, "read");
      if (!access.ok) return deniedResponse(c, access, { notFound: "project_not_found" });
      const project = access.value;

      const hosts = await listProjectSiteHosts(siteHostDeps(c), project.id, c.req.valid("query").released === "true");
      return c.json({ hosts: hosts.map((h) => toSiteHostDto(h, c.get("baseUrl"))) });
    },
  );
}
