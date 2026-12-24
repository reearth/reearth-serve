import { createRequestHandler } from "react-router";
import { createApp } from "../../core/app";
import { buildDeps } from "../../adapters/cloudflare/cloudflare-deps";
import { isSiteHost } from "../../core/site/middleware";
import { classifyCompatHost } from "../../core/compat/hosts";
import { handleScheduled } from "../../core/cleanup/handler";
import { handleQueue } from "../../core/extraction/handler";
import { handleThumbnailQueue } from "../../core/thumbnail/handler";
import { toQueueMessages } from "../../adapters/cloudflare/queues";
import { buildingBeyondRequest, createArchiveCache } from "../../core/archive";

export { ArchiveExtractorContainer, ThumbnailContainer } from "../../adapters/cloudflare/container";

declare module "react-router" {
  export interface AppLoadContext {
    cloudflare: {
      env: Env;
      ctx: ExecutionContext;
    };
  }
}

const archives = createArchiveCache();

const requestHandler = createRequestHandler(
  () => import("virtual:react-router/server-build"),
  import.meta.env.MODE,
);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // API routes: /api/*, /files/* — plus every path on a site host, whose
    // whole surface is file delivery (ADR-013 B1). Without the host check the
    // React Router UI would answer at `{assetId}.sites.example.net/`.
    //
    // Since B5 the host test is "not the apex" rather than "ends with
    // SITE_HOST_SUFFIX": a customer's own domain looks like any other
    // hostname, so it cannot be recognised here — only a `site_hosts` lookup
    // can, and that lookup lives in the app's middleware. Handing every
    // non-apex host to the app costs an unknown hostname the middleware's
    // plain-text 404 instead of the UI, which is the right answer anyway: a
    // domain somebody pointed at us must not serve the dashboard. The UI, the
    // API, the docs and the health check remain reachable on the apex only.
    const host = request.headers.get("Host") ?? url.host;
    if (
      url.pathname.startsWith("/api/") ||
      url.pathname.startsWith("/files") ||
      classifyCompatHost(host, { api: env.COMPAT_GCS_HOST, objects: env.COMPAT_OBJECTS_HOST }) ||
      isSiteHost(host, { baseUrl: env.BASE_URL, suffix: env.SITE_HOST_SUFFIX })
    ) {
      let deps;
      try {
        deps = buildDeps(env, buildingBeyondRequest(archives, (work) => ctx.waitUntil(work)));
        deps.auth.waitUntil = (work) => ctx.waitUntil(work);
      } catch (err) {
        console.error(err);
        return Response.json({ error: "Server misconfigured" }, { status: 500 });
      }
      return createApp(deps).fetch(request, env, ctx);
    }

    // Everything else: React Router SSR (UI)
    return requestHandler(request, {
      cloudflare: { env, ctx },
    });
  },

  async scheduled(_event, env, _ctx) {
    await handleScheduled(buildDeps(env, archives));
  },

  async queue(batch: MessageBatch, env: Env, _ctx: ExecutionContext) {
    const deps = buildDeps(env, archives);
    if (batch.queue === "reearth-serve-thumbnail") {
      await handleThumbnailQueue(
        toQueueMessages(batch as MessageBatch<import("../../core/thumbnail/queue").ThumbnailMessage>),
        deps,
      );
      return;
    }
    // Default: extraction queue (covers the original single-queue deployment
    // where batch.queue may be undefined under older wrangler builds).
    await handleQueue(
      toQueueMessages(batch as MessageBatch<import("../../core/extraction/handler").ExtractionMessage>),
      deps,
    );
  },
} satisfies ExportedHandler<Env>;
