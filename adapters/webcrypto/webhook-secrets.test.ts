import { createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import { parseWebhookSecretKeys } from "../../core/webhook/keys";
import { newSigningSecret, signatureHeaders, type SealedSecret } from "../../core/webhook/secret";
import { WebCryptoWebhookSecretBox } from "./webhook-secrets";

const key = (fill: number, length = 32) => Buffer.alloc(length, fill).toString("base64");
const box = (active: string, keys: Record<string, string>) => new WebCryptoWebhookSecretBox(parseWebhookSecretKeys(JSON.stringify({ active, keys })));
const owner = { endpointId: "wh_1", projectId: "p1" };

describe("sealed secrets", () => {
  test("open for their owner only, and differ each time", async () => {
    const b = box("k.1", { "k.1": key(1) });
    const secret = newSigningSecret();
    const sealed = await b.seal(secret, owner);
    expect(await b.open(sealed, owner)).toBe(secret);
    expect(sealed).not.toContain(secret.slice(6));
    expect(await b.seal(secret, owner)).not.toBe(sealed);
    expect(await b.open(sealed, { ...owner, endpointId: "wh_2" })).toBeNull();
    expect(await b.open(sealed, { ...owner, projectId: "p2" })).toBeNull();
  });

  test("a damaged value opens as null and does not throw", async () => {
    const b = box("k1", { k1: key(1) });
    const sealed = await b.seal(newSigningSecret(), owner);
    for (let i = 0; i < sealed.length; i++) {
      const damaged = (sealed.slice(0, i) + (sealed[i] === "A" ? "B" : "A") + sealed.slice(i + 1)) as SealedSecret;
      expect(await b.open(damaged, owner), `character ${i}`).toBeNull();
    }
    for (const bad of ["", ".", "..", "plain", `${sealed}.x`, sealed.slice(0, -1)]) expect(await b.open(bad as SealedSecret, owner), bad).toBeNull();
  });

  test("the inactive key still opens, a dropped key does not", async () => {
    const secret = newSigningSecret();
    const sealed = await box("old", { old: key(1) }).seal(secret, owner);
    const both = box("new", { old: key(1), new: key(2) });
    expect(await both.open(sealed, owner)).toBe(secret);
    expect(sealed.startsWith(both.activePrefix)).toBe(false);
    expect((await both.seal(secret, owner)).startsWith(both.activePrefix)).toBe(true);
    expect(await box("new", { new: key(2) }).open(sealed, owner)).toBeNull();
    expect(await box("old", { old: key(3) }).open(sealed, owner)).toBeNull();
  });
});

test("the key setting must be exact", () => {
  for (const [raw, message] of [
    ["{", "not valid JSON"], ["null", "expected"], ["[]", "expected"], ['{"active":"a","keys":[]}', "expected"],
    [JSON.stringify({ active: "b", keys: { a: key(1) } }), "not listed"],
    [JSON.stringify({ active: "a", keys: { a: key(1), b: key(2), c: key(3) } }), "at most 2"],
    [JSON.stringify({ active: "", keys: { "": key(1) } }), "empty"],
    [JSON.stringify({ active: "a", keys: { a: 1 } }), "not a base64 string"],
    [JSON.stringify({ active: "a", keys: { a: "***" } }), "not valid base64"],
    [JSON.stringify({ active: "a", keys: { a: key(1, 31) } }), "31 bytes"],
    [JSON.stringify({ active: "a", keys: { a: key(1, 33) } }), "33 bytes"],
  ]) expect(() => parseWebhookSecretKeys(raw), raw).toThrow(message);
});

/** Written from the Standard Webhooks text, without the code under test. */
function verify(headers: Record<string, string>, body: string, secret: string): boolean {
  const mac = createHmac("sha256", Buffer.from(secret.replace("whsec_", ""), "base64"))
    .update(headers["webhook-id"] + "." + headers["webhook-timestamp"] + "." + body, "utf8").digest("base64");
  return headers["webhook-signature"].split(" ").some((signature) => signature === `v1,${mac}`);
}

test("an independent verifier accepts the signature of each secret, and no other", async () => {
  const [current, previous, other] = [newSigningSecret(), newSigningSecret(), newSigningSecret()];
  expect(current).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
  const body = '{"name":"é 地図"}';
  const headers = await signatureHeaders({ id: "whd_1", timestampSeconds: 1_800_000_000, body }, [current, previous]);
  expect(headers).toMatchObject({ "webhook-id": "whd_1", "webhook-timestamp": "1800000000" });
  expect(headers["webhook-signature"].split(" ")).toHaveLength(2);
  expect(verify(headers, body, current)).toBe(true);
  expect(verify(headers, body, previous)).toBe(true);
  expect(verify(headers, body, other)).toBe(false);
  expect(verify(headers, `${body} `, current)).toBe(false);
});

test("the signature matches the example in the Standard Webhooks specification", async () => {
  const headers = await signatureHeaders(
    { id: "msg_p5jXN8AQM9LWM0D4loKWxJek", timestampSeconds: 1614265330, body: '{"test": 2432232314}' },
    ["whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw" as Awaited<ReturnType<typeof newSigningSecret>>],
  );
  expect(headers["webhook-signature"]).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
});
