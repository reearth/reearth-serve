import { parseKeyRing } from "../../auth/key-ring";
import { secretBox } from "../access-key";
import { DEFAULT_REGION, type CompatS3Config } from "./app";

export type S3Settings = Omit<CompatS3Config, "deletesPerRequest">;

const REGION = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** `host` is already parsed. The host and the key ring come together or not at all, so a key is never stored unsealed or left unusable. */
export function parseS3Settings(
  host: string | undefined,
  { region, secretKeys }: { region: string | undefined; secretKeys: string | undefined },
): S3Settings | null {
  if (!host) {
    if (secretKeys) throw new Error("COMPAT_SECRET_KEYS is set without COMPAT_S3_HOST");
    if (region) throw new Error("COMPAT_S3_REGION is set without COMPAT_S3_HOST");
    return null;
  }
  if (!secretKeys) throw new Error("COMPAT_S3_HOST is set without COMPAT_SECRET_KEYS");
  if (region && !REGION.test(region)) throw new Error(`Invalid COMPAT_S3_REGION "${region}": lowercase letters, digits and "-"`);
  return { host, region: region || DEFAULT_REGION, secrets: secretBox(parseKeyRing("COMPAT_SECRET_KEYS", secretKeys)) };
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  const secretKeys = JSON.stringify({ active: "a", keys: { a: btoa("x".repeat(32)) } });

  test("the S3 API is off when nothing is set, and us-east-1 unless named", () => {
    expect(parseS3Settings(undefined, { region: undefined, secretKeys: undefined })).toBeNull();
    expect(parseS3Settings("s3.example.com", { region: undefined, secretKeys })).toMatchObject({ host: "s3.example.com", region: "us-east-1" });
    expect(parseS3Settings("s3.example.com", { region: "eu-west-1", secretKeys })?.region).toBe("eu-west-1");
  });

  test.each<[string, string | undefined, { region: string | undefined; secretKeys: string | undefined }]>([
    ["COMPAT_SECRET_KEYS", "s3.example.com", { region: undefined, secretKeys: undefined }],
    ["COMPAT_SECRET_KEYS", undefined, { region: undefined, secretKeys }],
    ["COMPAT_S3_REGION", undefined, { region: "us-east-1", secretKeys: undefined }],
    ["COMPAT_S3_REGION", "s3.example.com", { region: "eu west/1", secretKeys }],
    ["COMPAT_SECRET_KEYS", "s3.example.com", { region: undefined, secretKeys: '{"active":"a","keys":{"a":"c2hvcnQ="}}' }],
  ])("a partial or malformed setting names %s and refuses to start", (setting, host, rest) => {
    expect(() => parseS3Settings(host, rest)).toThrow(setting);
  });
}
