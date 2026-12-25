import type { Deps } from "../types";
import { deliverDue, wakeAt, type DeliveryBudget } from "../webhook/deliver";
import { resealSecrets, webhookUpkeep } from "../webhook/housekeeping";
import { expireEvents } from "./retention";

/**
 * Everything the event log and webhooks need done on a schedule. One part that
 * fails does not stop the others. With no budget it only wakes the sender, for a
 * runtime whose schedule must not wait for receivers.
 */
export async function handleEventSchedule({ eventLog, webhooks }: Pick<Deps, "eventLog" | "webhooks">, budget: DeliveryBudget | null): Promise<void> {
  if (webhooks) {
    await part("webhook delivery", async () => {
      if (!budget) {
        await wakeAt(webhooks, Date.now());
        return false;
      }
      const { attempted } = await deliverDue(webhooks, budget);
      return attempted > 0 && `made ${attempted} attempts${attempted < budget.attempts ? "" : ", the most in one run, so more may be due"}`;
    });
    await part("webhook secrets", async () => {
      const { resealed, unreadable } = await resealSecrets(webhooks);
      return resealed + unreadable > 0 && `sealed ${resealed} again, ${unreadable} unreadable`;
    });
  }
  await part("webhook deliveries", async () => {
    const { expired, deleted } = await webhookUpkeep(eventLog.deliveries);
    return expired + deleted > 0 && `ended ${expired} and deleted ${deleted}`;
  });
  await part("event expiry", async () => {
    const { events, actors } = await expireEvents(eventLog.expiry, Date.now(), eventLog.retention);
    return events + actors > 0 && `deleted ${events} events and ${actors} actor IDs`;
  });
}

async function part(name: string, run: () => Promise<string | false>): Promise<void> {
  try {
    const done = await run();
    if (done) console.log(`Schedule: ${name}: ${done}`);
  } catch (e) {
    console.error(`Schedule: ${name} failed:`, e instanceof Error ? e.message : e);
  }
}
