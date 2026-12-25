import { eventPayload, samplePayload } from "../event/model";
import type { JobQueue } from "../queue/port";
import { MAX_ATTEMPTS, MAX_RETRY_AFTER_MS, RETRY_DELAYS_MS, RETRY_JITTER, SLOTS_KEPT_FROM_SLOW, SLOW_ATTEMPT_MS, type DeliveryError } from "./model";
import type { ClaimedDelivery, Outbound, Settlement, WebhookStore } from "./repository";
import { signatureHeaders, type SigningSecret, type WebhookSecretBox } from "./secret";
import type { TargetPolicy } from "./target";
import type { AttemptOutcome, WebhookTransport } from "./transport";

/** "Look now." What is owed is in the database, so a lost or repeated wake does no harm. */
export type WebhookWake = { kind: "webhook-wake" };

export type WebhookDeps = {
  store: WebhookStore;
  secrets: WebhookSecretBox;
  policy: TargetPolicy;
  transport: WebhookTransport;
  wake: JobQueue<WebhookWake>;
};

export type DeliveryBudget = {
  /** Attempts this run may make. */
  attempts: number;
  /** Attempts at the same time. */
  concurrency: number;
};

/**
 * Sends what is due, until nothing is or the budget is spent. Any number of
 * these may run at once. `woken` resolves at the next wake, so that a run waiting
 * for a slow receiver takes new work into its free slots.
 */
export async function deliverDue(deps: WebhookDeps, budget: DeliveryBudget, woken?: () => Promise<void>): Promise<{ attempted: number }> {
  const slots = { all: budget.concurrency, slow: budget.concurrency - Math.floor(budget.concurrency * SLOTS_KEPT_FROM_SLOW) };
  const inFlight = new Set<Promise<void>>();
  let slow = 0;
  let attempted = 0;
  try {
    while (attempted < budget.attempts) {
      // Inside the loop, since a run can last long and rows of a crashed sender count as in flight.
      const released = await deps.store.releaseExpired(Date.now());
      if (released.length > 0) await wakeAt(deps, Math.min(...released));

      const free = Math.min(slots.all - inFlight.size, budget.attempts - attempted);
      const wake = woken?.();
      const claimed = await deps.store.claim(Date.now(), free, slots.slow - slow);
      attempted += claimed.length;
      for (const delivery of claimed) {
        if (delivery.slow) slow++;
        const work = attempt(deps, delivery).finally(() => {
          inFlight.delete(work);
          if (delivery.slow) slow--;
        });
        inFlight.add(work);
      }
      if (inFlight.size === 0) return { attempted };
      await Promise.race(wake && inFlight.size < slots.all ? [...inFlight, wake] : inFlight);
    }
  } finally {
    // Also after a failed query, or the next run would start beside these attempts.
    await Promise.all(inFlight);
  }
  await wakeAt(deps, Date.now());
  return { attempted };
}

/** Never throws. A delivery whose result cannot be saved is released when its lease runs out. */
async function attempt(deps: WebhookDeps, delivery: ClaimedDelivery): Promise<void> {
  try {
    const outbound = await deps.store.outbound(delivery, Date.now());
    if (!outbound) return;
    const { settlement, slow } = await send(deps, delivery, outbound);
    await deps.store.settle(delivery, outbound.url, settlement, Date.now(), slow);
    if (settlement.result === "failed" && settlement.retryAt !== null) await wakeAt(deps, settlement.retryAt);
  } catch (e) {
    console.error(`Webhook delivery ${delivery.id} was not settled:`, e instanceof Error ? e.message : e);
  }
}

/**
 * `slow` includes the address lookup, also one that fails. A name server that never
 * answers holds a slot as long as a slow receiver does, and Serve cannot tell it
 * from a fault of its own resolver.
 */
async function send(deps: WebhookDeps, delivery: ClaimedDelivery, outbound: Outbound): Promise<{ settlement: Settlement; slow: boolean }> {
  const body = payloadOf(delivery, outbound);
  if (body === null) return { settlement: { ...ownFault("event_missing"), retryAt: null }, slow: false };

  const secrets = await openSecrets(deps.secrets, delivery, outbound);
  if (!secrets) return { settlement: { ...ownFault("secret_unavailable"), retryAt: retryAt(delivery.attempts, null) }, slow: false };

  const target = await deps.policy(outbound.url);
  if (!target) return { settlement: failure(delivery, "refused_url"), slow: false };

  const startedAt = Date.now();
  const headers = await signatureHeaders({ id: delivery.id, timestampSeconds: Math.floor(startedAt / 1000), body }, secrets);
  const outcome = await deps.transport.send(target, { headers, body });
  const durationMs = Date.now() - startedAt;
  return { settlement: judge(delivery, outcome, durationMs), slow: durationMs >= SLOW_ATTEMPT_MS };
}

function judge(delivery: ClaimedDelivery, outcome: AttemptOutcome, durationMs: number): Settlement {
  if ("error" in outcome) {
    // No request was made. How long the lookup took would describe the network.
    if (outcome.error === "dns") return { ...ownFault("dns"), retryAt: retryAt(delivery.attempts, null) };
    return failure(delivery, outcome.error, { durationMs: outcome.error === "refused_address" ? null : durationMs });
  }
  const { status: httpStatus } = outcome;
  if (httpStatus >= 200 && httpStatus < 300) return { result: "succeeded", httpStatus, durationMs };
  const error = httpStatus >= 300 && httpStatus < 400 ? "redirect" : "http_status";
  const failed = failure(delivery, error, { httpStatus, durationMs, retryAfter: outcome.retryAfter });
  return httpStatus === 410 ? { ...failed, gone: true } : failed;
}

type Failure = Extract<Settlement, { result: "failed" }>;

function failure(
  delivery: ClaimedDelivery,
  error: DeliveryError,
  { httpStatus = null, durationMs = null, retryAfter = null }: { httpStatus?: number | null; durationMs?: number | null; retryAfter?: string | null } = {},
): Failure {
  return {
    result: "failed", error, httpStatus, durationMs,
    retryAt: retryAt(delivery.attempts, retryAfter), countsAgainstEndpoint: true, gone: false,
  };
}

function ownFault(error: DeliveryError): Omit<Failure, "retryAt"> {
  return { result: "failed", error, httpStatus: null, durationMs: null, countsAgainstEndpoint: false, gone: false };
}

function payloadOf(delivery: ClaimedDelivery, { event }: Outbound): string | null {
  if (delivery.kind === "test") {
    const { eventId: id, projectId, createdAt: timestamp } = delivery;
    return JSON.stringify(samplePayload(delivery.eventType, { id, projectId, timestamp }));
  }
  return event && JSON.stringify(eventPayload(event));
}

/** A rotation is how an endpoint recovers from a lost key, so a previous secret that cannot be read is left out. */
async function openSecrets(box: WebhookSecretBox, owner: ClaimedDelivery, { secret, previousSecret }: Outbound): Promise<SigningSecret[] | null> {
  const [current, previous] = await Promise.all([secret, previousSecret].map((sealed) => sealed && box.open(sealed, owner)));
  return current ? [current, ...(previous ? [previous] : [])] : null;
}

function retryAt(attempts: number, retryAfter: string | null): number | null {
  if (attempts >= MAX_ATTEMPTS) return null;
  const now = Date.now();
  const delay = RETRY_DELAYS_MS[attempts - 1] * (1 + Math.random() * RETRY_JITTER);
  return now + Math.round(Math.max(delay, retryAfterMs(retryAfter, now)));
}

/** Seconds or an HTTP date, at most `MAX_RETRY_AFTER_MS`. 0 for anything else. */
function retryAfterMs(header: string | null, now: number): number {
  const value = header?.trim() ?? "";
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : /^[A-Z][a-z]{2,8}, /.test(value) ? Date.parse(value) - now : 0;
  return Number.isNaN(ms) ? 0 : Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

/** The delay is rounded up by a second, since a wake that comes early finds nothing due. */
export async function wakeAt(deps: Pick<WebhookDeps, "wake">, at: number): Promise<void> {
  const delayMs = at - Date.now();
  try {
    await deps.wake.send({ kind: "webhook-wake" }, delayMs > 0 ? { delaySeconds: Math.ceil(delayMs / 1000) + 1 } : undefined);
  } catch (e) {
    console.warn("Waking the webhook sender failed; the next sweep will send:", e instanceof Error ? e.message : e);
  }
}
