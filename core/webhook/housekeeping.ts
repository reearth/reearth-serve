import { DELIVERY_MAX_AGE_MS, DELIVERY_RETENTION_MS } from "./model";
import type { WebhookDeps } from "./deliver";
import type { WebhookStore } from "./repository";

const BATCH = 500;
/** 50,000 rows in one run, so the log of a very busy webhook is gone within hours. */
const MAX_BATCHES = 100;
const RESEAL_BATCH = 50;

export type WebhookUpkeepStore = Pick<WebhookStore, "failOwedBefore" | "deleteFinishedBefore" | "endOwedToDisabled" | "deleteOrphans" | "forgetPreviousSecrets">;

/**
 * Ends and deletes what is past its time, a bounded amount in each run. It runs
 * on a schedule also when webhooks are switched off, because an event stays while
 * a delivery of it is open.
 */
export async function webhookUpkeep(store: WebhookUpkeepStore): Promise<{ expired: number; deleted: number }> {
  const now = Date.now();
  const expired =
    await inBatches(() => store.endOwedToDisabled(BATCH, now)) +
    await inBatches(() => store.failOwedBefore(now - DELIVERY_MAX_AGE_MS, BATCH, now));
  const deleted =
    await inBatches(() => store.deleteFinishedBefore(now - DELIVERY_RETENTION_MS, BATCH)) +
    await inBatches(() => store.deleteOrphans(BATCH));
  await store.forgetPreviousSecrets(now);
  return { expired, deleted };
}

/**
 * Run on a schedule. It seals stored secrets with the active key, some in each
 * run, so an operator can drop the old key once `resealed` is 0.
 */
export async function resealSecrets({ store, secrets }: Pick<WebhookDeps, "store" | "secrets">): Promise<{ resealed: number; unreadable: number }> {
  let resealed = 0;
  let unreadable = 0;
  for (const endpoint of await store.listSealedWithOtherKeys(secrets.activePrefix, RESEAL_BATCH)) {
    for (const sealed of [endpoint.secret, endpoint.previousSecret]) {
      if (sealed === null || sealed.startsWith(secrets.activePrefix)) continue;
      const opened = await secrets.open(sealed, endpoint);
      if (!opened) {
        unreadable++;
        continue;
      }
      await store.reseal(endpoint.endpointId, sealed, await secrets.seal(opened, endpoint));
      resealed++;
    }
  }
  if (unreadable > 0) console.warn(`${unreadable} webhook secrets cannot be read with WEBHOOK_SECRET_KEYS; rotate them`);
  return { resealed, unreadable };
}

async function inBatches(run: () => Promise<number>): Promise<number> {
  let total = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const count = await run();
    total += count;
    if (count < BATCH) break;
    // On Node each batch holds the only thread, so others get their turn in between.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return total;
}
