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

/**
 * The Spark service of `container/event-warehouse`. Every task uses the one
 * object named `INSTANCE`, and an object has one container at most. That is
 * what keeps two merges from running at once and both adding a row.
 */
export class EventWarehouseContainer extends DurableObject<unknown> {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    // The timeout belongs to the object in memory, which can be replaced while the container runs on.
    if (this.container.running) void ctx.blockConcurrencyWhile(() => this.keepWhenIdle());
  }

  /** Starts the container if it has to. */
  async send(env: Record<string, string>, method: string, path: string, body: string): Promise<Reply> {
    if (!this.container.running) {
      const image = this.container.images.warehouse;
      if (!image) throw new Error("the image \"warehouse\" is not configured");
      this.container.start({ image, instance: "standard-2", enableInternet: true, env });
      await this.keepWhenIdle();
    }
    return this.ask(path, { method, body });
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
    const res = await this.container.getTcpPort(PORT).fetch(`http://container${path}`, init);
    return { status: res.status, body: await res.text() };
  }

  /** `running` is true from the call to `start` on, before anything listens. */
  private async ready(): Promise<void> {
    for (let tries = 0; tries < READY_TRIES && this.container.running; tries++) {
      try {
        const res = await this.container.getTcpPort(PORT).fetch("http://container/health", { signal: AbortSignal.timeout(READY_TIMEOUT_MS) });
        await res.body?.cancel();
        if (res.ok) return;
      } catch {
        // Nothing listens yet.
      }
      await new Promise((resolve) => setTimeout(resolve, READY_WAIT_MS));
    }
    throw new Error("the warehouse container did not become ready");
  }
}

export type Reply = { status: number; body: string };
export const INSTANCE = "event-warehouse";
