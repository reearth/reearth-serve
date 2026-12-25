import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { EventWarehouseContainer } from "./container";

vi.mock("cloudflare:workers", () => ({ DurableObject: class { constructor(protected ctx: unknown, protected env: unknown) {} } }));

const MINUTE = 60_000;
const CATALOG = { CATALOG_TOKEN: "made-up" };

/** One container as the platform keeps it: it outlives the object in memory, and the idle timeout does not. */
class FakeContainer {
  /** Paths that are never answered. */
  hangs: string[] = [];
  images: Record<string, string> = { warehouse: "registry.example/warehouse@sha256:00" };
  readonly starts: unknown[] = [];
  bootMs = 3000;
  crashes = false;
  private startedAt = 0;
  private up = false;
  private idleTimeout = 0;
  private stopAt = Infinity;
  private task = { path: "", endsAt: 0 };

  get running() { return this.up && Date.now() < this.stopAt && !(this.crashes && Date.now() >= this.startedAt + this.bootMs); }

  start(options: unknown) {
    if (this.running) throw new Error("already running");
    this.starts.push(options);
    Object.assign(this, { up: true, startedAt: Date.now(), stopAt: Infinity, task: { path: "", endsAt: 0 } });
  }

  /** `running` can still be true when the promise resolves: the documentation does not say. */
  async destroy() { this.stopAt = Date.now() + 1500; }

  async setInactivityTimeout(ms: number) { this.idleTimeout = ms; }

  objectReplaced() {
    this.stopAt = Date.now() + this.idleTimeout;
    this.idleTimeout = 0;
  }

  objectActive() { if (this.running) this.stopAt = Infinity; }

  getTcpPort(port: number) {
    return {
      fetch: async (url: string, init?: RequestInit) => {
        if (!this.running || port !== 8080 || Date.now() < this.startedAt + this.bootMs) throw new Error("the container is not listening");
        const { pathname } = new URL(url);
        if (this.hangs.includes(pathname)) return new Promise<Response>((_, reject) => { init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)); });
        if (pathname === "/health") return Response.json({ busy: Date.now() < this.task.endsAt });
        if (init?.method === "POST") {
          this.task = { path: pathname, endsAt: Date.now() + MINUTE };
          return new Response("{}", { status: 202 });
        }
        if (this.task.path !== pathname) return Response.json({ state: "unknown" });
        return Response.json({ state: Date.now() < this.task.endsAt ? "running" : "succeeded" });
      },
    };
  }
}

let container: FakeContainer;
/** The storage of the object, which outlives it. */
let stored: Map<string, unknown>;

/** The object as the next run finds it: a new one, since it was idle in between. */
async function nextObject(): Promise<EventWarehouseContainer> {
  container.objectActive();
  const pending: Promise<unknown>[] = [];
  const storage = { get: async (key: string) => stored.get(key), put: async (key: string, value: unknown) => { stored.set(key, value); } };
  const ctx = { container, storage, blockConcurrencyWhile: (work: () => Promise<unknown>) => { pending.push(work()); } };
  const object = new EventWarehouseContainer(ctx as unknown as DurableObjectState, {});
  await Promise.all(pending);
  return object;
}

async function idle(ms: number) {
  container.objectReplaced();
  await vi.advanceTimersByTimeAsync(ms);
}

async function settled<T>(work: Promise<T>): Promise<T> {
  work.catch(() => {});
  let done = false;
  void work.catch(() => {}).then(() => { done = true; });
  for (let waited = 0; !done && waited < 10 * MINUTE; waited += 1000) await vi.advanceTimersByTimeAsync(1000);
  if (!done) throw new Error("still waiting after ten minutes");
  return work;
}

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  container = new FakeContainer();
  stored = new Map();
  // The real one does not follow the fake clock.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
    return controller.signal;
  });
  // The real one hashes on another thread, and minutes can pass on the fake clock meanwhile.
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, data) => new Uint8Array(createHash("sha256").update(new Uint8Array(data as ArrayBuffer)).digest()).buffer);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

test("starts the configured image at its size, with the catalog settings, and answers once it listens", async () => {
  const object = await nextObject();
  expect(await settled(object.send(CATALOG, "POST", "/tasks/t1", "{}"))).toEqual({ status: 202, body: "{}" });
  expect(container.starts).toEqual([{ image: container.images.warehouse, instance: "standard-2", enableInternet: true, env: CATALOG }]);
});

test("two calls at once start one container", async () => {
  const object = await nextObject();
  const replies = await settled(Promise.all([object.send(CATALOG, "PUT", "/tasks/t1/parts/a", ""), object.send(CATALOG, "POST", "/tasks/t1", "{}")]));
  expect(replies.map(({ status }) => status)).toEqual([200, 202]);
  expect(container.starts).toHaveLength(1);
});

test("a result is still known to each of the next runs, although the object was replaced in between", async () => {
  await settled((await nextObject()).send(CATALOG, "POST", "/tasks/t1", "{}"));
  for (let run = 0; run < 4; run++) {
    await idle(10 * MINUTE);
    expect(await settled((await nextObject()).read("/tasks/t1"))).toMatchObject({ body: '{"state":"succeeded"}' });
  }
  expect(container.starts).toHaveLength(1);
});

test("the container stops once no run has used it for 25 minutes, and then knows no task", async () => {
  await settled((await nextObject()).send(CATALOG, "POST", "/tasks/t1", "{}"));
  await idle(26 * MINUTE);
  expect(await (await nextObject()).read("/tasks/t1")).toBeNull();
  expect(container.starts).toHaveLength(1);
});

test.each([["stops while it starts", { crashes: true }], ["never listens", { bootMs: Infinity }]])("a container that %s fails the call", async (_, state) => {
  Object.assign(container, state);
  await expect(settled((await nextObject()).send(CATALOG, "POST", "/tasks/t1", "{}"))).rejects.toThrow("did not become ready");
});

test("a missing image fails the call and starts nothing", async () => {
  delete container.images.warehouse;
  await expect((await nextObject()).send(CATALOG, "POST", "/tasks/t1", "{}")).rejects.toThrow("not configured");
  expect(container.starts).toEqual([]);
});

const TOKEN_2 = { CATALOG_TOKEN: "another-made-up" };
const NEW_IMAGE = { warehouse: "registry.example/warehouse@sha256:11" };

test.each([["settings", {}, TOKEN_2], ["image", { images: NEW_IMAGE }, CATALOG]])("new %s restart an idle container, once", async (_, state, env) => {
  await settled((await nextObject()).send(CATALOG, "POST", "/tasks/t1", "{}"));
  await idle(10 * MINUTE);
  Object.assign(container, state);
  const object = await nextObject();
  const replies = await settled(Promise.all([object.send(env, "PUT", "/tasks/t2/parts/a", ""), object.send(env, "POST", "/tasks/t2", "{}")]));
  expect(replies.map(({ status }) => status)).toEqual([200, 202]);
  expect(container.starts).toHaveLength(2);
  expect(container.starts[1]).toMatchObject({ image: container.images.warehouse, env });
  await idle(10 * MINUTE);
  await settled((await nextObject()).send(env, "POST", "/tasks/t3", "{}"));
  expect(container.starts).toHaveLength(2);
  expect(JSON.stringify([...stored])).not.toContain("made-up");
});

test("a container with a task under way is not restarted for new settings", async () => {
  const object = await nextObject();
  await settled(object.send(CATALOG, "POST", "/tasks/t1", "{}"));
  await settled(object.send(TOKEN_2, "POST", "/tasks/t2", "{}"));
  expect(container.starts).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  await settled(object.send(TOKEN_2, "POST", "/tasks/t2", "{}"));
  expect(container.starts).toHaveLength(2);
});

test.each(["/tasks/t1", "/health"])("a container that never answers %s fails the call and is stopped, so the next run starts one that does", async (path) => {
  container.hangs = [path];
  await expect(settled((await nextObject()).send(CATALOG, "POST", "/tasks/t1", "{}"))).rejects.toThrow(path === "/health" ? "did not become ready" : "timed out");
  expect(container.running).toBe(false);
  container.hangs = [];
  expect(await settled((await nextObject()).send(CATALOG, "POST", "/tasks/t1", "{}"))).toMatchObject({ status: 202 });
  expect(container.starts).toHaveLength(2);
});
