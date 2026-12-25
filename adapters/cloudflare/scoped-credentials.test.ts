import { readFileSync } from "node:fs";
import { decodeJwt, SignJWT } from "jose";
import { afterEach, describe, expect, test, vi } from "vitest";
import { extractionGrant, verificationGrant } from "../../core/container/grant";
import { scopedCredentialsOn, scopedObjectStoreEnv, temporaryCredentials } from "./scoped-credentials";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const parent = { endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`, accessKeyId: "test-key-id", secretAccessKey: "test-secret-key", bucket: "bkt" };
const NOW = 1_800_000_000_000;

const claimsOf = (sessionToken: string) => decodeJwt(atob(sessionToken).replace(/^jwt\//, ""));
const scopeOf = (sessionToken: string) => {
  const { bucket, actions, paths } = claimsOf(sessionToken);
  return { bucket, actions, paths };
};

afterEach(() => { vi.useRealTimers(); });

// The helper of https://developers.cloudflare.com/r2/examples/authenticate-r2-temp-credentials/ (16 October 2026).
async function documented(
  endpoint: string, accountId: string, parentAccessKeyId: string, parentSecretAccessKey: string, bucket: string,
  opts: { actions: string[]; ttlSeconds: number; paths: { prefixPaths?: string[]; objectPaths?: string[] } },
) {
  const claims: Record<string, unknown> = { bucket };
  claims.actions = opts.actions;
  claims.paths = { prefixPaths: opts.paths.prefixPaths ?? [], objectPaths: opts.paths.objectPaths ?? [] };
  const jwt = await new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(accountId)
    .setIssuer(parentAccessKeyId)
    .setAudience(new URL(endpoint).host)
    .setIssuedAt()
    .setExpirationTime(`${opts.ttlSeconds}s`)
    .sign(new TextEncoder().encode(parentSecretAccessKey));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(jwt));
  const secretAccessKey = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { accessKeyId: parentAccessKeyId, secretAccessKey, sessionToken: btoa(`jwt/${jwt}`) };
}

test("credentials are the ones the documentation's example makes", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  const actions = ["GetObject", "HeadObject"];
  const paths = { prefixPaths: ["data/"] };
  const ours = await temporaryCredentials({ ...parent, bucket: "my-bucket" }, { actions, paths, issuedAt: NOW / 1000, expiresAt: NOW / 1000 + 900 });
  expect(ours).toEqual(await documented(parent.endpoint, ACCOUNT, parent.accessKeyId, parent.secretAccessKey, "my-bucket", { actions, paths, ttlSeconds: 900 }));
  expect(claimsOf(ours.sessionToken)).toEqual({
    bucket: "my-bucket", actions, paths: { prefixPaths: ["data/"], objectPaths: [] },
    sub: ACCOUNT, iss: "test-key-id", aud: `${ACCOUNT}.r2.cloudflarestorage.com`, iat: 1_800_000_000, exp: 1_800_000_900,
  });
});

// container/archive-extractor/run_storage_test.go holds complete runs to the same file.
type Run = { run: { assetId: string; versionId?: string; archiveKey: string }; output: object; source: object };
const runs: Run[] = JSON.parse(readFileSync("container/archive-extractor/testdata/r2-scopes.json", "utf8"));

test.each(runs)("an extraction of $run.archiveKey writes to its folders and only reads its archive", async ({ run, output, source }) => {
  const grant = extractionGrant({ ...run, jobId: "j1", archiveFilename: "a.zip", archiveFormat: "zip" }, NOW);
  const env = await scopedObjectStoreEnv(parent, grant, NOW);
  expect(env).toEqual({
    OBJECT_STORE_ENDPOINT: parent.endpoint,
    OBJECT_STORE_BUCKET: "bkt",
    OBJECT_STORE_ACCESS_KEY_ID: "test-key-id",
    OBJECT_STORE_SECRET_ACCESS_KEY: expect.stringMatching(/^[0-9a-f]{64}$/),
    OBJECT_STORE_SESSION_TOKEN: expect.any(String),
    OBJECT_STORE_SOURCE_SECRET_ACCESS_KEY: expect.stringMatching(/^[0-9a-f]{64}$/),
    OBJECT_STORE_SOURCE_SESSION_TOKEN: expect.any(String),
  });
  expect(scopeOf(env.OBJECT_STORE_SESSION_TOKEN)).toEqual(output);
  expect(scopeOf(env.OBJECT_STORE_SOURCE_SESSION_TOKEN)).toEqual(source);
  for (const token of [env.OBJECT_STORE_SESSION_TOKEN, env.OBJECT_STORE_SOURCE_SESSION_TOKEN]) {
    expect(claimsOf(token)).toMatchObject({ iat: NOW / 1000, exp: NOW / 1000 + 25 * 60 * 60 });
  }
});

test("a verification reads one object", async () => {
  const env = await scopedObjectStoreEnv(parent, verificationGrant({ jobId: "j1", assetId: "a1", objectKey: "blobs/w1/ab/01" }, NOW), NOW);
  expect(Object.keys(env).filter((name) => name.includes("SOURCE"))).toEqual([]);
  expect(scopeOf(env.OBJECT_STORE_SESSION_TOKEN)).toEqual(runs[0].source);
});

describe("nothing is signed for", () => {
  const scope = { actions: ["GetObject"], paths: { objectPaths: ["k"] }, issuedAt: 1, expiresAt: 2 };
  test.each([
    `http://${ACCOUNT}.r2.cloudflarestorage.com`, "no URL", "https://s3.example.com", "https://acct.r2.cloudflarestorage.com",
    `https://${ACCOUNT}.r2.cloudflarestorage.com.example.com`, `https://${ACCOUNT}.r2.cloudflarestorage.com:8443`,
  ])("%s", async (endpoint) => {
    await expect(temporaryCredentials({ ...parent, endpoint }, scope)).rejects.toThrow("R2_S3_ENDPOINT");
  });

  test("but it is for a bucket in a jurisdiction", async () => {
    const { sessionToken } = await temporaryCredentials({ ...parent, endpoint: `https://${ACCOUNT}.eu.r2.cloudflarestorage.com` }, scope);
    expect(claimsOf(sessionToken)).toMatchObject({ sub: ACCOUNT, aud: `${ACCOUNT}.eu.r2.cloudflarestorage.com` });
  });
});

test("the switch is off unless set, and has no third value", () => {
  expect([undefined, "", "false", "true"].map(scopedCredentialsOn)).toEqual([false, false, false, true]);
  for (const value of ["1", "TRUE", "on", "true "]) expect(() => scopedCredentialsOn(value)).toThrow("R2_SCOPED_CREDENTIALS");
});
