import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { checkPresignedChecksum, describeFailure, fromEnvironment } from "./check-presigned-checksum";

const BUCKET = { endpoint: "https://store.example", bucket: "b", accessKeyId: "id", secretAccessKey: "not-a-secret" };
const hash = (body: Uint8Array) => createHash("sha256").update(body).digest("base64");

/** A bucket that checks what `rules` says, and records what is left in it. */
function bucket(rules: { bodies: boolean; headers: boolean; reports: boolean; once: boolean | "refused" }, refuseAll = false) {
  const objects = new Map<string, Uint8Array>();
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const key = url.pathname;
    if (request.method === "DELETE") return new Response(null, { status: objects.delete(key) ? 204 : 404 });
    if (request.method === "HEAD") {
      const body = objects.get(key);
      return new Response(null, { status: body ? 200 : 404, headers: body && rules.reports ? { "x-amz-checksum-sha256": hash(body) } : {} });
    }
    const declared = request.headers.get("x-amz-checksum-sha256");
    const body = new Uint8Array(await request.arrayBuffer());
    if (refuseAll) return new Response(null, { status: 403 });
    // The signature covers the header's value; this stands in for that check.
    signedValue ??= declared;
    if (rules.headers && declared !== signedValue) return new Response(null, { status: 403 });
    if (rules.bodies && declared && declared !== hash(body)) return new Response(null, { status: 400 });
    if (rules.once === "refused" && request.headers.has("If-None-Match")) return new Response(null, { status: 501 });
    if (rules.once && request.headers.get("If-None-Match") === "*" && objects.has(key)) return new Response(null, { status: 412 });
    objects.set(key, body);
    return new Response(null, { status: 200 });
  };
  let signedValue: string | null = null;
  return { objects, send };
}

const answers = async (rules: Parameters<typeof bucket>[0]) => {
  const { objects, send } = bucket(rules);
  const findings = await checkPresignedChecksum(BUCKET, send);
  expect(objects.size).toBe(0);
  return findings.map(({ holds }) => holds);
};

test("each answer follows what the store does, and nothing is left in the bucket", async () => {
  expect(await answers({ bodies: true, headers: true, reports: true, once: true })).toEqual([true, true, true, true, true, true]);
  expect(await answers({ bodies: false, headers: true, reports: true, once: true })).toEqual([true, false, true, true, true, true]);
  expect(await answers({ bodies: true, headers: false, reports: true, once: true })).toEqual([true, true, false, false, true, true]);
  expect(await answers({ bodies: true, headers: true, reports: false, once: true })).toEqual([false, true, true, true, true, true]);
  expect(await answers({ bodies: true, headers: true, reports: true, once: false })).toEqual([true, true, true, true, true, false]);
  expect(await answers({ bodies: true, headers: true, reports: true, once: "refused" })).toEqual([true, true, true, true, false, false]);
});

test("a bucket that refuses a correct upload gives no answer rather than a good one", async () => {
  await expect(checkPresignedChecksum(BUCKET, bucket({ bodies: true, headers: true, reports: true, once: true }, true).send)).rejects.toThrow("answered with 403");
});

test.each([["PUT", 6], ["HEAD", 4]])("a temporary failure of any %s gives no answer rather than a bad one", async (method, count) => {
  for (let failing = 1; failing <= count; failing++) {
    const { objects, send } = bucket({ bodies: true, headers: true, reports: true, once: true });
    let seen = 0;
    const flaky: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      return request.method === method && ++seen === failing ? new Response(null, { status: 503 }) : send(request);
    };
    await expect(checkPresignedChecksum(BUCKET, flaky), `${method} ${failing}`).rejects.toThrow("answered 503");
    expect(objects.size).toBe(0);
  }
});

const ENV = { CHECK_S3_ENDPOINT: "https://store.example", CHECK_S3_BUCKET: "b", CHECK_S3_ACCESS_KEY_ID: "key-id", CHECK_S3_SECRET_ACCESS_KEY: "not-a-secret" };

test("a line break at the end of a value is dropped", () => {
  expect(fromEnvironment({ ...ENV, CHECK_S3_ACCESS_KEY_ID: "key-id\r\n" }).accessKeyId).toBe("key-id");
});

test.each([
  ["a missing value", { CHECK_S3_BUCKET: "" }],
  ["a line break inside a value", { CHECK_S3_ACCESS_KEY_ID: "key-id\nmore" }],
  ["credentials in the endpoint", { CHECK_S3_ENDPOINT: "https://user:hidden@store.example" }],
  ["an endpoint that is no URL", { CHECK_S3_ENDPOINT: "hidden.example" }],
])("%s is refused without repeating it", (_name, change) => {
  let failure: unknown;
  try { fromEnvironment({ ...ENV, ...change }); } catch (e) { failure = e; }
  expect(describeFailure(failure)).toContain(Object.keys(change)[0]);
  expect(describeFailure(failure)).not.toMatch(/hidden|key-id|more/);
});

test("the text of an unexpected error is not printed", () => {
  const e = new TypeError("Credential=key-id Signature=abc", { cause: { code: "ENOTFOUND" } });
  expect(describeFailure(e)).toBe("the request failed (ENOTFOUND); check the endpoint and the network");
  expect(describeFailure("Signature=abc")).not.toContain("abc");
});

test("what a store reports instead of a hash is not printed", async () => {
  const { send } = bucket({ bodies: true, headers: true, reports: false, once: true });
  const echo: typeof fetch = async (input, init) => {
    const answer = await send(input, init);
    const { method } = new Request(input, init);
    return method === "HEAD" ? new Response(null, { status: answer.status, headers: { "x-amz-checksum-sha256": "Credential=key-id Signature=abc" } }) : answer;
  };
  const [reported] = await checkPresignedChecksum(BUCKET, echo);
  expect(reported.holds).toBe(false);
  expect(reported.detail).not.toMatch(/key-id|abc/);
});
