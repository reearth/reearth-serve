// `SqlJobQueue` against a real SQLite engine. It has to behave like the
// Cloudflare queue the consumers were written for: delayed messages stay
// invisible, `retry` redelivers with a higher attempt count, and a message
// that exhausts its attempts stops coming back (ADR-012 §4).
import { describe, expect, test, vi } from "vitest";
import type { SqlClient } from "../../core/sql/port";
import { createSqliteClient, DOMAIN_MIGRATIONS, NODE_MIGRATIONS } from "../memory/sqlite-node";
import { retryDelaySeconds } from "../../core/extraction/backoff";
import { SqlJobQueue } from "./queue";

type Msg = { id: string };

/** Lets the next renewal reach the database only when the returned function is called. */
function holdUpRenewal(db: SqlClient, queue: SqlJobQueue<Msg>): () => Promise<void> {
  const batch = db.batch.bind(db);
  let release!: () => void;
  const busy = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => { await busy; return batch(statements); });
  const renewal = queue.renew();
  return () => { release(); return renewal; };
}

function fixture(options: { maxAttempts?: number; leaseSeconds?: number } = {}) {
  const db = createSqliteClient(":memory:", [DOMAIN_MIGRATIONS, NODE_MIGRATIONS]);
  let now = 1_700_000_000_000;
  const queue = new SqlJobQueue<Msg>(db, "extraction", { ...options, now: () => now });
  return { db, queue, now: () => now, advance: (seconds: number) => { now += Math.round(seconds * 1000); } };
}

describe("SqlJobQueue", () => {
  test("send then receive delivers the body once", async () => {
    const { queue } = fixture();
    await queue.send({ id: "a" });

    const first = await queue.receive();
    expect(first.map((m) => m.body)).toEqual([{ id: "a" }]);
    expect(first[0].attempts).toBe(1);
    first[0].ack();
    await queue.flush();

    expect(await queue.receive()).toEqual([]);
    expect(await queue.depth()).toBe(0);
  });

  test("a delayed message is invisible until its time comes", async () => {
    const { queue, advance } = fixture();
    await queue.send({ id: "a" }, { delaySeconds: 30 });

    expect(await queue.receive()).toEqual([]);
    expect(await queue.depth()).toBe(1);

    advance(31);
    expect((await queue.receive()).map((m) => m.body)).toEqual([{ id: "a" }]);
  });

  test("retry redelivers after the delay with attempts incremented", async () => {
    const { queue, advance } = fixture();
    await queue.send({ id: "a" });

    const first = await queue.receive();
    first[0].retry({ delaySeconds: 10 });
    await queue.flush();

    expect(await queue.receive()).toEqual([]);
    advance(11);
    const second = await queue.receive();
    expect(second[0].attempts).toBe(2);
    expect(second[0].body).toEqual({ id: "a" });
  });

  test("only the last messages it gave up on are kept in memory", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { queue } = fixture({ maxAttempts: 1 });
    for (let i = 0; i < 120; i++) await queue.send({ id: String(i) });
    for (const message of await queue.receive(200)) message.retry();
    expect(queue.dead).toHaveLength(100);
    expect(queue.dead.at(-1)).toEqual({ id: "119" });
  });

  test("a message that exhausts maxAttempts is dead-lettered, not requeued", async () => {
    const { queue } = fixture({ maxAttempts: 2 });
    await queue.send({ id: "a" });

    const first = await queue.receive();
    first[0].retry();
    await queue.flush();

    const second = await queue.receive();
    expect(second[0].attempts).toBe(2);
    second[0].retry();
    await queue.flush();

    expect(await queue.receive()).toEqual([]);
    expect(await queue.depth()).toBe(0);
    expect(queue.dead).toEqual([{ id: "a" }]);
  });

  test("only the named queue's messages are claimed", async () => {
    const { db, queue } = fixture();
    const other = new SqlJobQueue<Msg>(db, "thumbnail");
    await queue.send({ id: "a" });
    await other.send({ id: "b" });

    expect((await queue.receive()).map((m) => m.body)).toEqual([{ id: "a" }]);
    expect((await other.receive()).map((m) => m.body)).toEqual([{ id: "b" }]);
  });

  test("a claimed message is hidden from a second drain", async () => {
    const { db, queue, now } = fixture();
    const rival = new SqlJobQueue<Msg>(db, "extraction", { now });
    await queue.send({ id: "a" });

    expect((await queue.receive()).length).toBe(1);
    expect(await rival.receive()).toEqual([]);
  });

  test("receive honours the batch limit and oldest-first order", async () => {
    const { queue } = fixture();
    await queue.send({ id: "a" });
    await queue.send({ id: "b" });
    await queue.send({ id: "c" });

    const batch = await queue.receive(2);
    expect(batch.map((m) => m.body.id)).toEqual(["a", "b"]);
    expect((await queue.receive()).map((m) => m.body.id)).toEqual(["c"]);
  });

  test("settling a message twice is a bug, not a silent double-write", async () => {
    const { queue } = fixture();
    await queue.send({ id: "a" });
    const [message] = await queue.receive();
    message.ack();
    expect(() => message.retry()).toThrow(/settled twice/);
  });

  test("a message whose holder never settled it comes back when the lease ends", async () => {
    const { queue, advance } = fixture({ leaseSeconds: 60 });
    await queue.send({ id: "a" });
    await queue.receive();

    advance(59);
    expect(await queue.receive()).toEqual([]);
    advance(1);
    const [again] = await queue.receive();
    expect(again).toMatchObject({ body: { id: "a" }, attempts: 2 });
  });

  test("a renewed lease starts anew, but not for a message that is settled or lost", async () => {
    const { queue, advance } = fixture({ leaseSeconds: 60 });
    await queue.send({ id: "a" });
    await queue.send({ id: "b" });
    const [a, b] = await queue.receive();
    b.retry();
    advance(50);
    await queue.renew();
    advance(50);
    const [again, ...others] = await queue.receive();
    expect([again.body.id, others]).toEqual(["b", []]);
    a.ack();
    again.ack();
    await queue.flush();
    expect(await queue.depth()).toBe(0);
  });

  test("a renewal that reaches the database after the retry does not put the retry off", async () => {
    const { db, queue, advance } = fixture();
    await queue.send({ id: "a" });
    const [message] = await queue.receive();
    advance(300);
    const arrive = holdUpRenewal(db, queue);
    message.retry({ delaySeconds: 60 });
    await queue.flush();
    await arrive();

    advance(60);
    expect(await queue.receive()).toHaveLength(1);
  });

  test.each([["the end of the lease", 0], ["the first of two ends in a row", 1]])("a late renewal does not put off a retry that is due at %s", async (_, renewals) => {
    const { db, queue, advance } = fixture();
    const delaySeconds = retryDelaySeconds(6);
    await queue.send({ id: "a" });
    const [message] = await queue.receive();
    advance(0.001 * renewals);
    for (let i = 0; i < renewals; i++) await queue.renew();
    advance(25 * 60 - delaySeconds - 0.001 * renewals);
    const arrive = holdUpRenewal(db, queue);
    message.retry({ delaySeconds });
    await queue.flush();
    await arrive();

    advance(delaySeconds + 0.001 * renewals);
    expect(await queue.receive()).toEqual([]);
    advance(0.001);
    expect(await queue.receive()).toHaveLength(1);
  });

  test("a renewal that arrives after a later one does not put off a retry", async () => {
    const { db, queue, advance } = fixture();
    await queue.send({ id: "a" });
    const [message] = await queue.receive();
    advance(5 * 60);
    const arrive = holdUpRenewal(db, queue);
    advance(5 * 60);
    await queue.renew();
    message.retry({ delaySeconds: 15 * 60 });
    await queue.flush();
    await arrive();

    advance(15 * 60 + 1);
    expect(await queue.receive()).toHaveLength(1);
  });

  test("a late renewal does not put off a retry that is due as the lease it looks for ends", async () => {
    const { db, queue, advance } = fixture();
    await queue.send({ id: "a" });
    const [message] = await queue.receive();
    advance(5 * 60);
    const arrive = holdUpRenewal(db, queue);
    advance(20 * 60);
    await queue.renew();
    message.retry();
    await queue.flush();
    await arrive();

    advance(0.001);
    expect(await queue.receive()).toHaveLength(1);
  });

  test("a renewal whose answer comes after the new lease is over does not stop the next one", async () => {
    const { db, queue, advance } = fixture({ leaseSeconds: 60 });
    await queue.send({ id: "a" });
    await queue.receive();
    const batch = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
      const results = await batch(statements);
      advance(61);
      return results;
    });
    await queue.renew();
    await queue.renew();

    advance(59);
    expect(await queue.receive()).toEqual([]);
  });

  test("renewals stay small, however long a message is held", async () => {
    const { db, queue, advance } = fixture();
    await queue.send({ id: "a" });
    await queue.receive();
    const batch = vi.spyOn(db, "batch");
    const sizeAfter = async (renewals: number) => {
      for (let i = 0; i < renewals; i++) {
        advance(5 * 60);
        await queue.renew();
      }
      return JSON.stringify(batch.mock.lastCall).length;
    };
    expect(await sizeAfter(20)).toBe(await sizeAfter(20));
    advance(25 * 60 - 1);
    expect(await queue.receive()).toEqual([]);
  });

  test.each([
    ["in time and was written", 40, true],
    ["in time and was not written", 40, false],
    ["after the end of the lease and was not written", 70, false],
  ])("a renewal without an answer that was sent %s does not stop the next one", async (_, sentAfter, written) => {
    const { db, queue, advance } = fixture({ leaseSeconds: 60 });
    await queue.send({ id: "a" });
    await queue.receive();
    advance(sentAfter);
    const batch = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
      if (written) await batch(statements);
      throw new Error("no answer");
    });
    await expect(queue.renew()).rejects.toThrow("no answer");
    advance(10);
    await queue.renew();

    advance(55);
    expect(await queue.receive()).toEqual([]);
  });

  test("a holder that lost its message does not renew the lease of the next one", async () => {
    const { db, queue, now, advance } = fixture({ leaseSeconds: 60 });
    const rival = new SqlJobQueue<Msg>(db, "extraction", { leaseSeconds: 60, now });
    await queue.send({ id: "a" });
    await queue.receive();
    advance(60);
    expect(await rival.receive()).toHaveLength(1);
    await queue.renew();
    advance(30);
    await queue.renew();

    advance(30);
    expect(await rival.receive()).toHaveLength(1);
  });

  test("a message that is never settled is given up after its attempts", async () => {
    const { queue, advance } = fixture({ maxAttempts: 2, leaseSeconds: 60 });
    await queue.send({ id: "a" });
    for (let attempt = 1; attempt <= 2; attempt++) {
      expect(await queue.receive()).toHaveLength(1);
      advance(60);
    }

    expect(await queue.receive()).toEqual([]);
    expect(await queue.depth()).toBe(0);
    expect(queue.dead).toEqual([{ id: "a" }]);
  });

  test.each(["ack", "retry"] as const)("a late %s does not touch the claim of a newer holder", async (settle) => {
    const { db, queue, advance } = fixture({ leaseSeconds: 60 });
    await queue.send({ id: "a" });
    const [late] = await queue.receive();
    advance(60);
    const [current] = await queue.receive();

    late[settle]();
    await queue.flush();
    expect(await queue.receive()).toEqual([]);
    expect(await queue.depth()).toBe(1);

    advance(40);
    await queue.renew();
    advance(30);
    expect(await queue.receive()).toEqual([]);

    current.ack();
    await queue.flush();
    expect(await queue.depth()).toBe(0);

    const batch = vi.spyOn(db, "batch");
    await queue.renew();
    expect(batch.mock.calls.flatMap(([statements]) => statements)).toEqual([]);
  });

  test("decisions that could not be written are written later", async () => {
    const { db, queue, advance } = fixture({ leaseSeconds: 60 });
    await queue.send({ id: "done" });
    await queue.send({ id: "again" });
    const [done, again] = await queue.receive();
    done.ack();
    again.retry({ delaySeconds: 10 });

    const batch = vi.spyOn(db, "batch").mockRejectedValueOnce(new Error("the database is away"));
    await expect(queue.flush()).rejects.toThrow(/away/);
    batch.mockRestore();

    advance(10);
    expect((await queue.receive()).map((m) => m.body.id)).toEqual(["again"]);
    expect(await queue.depth()).toBe(1);
  });
});
