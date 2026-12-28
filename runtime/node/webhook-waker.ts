import type { JobQueue } from "../../core/queue/port";
import { outside } from "../../core/request-log/times";
import type { WebhookWake } from "../../core/webhook/deliver";

/**
 * Wakes the webhook sender in this process, one run at a time. A run under way
 * is told of each wake through `woken`. The timers do
 * not keep the process alive, and a restart loses them: the delivery rows are
 * the record, and the scheduled sweep finds what is due.
 */
export class WebhookWaker implements JobQueue<WebhookWake> {
  private running = false;
  private again = false;
  private notify: (() => void)[] = [];

  constructor(private readonly deliver: (woken: () => Promise<void>) => Promise<unknown>) {}

  async send(_wake: WebhookWake, options?: { delaySeconds?: number }): Promise<void> {
    // A timer keeps the request that set it, and the sender is not part of that request.
    setTimeout(() => void outside(() => this.run()), (options?.delaySeconds ?? 0) * 1000).unref();
  }

  private async run(): Promise<void> {
    if (this.running) {
      this.again = true;
      this.notify.splice(0).forEach((resolve) => resolve());
      return;
    }
    this.running = true;
    try {
      do {
        this.again = false;
        await this.deliver(() => new Promise((resolve) => { this.notify = [resolve]; }));
      } while (this.again);
    } catch (e) {
      console.error("Sending webhooks failed; the next sweep will send:", e instanceof Error ? e.message : e);
    } finally {
      this.running = false;
      // A wake that came while the failed run was ending.
      if (this.again) {
        this.again = false;
        void this.send({ kind: "webhook-wake" }, { delaySeconds: 1 });
      }
    }
  }
}
