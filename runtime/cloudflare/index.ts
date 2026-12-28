import { createRequestHandler } from "react-router";
import { createApp } from "../../core/app";
import { buildDeps } from "../../adapters/cloudflare/cloudflare-deps";
import { isSiteHost } from "../../core/site/middleware";
import { classifyCompatHost } from "../../core/compat/hosts";
import { handleScheduled } from "../../core/cleanup/handler";
import { handleEventSchedule } from "../../core/event/scheduled";
import { deliverDue, type DeliveryBudget } from "../../core/webhook/deliver";
import { MIN_GRANT_SECRET_LENGTH } from "../../core/container/grant";
import { handleQueue } from "../../core/extraction/handler";
import { handleThumbnailQueue } from "../../core/thumbnail/handler";
import { toQueueMessages } from "../../adapters/cloudflare/queues";
import { buildingBeyondRequest, createArchiveCache } from "../../core/archive";
import { logged } from "../../core/request-log/log";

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

/** The second trigger in wrangler.toml. Its own invocation, so events and cleanup do not share a subrequest budget. */
const EVENTS_CRON = "5-55/10 * * * *";
/**
 * Six connections may be open at once. With receivers that all take 15 seconds,
 * 200 attempts last 10 of the 15 minutes an invocation has. At about 8
 * subrequests each they stay far below the 10,000 of a paid plan.
 */
const WEBHOOK_BUDGET: DeliveryBudget = { attempts: 200, concurrency: 5 };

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
      classifyCompatHost(host, { api: env.COMPAT_GCS_HOST, objects: env.COMPAT_OBJECTS_HOST, s3: env.COMPAT_S3_HOST }) ||
      isSiteHost(host, { baseUrl: env.BASE_URL, suffix: env.SITE_HOST_SUFFIX })
    ) {
      const answer = () => {
        let deps;
        try {
          deps = buildDeps(env, buildingBeyondRequest(archives, (work) => ctx.waitUntil(work)));
          deps.auth.waitUntil = (work) => ctx.waitUntil(work);
          deps.afterAnswer = (work) => ctx.waitUntil(work);
        } catch (err) {
          console.error(err);
          return Response.json({ error: "Server misconfigured" }, { status: 500 });
        }
        return createApp(deps).fetch(request, env, ctx);
      };
      // `buildDeps` refuses any other value.
      return env.REQUEST_LOG === "true" ? logged({ method: request.method, location: request.cf?.colo }, answer) : answer();
    }

    // Everything else: React Router SSR (UI)
    return requestHandler(request, {
      cloudflare: { env, ctx },
    });
  },

  async scheduled({ cron }, env, _ctx) {
    const deps = buildDeps(env, archives);
    if (cron === EVENTS_CRON) return handleEventSchedule(deps, WEBHOOK_BUDGET);
    if ((env.INTERNAL_API_SECRET ?? "").length < MIN_GRANT_SECRET_LENGTH) {
      console.warn(`INTERNAL_API_SECRET is shorter than ${MIN_GRANT_SECRET_LENGTH} characters, so no extraction starts`);
    }
    await handleScheduled(deps);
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
    if (batch.queue === "reearth-serve-webhooks") {
      if (deps.webhooks) await deliverDue(deps.webhooks, WEBHOOK_BUDGET);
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
