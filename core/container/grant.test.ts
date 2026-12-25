import { describe, expect, test } from "vitest";
import type { JobType } from "../job/model";
import { grantAllows, grantForCallback, RunGrantCodec, type ObjectAction, type RunGrant } from "./grant";

const NOW = 1_800_000_000_000;
const expiresAt = NOW / 1000 + 60;
const extract: RunGrant = { kind: "extract", jobId: "a1", assetId: "a1", sourceKey: "assets/a1/データ.zip", expiresAt };
const version: RunGrant = { ...extract, jobId: "j1", versionId: "v1", sourceKey: "assets/a1/v/v1/data.zip" };
const thumbnail: RunGrant = { kind: "thumbnail", assetId: "a1", sourceKey: "assets/a1/photo.png", expiresAt };
const verify: RunGrant = { kind: "verify", jobId: "j1", assetId: "a1", sourceKey: "blobs/ab/cd", expiresAt };
const codec = new RunGrantCodec("shared-secret");

const actions: ObjectAction[] = ["read", "write", "delete"];
const allowed = (grant: RunGrant, key: string) => actions.filter((action) => grantAllows(grant, action, key));

describe("what a run may touch", () => {
  test.each<[string, RunGrant, string, ObjectAction[]]>([
    ["its source", extract, "assets/a1/データ.zip", ["read"]],
    ["a source outside assets/", { ...extract, sourceKey: "blobs/ab/cd" }, "blobs/ab/cd", ["read"]],
    ["an extracted file", extract, "assets/a1/files/x/y.txt", actions],
    ["its archive data", extract, "assets/a1/_archive/_log.txt", actions],
    ["its thumbnails", extract, "assets/a1/_thumbs/xs.webp", []],
    ["another original of the asset", extract, "assets/a1/other.zip", []],
    ["a version of the asset", extract, "assets/a1/v/v1/files/x", []],
    ["the source of a version", extract, "assets/a1/v/v1/data.zip", []],
    ["another asset", extract, "assets/a2/files/x", []],
    ["an asset with a longer ID", extract, "assets/a10/files/x", []],
    ["a folder with a longer name", extract, "assets/a1/files2/x", []],
    ["the folder itself", extract, "assets/a1/files/", []],
    ["a version's extracted file", version, "assets/a1/v/v1/files/x", actions],
    ["a version's source", version, "assets/a1/v/v1/data.zip", ["read"]],
    ["the asset of a version", version, "assets/a1/files/x", []],
    ["another version", version, "assets/a1/v/v2/files/x", []],
    ["a thumbnail's source", thumbnail, "assets/a1/photo.png", ["read"]],
    ["a thumbnail", thumbnail, "assets/a1/_thumbs/xs.webp", ["write"]],
    ["the files of a thumbnail's asset", thumbnail, "assets/a1/files/x", []],
    ["a version's thumbnail", { ...thumbnail, versionId: "v1" }, "assets/a1/v/v1/_thumbs/xs.webp", ["write"]],
    ["the asset's thumbnail, for a version's run", { ...thumbnail, versionId: "v1" }, "assets/a1/_thumbs/xs.webp", []],
    ["the object to hash", verify, "blobs/ab/cd", ["read"]],
    ["the files of that object's asset", verify, "assets/a1/files/x", []],
  ])("%s", (_, grant, key, expected) => {
    expect(allowed(grant, key)).toEqual(expected);
  });
});

describe("callbacks", () => {
  const STATUS = "/api/internal/jobs/j1/status";
  const EXISTS = "/api/internal/assets/a1/exists";

  async function granted(grant: RunGrant, method: string, path: string, job: { type?: JobType; assetId?: string } | null = {}): Promise<boolean> {
    const found = job && { id: "j1", assetId: "a1", type: "archive-extraction" as const, status: "running" as const, createdAt: NOW, updatedAt: NOW, ...job };
    const jobs = { find: async (id: string) => (found?.id === id ? found : null) };
    const token = await codec.bearer({ ...grant, expiresAt: Math.floor(Date.now() / 1000) + 60 });
    return (await grantForCallback({ secret: "shared-secret", jobs }, token, method, path)) !== null;
  }

  test("an extraction reports on its job and asks about its asset", async () => {
    expect(await granted(version, "POST", STATUS)).toBe(true);
    expect(await granted(version, "GET", EXISTS)).toBe(true);
    for (const [method, path] of [
      ["POST", "/api/internal/jobs/a1/status"],
      ["GET", STATUS],
      ["POST", EXISTS],
      ["GET", "/api/internal/assets/a2/exists"],
      ["POST", "/internal/cron"],
    ]) {
      expect(await granted(version, method, path), `${method} ${path}`).toBe(false);
    }
  });

  test.each<[JobType, boolean, boolean]>([
    ["archive-extraction", true, false],
    ["integrity-verification", false, true],
    ["integrity-backfill", false, true],
  ])("on a job of type %s: an extraction %s, a verification %s", async (type, byExtraction, byVerification) => {
    expect(await granted(version, "POST", STATUS, { type })).toBe(byExtraction);
    expect(await granted(verify, "POST", STATUS, { type })).toBe(byVerification);
  });

  test("a job of another asset is refused, and one that is gone is left to the route", async () => {
    expect(await granted(version, "POST", STATUS, { assetId: "a2" })).toBe(false);
    expect(await granted(version, "POST", STATUS, null)).toBe(true);
  });

  test("a verification does not ask about assets, and thumbnails call nothing", async () => {
    expect(await granted(verify, "GET", EXISTS)).toBe(false);
    expect(await granted(thumbnail, "GET", EXISTS)).toBe(false);
    expect(await granted(thumbnail, "POST", STATUS)).toBe(false);
  });
});

describe("the bearer form", () => {
  test("round-trips until the grant ends", async () => {
    const token = await codec.bearer(version);
    expect(await codec.verifyBearer(token, NOW)).toEqual(version);
    expect(await codec.verifyBearer(token, expiresAt * 1000 - 1)).toEqual(version);
    expect(await codec.verifyBearer(token, expiresAt * 1000)).toBeNull();
  });

  test("is refused when any part of it changes", async () => {
    const token = await codec.bearer(extract);
    const [prefix, , mac] = token.split(".");
    const other = (await codec.bearer({ ...extract, assetId: "a2" })).split(".")[1];
    expect(await codec.verifyBearer(`${prefix}.${other}.${mac}`, NOW)).toBeNull();
    expect(await codec.verifyBearer(await new RunGrantCodec("another-secret").bearer(extract), NOW)).toBeNull();
    for (const bad of ["", ".", "rg1.", "shared-secret", token.slice(0, -1), `${token}A`, token.replace("rg1", "rg2")]) {
      expect(await codec.verifyBearer(bad, NOW), bad).toBeNull();
    }
  });
});

describe("the S3 key pair", () => {
  test("the secret is computed again from the key ID", async () => {
    const pair = await codec.s3KeyPair(extract);
    expect(await codec.claimedBy(pair.accessKeyId)).toEqual({ claimed: extract, secretAccessKey: pair.secretAccessKey });
    expect(await codec.claimedBy("AKIAEXAMPLE")).toBeNull();
  });

  test("neither form can be made from the other, and neither holds the shared secret", async () => {
    const { accessKeyId, secretAccessKey } = await codec.s3KeyPair(extract);
    expect(await codec.verifyBearer(`${accessKeyId}.${secretAccessKey}`, NOW)).toBeNull();
    expect(`${accessKeyId}${secretAccessKey}${await codec.bearer(extract)}`).not.toContain("shared-secret");
  });
});

test.each(["", "../a2", "a1/v/v1", "a1%2f"])("an ID that could leave its prefix is never signed: %j", async (assetId) => {
  await expect(codec.bearer({ ...extract, assetId })).rejects.toThrow();
});
