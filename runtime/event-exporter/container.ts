import { DurableObject } from "cloudflare:workers";

/** What the `durable_object` scheduling policy adds, which the installed types do not have yet. */
type ManagedContainer = Omit<Container, "start"> & {
  readonly images: Record<string, string | undefined>;
  start(options: ContainerStartupOptions & { image: string; instance: "standard-2" }): void;
};

const PORT = 8080;
/** Well over the ten minutes between two runs: a result is in its memory only, and the next run reads it. */
const IDLE_MS = 25 * 60_000;
const READY_TRIES = 60;
const READY_WAIT_MS = 1000;
const READY_TIMEOUT_MS = 5000;
/** A task is only accepted or asked about, and a part of an export is handed over on the same machine. */
const CALL_TIMEOUT_MS = 2 * 60_000;
const STOP_TRIES = 30;
/** The key under which the object keeps what its container was started with, as a hash, since it includes the token. */
const STARTED_WITH = "startedWith";

/**
 * The Spark service of `container/event-warehouse`. Every task uses the one
 * object named `INSTANCE`, and an object has one container at most. That is
 * what keeps two merges from running at once and both adding a row.
 */
export class EventWarehouseContainer extends DurableObject<unknown> {
  private starting: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    // The timeout belongs to the object in memory, which can be replaced while the container runs on.
    if (this.container.running) void ctx.blockConcurrencyWhile(() => this.keepWhenIdle());
  }

  /** Starts the container if it has to, and starts it again if its settings or image are old and it has no task. */
  async send(env: Record<string, string>, method: string, path: string, body: string): Promise<Reply> {
    const started = this.starting.then(() => this.startWith(env));
    this.starting = started.catch(() => {});
    await started;
    return this.ask(path, { method, body });
  }

  private async startWith(env: Record<string, string>): Promise<void> {
    const image = this.container.images.warehouse;
    if (!image) throw new Error("the image \"warehouse\" is not configured");
    const wanted = await hash(JSON.stringify([image, Object.entries(env).sort()]));
    if (this.container.running) {
      if (await this.ctx.storage.get(STARTED_WITH) === wanted) return;
      const { busy } = JSON.parse((await this.ready()).body) as { busy: boolean };
      if (busy) return;
      await this.stop();
    }
    this.container.start({ image, instance: "standard-2", enableInternet: true, env });
    await this.ctx.storage.put(STARTED_WITH, wanted);
    await this.keepWhenIdle();
  }

  private async stop(): Promise<void> {
    await this.container.destroy();
    for (let tries = 0; this.container.running; tries++) {
      if (tries === STOP_TRIES) throw new Error("the warehouse container did not stop");
      await wait(READY_WAIT_MS);
    }
  }

  /** Null when the container is not running, and so knows no task. */
  async read(path: string): Promise<Reply | null> {
    return this.container.running ? this.ask(path) : null;
  }

  private get container(): ManagedContainer {
    if (!this.ctx.container) throw new Error("no container is configured for this class");
    return this.ctx.container as unknown as ManagedContainer;
  }

  /** Counts from when this object goes idle, which every run puts off by asking about its task. */
  private keepWhenIdle(): Promise<void> {
    return this.container.setInactivityTimeout(IDLE_MS);
  }

  private async ask(path: string, init?: RequestInit): Promise<Reply> {
    await this.ready();
    return this.unlessItHangs(() => this.request(path, { ...init, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) }));
  }

  private async request(path: string, init: RequestInit): Promise<Reply> {
    const res = await this.container.getTcpPort(PORT).fetch(`http://container${path}`, init);
    return { status: res.status, body: await res.text() };
  }

  /** Every run puts off the idle timeout, so a container that no longer answers would never end by itself. */
  private async unlessItHangs<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError" && this.container.running) await this.stop();
      throw error;
    }
  }

  /** `running` is true from the call to `start` on, before anything listens. */
  private async ready(): Promise<Reply> {
    for (let tries = 0; tries < READY_TRIES && this.container.running; tries++) {
      try {
        const reply = await this.request("/health", { signal: AbortSignal.timeout(READY_TIMEOUT_MS) });
        if (reply.status === 200) return reply;
      } catch {
        // Nothing listens yet.
      }
      await wait(READY_WAIT_MS);
    }
    if (this.container.running) await this.stop();
    throw new Error("the warehouse container did not become ready");
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function hash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type Reply = { status: number; body: string };
export const INSTANCE = "event-warehouse";
