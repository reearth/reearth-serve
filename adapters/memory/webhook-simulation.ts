import { deliverDue, type WebhookDeps } from "../../core/webhook/deliver";
import type { WebhookStore } from "../../core/webhook/repository";
import type { WebhookWorld } from "./webhook-fixture";

const turn = () => new Promise((resolve) => setImmediate(resolve));

export type Simulation = {
  seconds: number;
  /** The concurrency of each sender. */
  senders: number[];
  /** How long the receiver at this host name takes. */
  answersAfter: (hostname: string) => number;
  setTime: (at: number) => void;
  onStep?: () => Promise<void>;
};

/**
 * Runs senders on a simulated clock. Returns how many requests each host name answered.
 *
 * The clock moves only when the senders can do nothing but wait for a receiver. So
 * the result does not depend on how long this machine takes, for example to sign.
 */
export async function simulate(w: WebhookWorld, { seconds, senders, answersAfter, setTime, onStep }: Simulation): Promise<Map<string, number>> {
  const end = Date.now() + seconds * 1000;
  const waiting: { at: number; answer: () => void }[] = [];
  const served = new Map<string, number>();
  w.transport.answer = ({ url }) => new Promise((resolve) => {
    const { hostname } = new URL(url);
    const answer = () => { served.set(hostname, (served.get(hostname) ?? 0) + 1); resolve({ status: 200, retryAfter: null }); };
    waiting.push({ at: Date.now() + answersAfter(hostname), answer });
  });

  const { store, work } = watched(w.deps.store);
  const deps: WebhookDeps = { ...w.deps, store };
  let running = senders.length;
  const runs = senders.map((concurrency) => deliverDue(deps, { attempts: 1e6, concurrency }).finally(() => { running--; }));
  const onlyWaiting = async () => {
    do await turn(); while (running > 0 && (work.queries > 0 || work.held > waiting.length));
  };

  await onlyWaiting();
  while (running > 0 && Date.now() < end) {
    await onStep?.();
    waiting.sort((a, b) => a.at - b.at);
    const next = waiting.shift();
    if (!next) throw new Error("the senders wait for something other than a receiver");
    setTime(Math.max(Date.now(), next.at));
    next.answer();
    await onlyWaiting();
  }

  const counted = new Map(served);
  await w.db.execute("DELETE FROM webhook_deliveries WHERE state = 'pending'");
  while (running > 0) {
    waiting.splice(0).forEach(({ answer }) => answer());
    await turn();
  }
  await Promise.all(runs);
  return counted;
}

/** Counts the queries that run and the deliveries that senders hold. A sender that comes to wait for anything else has to be counted here too. */
function watched(inner: WebhookStore): { store: WebhookStore; work: { queries: number; held: number } } {
  const work = { queries: 0, held: 0 };
  const during = async <T>(query: Promise<T>, after: (result: T) => void = () => {}): Promise<T> => {
    work.queries++;
    try {
      const result = await query;
      after(result);
      return result;
    } finally {
      work.queries--;
    }
  };
  const store: WebhookStore = Object.assign(Object.create(inner) as WebhookStore, {
    releaseExpired: (now) => during(inner.releaseExpired(now)),
    claim: (...args) => during(inner.claim(...args), (claimed) => { work.held += claimed.length; }),
    outbound: (...args) => during(inner.outbound(...args).catch((e) => { work.held--; throw e; }), (outbound) => { if (!outbound) work.held--; }),
    settle: (...args) => during(inner.settle(...args).finally(() => { work.held--; })),
  } satisfies Partial<WebhookStore>);
  return { store, work };
}
