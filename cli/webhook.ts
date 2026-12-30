import type { Command } from "commander";
import type { z } from "zod";
import { isEventFilter, isEventType, samplePayload, type EventFilter } from "../core/event/model";
import type { EventListResponse } from "../shared/events";
import { PATHS } from "../shared/paths";
import type {
  updateWebhookBodySchema, webhookDeliveryListResponseSchema, webhookDeliveryResponseSchema, webhookDeliverySchema,
  webhookEndpointSchema, webhookListResponseSchema, webhookReplayResponseSchema, webhookResponseSchema, webhookSecretResponseSchema,
} from "../shared/webhooks";
import { eventsPath } from "./event";
import { apiDelete, apiGet, apiPatch, apiPost, CliError, output } from "./helpers";
import { requireProject } from "./project-option";
import { forward, localReceiver, LOCAL_SECRET_ENV, type Receiver } from "./webhook-forward";
import { listen } from "./webhook-listen";

type Webhook = z.infer<typeof webhookEndpointSchema>;
type Delivery = z.infer<typeof webhookDeliverySchema>;
type WithProject = { project?: string };

const PROJECT_OPTION = ["--project <id>", "Project ID (defaults to current project)"] as const;
const EVENTS_HELP = "Event types separated by commas, prefixes such as \"asset.version.*\", or \"*\"";
const LOCAL_SECRET_HELP = `Signed with the secret in ${LOCAL_SECRET_ENV}, or with a new one that is printed.`;

function webhooksPath(project: string | undefined): string {
  return `${PATHS.project(encodeURIComponent(requireProject(project)))}/webhooks`;
}

const webhookPath = (project: string | undefined, id: string) => `${webhooksPath(project)}/${encodeURIComponent(id)}`;

export function parseFilters(list: string): EventFilter[] {
  const filters = list.split(",").map((filter) => filter.trim()).filter((filter) => filter !== "");
  const unknown = filters.find((filter) => !isEventFilter(filter));
  if (unknown !== undefined) throw new Error(`Unknown event type: ${unknown}`);
  if (filters.length === 0) throw new Error("--events needs at least one event type");
  return filters;
}

const time = (at: number) => new Date(at).toISOString();

export function formatWebhook(w: Webhook): string {
  const lines = [
    `ID:          ${w.id}`,
    `URL:         ${w.url}`,
    `Events:      ${w.events.join(", ")}`,
    `Enabled:     ${w.enabled ? "yes" : `no (${w.disabledReason ?? "manual"})`}`,
  ];
  // Somebody else wrote it, and a control character in it would reach the terminal.
  if (w.description) lines.push(`Description: ${w.description.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "")}`);
  if (w.failingSince != null) lines.push(`Failing:     ${w.consecutiveFailures} in a row since ${time(w.failingSince)}`);
  if (w.previousSecretUntil != null) lines.push(`Old secret:  also signs until ${time(w.previousSecretUntil)}`);
  lines.push(`Created:     ${time(w.createdAt)}`);
  return lines.join("\n");
}

export function formatDelivery(d: Delivery): string {
  const result = [d.httpStatus, d.error].filter((part) => part != null).join(" ");
  const suffix = result ? ` (${result})` : "";
  const next = d.nextAttemptAt == null ? "" : `  next ${time(d.nextAttemptAt)}`;
  if (d.leftOut > 0) return `${time(d.createdAt)}  ${d.leftOut} deliveries left out until ${time(d.updatedAt)}, from ${d.eventId} on${suffix}`;
  return `${time(d.createdAt)}  ${d.eventType}  ${d.eventId}  ${d.status}${suffix}  attempts ${d.attempts}${next}`;
}

/** One from the environment is known already, and would end up in a log. */
function showNewSecret({ secret }: Receiver): void {
  if (!process.env[LOCAL_SECRET_ENV]) console.error(`Signing secret: ${secret}`);
}

export function registerWebhookCommands(program: Command, webhook: Command): void {
  const globals = () => program.opts<{ endpoint: string; json: boolean }>();
  const show = <T>(answer: T, text: (answer: T) => string) => output(globals().json ? answer : text(answer), globals().json);
  const showWithSecret = (answer: z.infer<typeof webhookSecretResponseSchema>) =>
    show(answer, ({ webhook: w, secret }) => `${formatWebhook(w)}\n\nSecret:      ${secret}\nIt is not shown again.`);

  webhook
    .command("create")
    .description("Create a webhook and print its signing secret")
    .requiredOption("--url <url>", "https URL that receives the events")
    .requiredOption("--events <list>", EVENTS_HELP)
    .option("--description <text>", "Description")
    .option(...PROJECT_OPTION)
    .action(async ({ project, url, events, description }: WithProject & { url: string; events: string; description?: string }) => {
      showWithSecret(await apiPost(globals().endpoint, webhooksPath(project), { url, events: parseFilters(events), description }));
    });

  webhook
    .command("list")
    .description("List the webhooks of a project")
    .option(...PROJECT_OPTION)
    .action(async ({ project }: WithProject) => {
      const answer = await apiGet<z.infer<typeof webhookListResponseSchema>>(globals().endpoint, webhooksPath(project));
      show(answer, ({ webhooks }) => webhooks.map(formatWebhook).join("\n\n") || "No webhooks.");
    });

  webhook
    .command("get")
    .description("Show a webhook")
    .argument("<webhook>", "Webhook ID")
    .option(...PROJECT_OPTION)
    .action(async (id: string, { project }: WithProject) => {
      const answer = await apiGet<z.infer<typeof webhookResponseSchema>>(globals().endpoint, webhookPath(project, id));
      show(answer, (a) => formatWebhook(a.webhook));
    });

  const patch = async (id: string, project: string | undefined, body: z.infer<typeof updateWebhookBodySchema>) => {
    const answer = await apiPatch<z.infer<typeof webhookResponseSchema>>(globals().endpoint, webhookPath(project, id), body);
    show(answer, (a) => formatWebhook(a.webhook));
  };

  webhook
    .command("update")
    .description("Change a webhook")
    .argument("<webhook>", "Webhook ID")
    .option("--url <url>", "https URL that receives the events")
    .option("--events <list>", EVENTS_HELP)
    .option("--description <text>", "Description (empty to remove it)")
    .option(...PROJECT_OPTION)
    .action(async (id: string, { project, url, events, description }: WithProject & { url?: string; events?: string; description?: string }) => {
      if (url === undefined && events === undefined && description === undefined) {
        throw new Error("Nothing to change. Pass --url, --events or --description");
      }
      await patch(id, project, { url, description, events: events === undefined ? undefined : parseFilters(events) });
    });

  for (const [name, enabled, description] of [
    ["enable", true, "Turn a webhook on and clear its failure count"],
    ["disable", false, "Turn a webhook off and end the deliveries it is still owed"],
  ] as const) {
    webhook
      .command(name)
      .description(description)
      .argument("<webhook>", "Webhook ID")
      .option(...PROJECT_OPTION)
      .action((id: string, { project }: WithProject) => patch(id, project, { enabled }));
  }

  webhook
    .command("delete")
    .description("Delete a webhook and its delivery log")
    .argument("<webhook>", "Webhook ID")
    .option(...PROJECT_OPTION)
    .action(async (id: string, { project }: WithProject) => {
      await apiDelete(globals().endpoint, webhookPath(project, id));
      show({ deleted: id }, () => `Deleted ${id}`);
    });

  webhook
    .command("rotate-secret")
    .description("Make a new signing secret. The one it replaces also signs for 24 hours, an older one no longer does")
    .argument("<webhook>", "Webhook ID")
    .option(...PROJECT_OPTION)
    .action(async (id: string, { project }: WithProject) => {
      showWithSecret(await apiPost(globals().endpoint, `${webhookPath(project, id)}/rotate-secret`));
    });

  webhook
    .command("deliveries")
    .description("Show the delivery log of a webhook, newest first")
    .argument("<webhook>", "Webhook ID")
    .option("--status <status>", "pending, succeeded or failed")
    .option("--limit <n>", "Page size, at most 100", "20")
    .option("--cursor <cursor>", "Go on from the page before")
    .option(...PROJECT_OPTION)
    .action(async (id: string, { project, ...query }: WithProject & { status?: string; limit?: string; cursor?: string }) => {
      const params = new URLSearchParams(Object.entries(query).filter((entry): entry is [string, string] => entry[1] !== undefined));
      const answer = await apiGet<z.infer<typeof webhookDeliveryListResponseSchema>>(
        globals().endpoint, `${webhookPath(project, id)}/deliveries?${params}`,
      );
      show(answer, ({ deliveries, cursor }) =>
        (deliveries.map(formatDelivery).join("\n") || "No deliveries.") + (cursor ? `\n\nMore: --cursor ${cursor}` : ""));
    });

  webhook
    .command("listen")
    .description(`Forward the project's new events to a receiver on this machine. ${LOCAL_SECRET_HELP}`)
    .requiredOption("--forward-to <url>", "URL of the receiver, e.g. http://localhost:3000/hook")
    .option("--events <list>", EVENTS_HELP, "*")
    .option(...PROJECT_OPTION)
    .action(async ({ project, forwardTo, events }: WithProject & { forwardTo: string; events: string }) => {
      const { endpoint, json } = globals();
      const projectId = requireProject(project);
      const filters = parseFilters(events);
      const receiver = localReceiver(forwardTo);
      const stop = new AbortController();
      process.once("SIGINT", () => stop.abort());
      console.error(`Forwarding events to ${receiver.url}`);
      showNewSecret(receiver);
      await listen(filters, {
        page: (cursor) => apiGet<EventListResponse>(endpoint, eventsPath(projectId, { order: "asc", limit: "200", cursor })),
        forward: (payload) => forward(receiver, payload),
        report: (event, { result, durationMs }) => console.log(json
          ? JSON.stringify({ event, result, durationMs })
          : `${event.timestamp}  ${event.type}  ${event.id}  -> ${result} (${durationMs} ms)`),
        warn: (message) => console.error(message),
        signal: stop.signal,
      });
    });

  webhook
    .command("trigger")
    .description(`Send a made-up event to a webhook, or to a receiver on this machine. ${LOCAL_SECRET_HELP}`)
    .argument("<type>", "Event type, e.g. asset.version.created")
    .option("--to <webhook>", "Webhook ID: Serve sends it")
    .option("--forward-to <url>", "URL of a local receiver: this command sends it, and Serve is not asked")
    .option(...PROJECT_OPTION)
    .action(async (type: string, { project, to, forwardTo }: WithProject & { to?: string; forwardTo?: string }) => {
      if (!isEventType(type)) throw new Error(`Unknown event type: ${type}`);
      if ((to === undefined) === (forwardTo === undefined)) throw new Error("Pass either --to <webhook> or --forward-to <url>");
      if (to !== undefined) {
        const answer = await apiPost<z.infer<typeof webhookDeliveryResponseSchema>>(globals().endpoint, `${webhookPath(project, to)}/test`, { type });
        return show(answer, ({ delivery }) => `Queued ${delivery.id}. See: reearth-serve webhook deliveries ${to}`);
      }
      const receiver = localReceiver(forwardTo ?? "");
      showNewSecret(receiver);
      const payload = samplePayload(type, {
        id: `evt_${crypto.randomUUID().replaceAll("-", "")}`, projectId: project ?? "local", timestamp: Date.now(),
      });
      const forwarded = await forward(receiver, payload);
      if (!forwarded.ok && globals().json) {
        throw new CliError(`Delivery failed: ${forwarded.result}`, {
          event: payload, ...forwarded, status: Number(forwarded.result) || undefined,
        });
      }
      show({ event: payload, ...forwarded }, ({ result, durationMs }) => `${type}  ${payload.id}  -> ${result} (${durationMs} ms)`);
      if (!forwarded.ok) process.exitCode = 1;
    });

  webhook
    .command("replay")
    .description("Send past events to a webhook again, at most 100 in one call")
    .argument("[events...]", "Event IDs")
    .requiredOption("--to <webhook>", "Webhook ID")
    .option("--failed", "Instead of IDs: the events whose last delivery to this webhook failed")
    .option("--after <time>", "With --failed: only deliveries made from this time on, e.g. 2026-12-01T00:00:00Z")
    .option(...PROJECT_OPTION)
    .action(async (eventIds: string[], { project, to, failed, after }: WithProject & { to: string; failed?: boolean; after?: string }) => {
      if (eventIds.length > 0 === Boolean(failed)) throw new Error("Pass either event IDs or --failed");
      if (after !== undefined && !failed) throw new Error("--after needs --failed");
      if (after !== undefined && Number.isNaN(Date.parse(after))) throw new Error("--after takes a time such as 2026-12-01T00:00:00Z");
      const body = failed ? { filter: { status: "failed", after: after === undefined ? undefined : Date.parse(after) } } : { eventIds };
      const answer = await apiPost<z.infer<typeof webhookReplayResponseSchema>>(globals().endpoint, `${webhookPath(project, to)}/replay`, body);
      show(answer, ({ deliveries }) => `Queued ${deliveries.length} deliveries.`);
      const missing = failed ? 0 : new Set(eventIds).size - answer.deliveries.length;
      if (missing > 0) console.error(`${missing} event(s) are not in the project's live log and were left out.`);
    });
}
