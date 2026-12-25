/** Operator key rings, set as `{"active":"<kid>","keys":{"<kid>":"<base64 secret>"}}`. */

export type KeyId = string & { readonly __brand: "KeyId" };

export type RingKey = { kid: KeyId; secret: Uint8Array<ArrayBuffer> };

export type KeyRing = { active: RingKey; inactive: RingKey | null };

const MIN_SECRET_BYTES = 32;
const MAX_KEYS = 2;
const SHAPE = 'expected {"active":"<kid>","keys":{"<kid>":"<base64 secret>"}}';

export function parseKeyRing(setting: string, raw: string): KeyRing {
  const refuse = (detail: string) => new Error(`${setting}: ${detail}`);

  function ringKey(kid: string, secret: unknown): RingKey {
    if (kid === "") throw refuse("a key id is empty");
    if (typeof secret !== "string") throw refuse(`key ${kid} is not a base64 string`);
    let binary: string;
    try {
      binary = atob(secret);
    } catch {
      throw refuse(`key ${kid} is not valid base64`);
    }
    if (binary.length < MIN_SECRET_BYTES) throw refuse(`key ${kid} is shorter than ${MIN_SECRET_BYTES} bytes`);
    return { kid: kid as KeyId, secret: Uint8Array.from(binary, (char) => char.charCodeAt(0)) };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw refuse("not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null) throw refuse(SHAPE);
  const { active, keys } = parsed as Record<string, unknown>;
  if (typeof active !== "string" || typeof keys !== "object" || keys === null || Array.isArray(keys)) throw refuse(SHAPE);
  const entries = Object.entries(keys);
  if (entries.length > MAX_KEYS) throw refuse(`lists ${entries.length} keys; at most ${MAX_KEYS} are allowed`);
  const ring = entries.map(([kid, secret]) => ringKey(kid, secret));
  const activeKey = ring.find((key) => key.kid === active);
  if (!activeKey) throw refuse(`active key ${active} is not listed`);
  return { active: activeKey, inactive: ring.find((key) => key !== activeKey) ?? null };
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  const long = btoa("x".repeat(32));

  test("a ring has an active key and at most one other", () => {
    const ring = parseKeyRing("SOME_KEYS", JSON.stringify({ active: "b", keys: { a: long, b: long } }));
    expect(ring.active.kid).toBe("b");
    expect(ring.inactive?.kid).toBe("a");
    expect(parseKeyRing("SOME_KEYS", JSON.stringify({ active: "a", keys: { a: long } })).inactive).toBeNull();
  });

  test.each([
    ["not json", "{"],
    ["another shape", "[]"],
    ["an unlisted active key", JSON.stringify({ active: "c", keys: { a: long } })],
    ["three keys", JSON.stringify({ active: "a", keys: { a: long, b: long, c: long } })],
    ["a short key", JSON.stringify({ active: "a", keys: { a: btoa("short-secret") } })],
    ["a key that is not base64", JSON.stringify({ active: "a", keys: { a: "short-secret!" } })],
  ])("%s is an error that names the setting and shows no secret", (_, raw) => {
    expect(() => parseKeyRing("SOME_KEYS", raw)).toThrow(/^SOME_KEYS: (?!.*short-secret)/);
  });
}
