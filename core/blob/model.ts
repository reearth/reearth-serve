/**
 * The content-addressed blob layer (ADR-017 §3).
 *
 * A direct upload that declares its SHA-256 is stored at
 * `blobs/{scope}/{sha256}/{random}`; an undeclared one keeps its per-asset
 * key. The random part makes every stored copy its own object: a key is
 * written for one reservation and never again, so a delete that arrives late
 * can only remove bytes that were already given up. Content is found through
 * the ledger, by scope and hash, never by building a key.
 *
 * A presigned upload always goes to its per-asset key (its URL names the key,
 * so the key must not depend on what the scope holds) and is switched to a
 * blob of the scope afterwards when one holds the same bytes ("adoption",
 * core/blob/adoption.ts). Extracted archives, thumbnails and derived output
 * stay under the asset's prefix either way; only the original object moves.
 * URLs do not change: `/files/{id}/…` resolves through the asset or version
 * row, and the row says where its bytes are.
 *
 * Runtime-agnostic (ADR-012): keys and rules only, no I/O.
 */
import { SINGLE_UPLOAD_EXPIRY_SECONDS } from "../asset/usecase/create-upload-session";
import { storageKey, versionStorageKey } from "../asset/usecase/shared";

export const BLOB_PREFIX = "blobs/";

/**
 * Prefix of a demo upload's scope (no project): `_demo_{sessionId}`, one
 * namespace per anonymous session, never a workspace's. A scope shared by
 * every anonymous caller would let one of them obtain another's demo file by
 * its hash, so demo bytes are deduplicated only within the session that
 * uploaded them (ADR-017 §3).
 */
export const DEMO_BLOB_SCOPE_PREFIX = "_demo_";

/** Session IDs as the session middleware mints them. Anything else gets no demo scope. */
const DEMO_SESSION_ID = /^[0-9a-f]{1,64}$/;

/**
 * Workspace IDs that can be a scope: one safe path segment that no other kind
 * of scope can equal. An external directory chooses its own IDs.
 */
const WORKSPACE_SCOPE = /^(?!p_|_demo_|\.\.?$)[\w.-]{1,128}$/;

/**
 * How long the cleanup cron keeps an object nothing references any more: a
 * blob at zero references, a reservation no upload completed, the classic
 * object an adopted row no longer uses.
 *
 * It protects readers, not the ledger: a `/files` response or an extraction
 * that resolved the key just before it was released keeps reading for a day.
 * No upload relies on it, since a reference is taken only from a reservation
 * or a `ready` blob, in one conditional write.
 */
export const BLOB_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * The deduplication scope of an upload (ADR-017 §3): the workspace of the
 * asset's project; `p_{projectId}` for a project with no workspace (the
 * column is nullable); `_demo_{sessionId}` for a demo upload, which has no
 * project. Null when a demo upload has no usable session ID, or the workspace
 * ID is not a `WORKSPACE_SCOPE`: such an upload stays out of the blob layer and
 * is stored at its classic key.
 *
 * The one place the rule lives. Project IDs are generated hex strings and
 * session IDs are hex, so no two kinds of scope can be equal, and every scope
 * is a single path segment of safe characters.
 */
export function blobScope(
  project: { id: string; workspaceId?: string | null } | null,
  sessionId?: string | null,
): string | null {
  if (!project) return sessionId && DEMO_SESSION_ID.test(sessionId) ? `${DEMO_BLOB_SCOPE_PREFIX}${sessionId}` : null;
  if (project.workspaceId) return WORKSPACE_SCOPE.test(project.workspaceId) ? project.workspaceId : null;
  return `p_${project.id}`;
}

/** One stored copy of some content. */
export interface BlobRefKey {
  /** `blobs/{scope}/{sha256}/{random}`. */
  key: string;
  scope: string;
  /** Lowercase hex, as the ledger stores it. */
  sha256: string;
}

/** The asset's or version's own key, which only the row `rowId` can use. */
export interface ClassicKey {
  key: string;
  rowId: string;
}

/** A key for one new copy of `sha256` in `scope`. Every call names a different object. */
export function newBlobRef(scope: string, sha256: string): BlobRefKey {
  return { key: `${BLOB_PREFIX}${scope}/${sha256}/${crypto.randomUUID().replaceAll("-", "")}`, scope, sha256 };
}

const BLOB_INDEXES = [".container.v1", ".container-stripped.v1"] as const;

/**
 * Where the container index of the zip at `blobKey` is stored (ADR-018 §8). It
 * is made from the bytes and one thing more: whether their single root folder
 * is left out of the paths, which a row's filename decides. So a blob has at
 * most two, shared by its rows. No row owns one; they go with the blob.
 */
export function blobIndexKey(blobKey: string, rootPrefix: string): string {
  return blobKey + BLOB_INDEXES[rootPrefix === "" ? 0 : 1];
}

/** `blobKey` and every other object that lives and dies with it. */
export function blobObjects(blobKey: string): string[] {
  return blobKey.startsWith(BLOB_PREFIX) ? [blobKey, ...BLOB_INDEXES.map((suffix) => blobKey + suffix)] : [blobKey];
}

/** The blob an object under `blobs/` belongs to: itself, or the zip it indexes. */
export function blobOfObject(key: string): string {
  const suffix = BLOB_INDEXES.find((s) => key.endsWith(s));
  return suffix ? key.slice(0, -suffix.length) : key;
}

/** An object to delete once nobody can be reading it, or writing it, any more. */
export interface Retirement {
  key: string;
  /** The grace period starts here. */
  since: number;
}

/**
 * The retirement of a classic object. The presigned URL of a single upload can
 * still write that key until it expires, whatever happened to the row, so the
 * grace period starts no earlier than that. Those of an upload in parts cannot,
 * once the parts are joined. `createdAt` is when the session of an asset began,
 * or when that of a version was completed.
 */
export function classicRetirement(asset: { id: string; filename: string; createdAt: number }, now: number): Retirement {
  return { key: storageKey(asset.id, asset.filename), since: linkOver(asset.createdAt, now) };
}

export function linkOver(createdAt: number, now: number): number {
  return Math.max(now, createdAt + SINGLE_UPLOAD_EXPIRY_SECONDS * 1000);
}

/**
 * The storage key of a row's original bytes — the uploaded file itself, not
 * an extracted entry or a thumbnail.
 *
 * Every reader goes through here and none rebuilds a key on its own:
 *
 * - `blobKey` set → the blob layer (ADR-017 §3).
 * - a version row → `assets/{assetId}/v/{versionId}/{filename}` (ADR-005).
 * - an asset row  → `assets/{assetId}/{filename}`: the first upload, which
 *   has no version row.
 *
 * A version is told from an asset by its `assetId`.
 *
 * An asset row's `blobKey` may be set once after the row was written, when a
 * presigned upload's classic object is replaced by the scope's identical blob
 * (adoption, core/blob/adoption.ts). So the key is resolved from the row on
 * every request, never remembered across requests; the classic object stays
 * readable for `BLOB_GRACE_MS` after the switch for readers that resolved it
 * just before.
 */
export function originalKey(
  row: { id: string; filename: string; assetId?: string; blobKey?: string | null },
): string {
  if (row.blobKey) return row.blobKey;
  if (row.assetId !== undefined) return versionStorageKey(row.assetId, row.id, row.filename);
  return storageKey(row.id, row.filename);
}

if (import.meta.vitest) {
  const { test, expect, describe } = import.meta.vitest;
  const SHA = "ab".repeat(32);

  describe("blobScope", () => {
    test("is the project's workspace", () => {
      expect(blobScope({ id: "p1", workspaceId: "w1" })).toBe("w1");
    });
    test("is p_{projectId} for a project with no workspace", () => {
      expect(blobScope({ id: "p1" })).toBe("p_p1");
      expect(blobScope({ id: "p1", workspaceId: null })).toBe("p_p1");
      expect(blobScope({ id: "p1", workspaceId: "" })).toBe("p_p1");
    });
    test.each([
      ["a slash", "w1/x"], ["the prefix of a project's scope", "p_p1"], ["the prefix of a session's scope", "_demo_0123456789abcdef"],
      ["only dots", ".."], ["one dot", "."], ["a space", "w 1"], ["a control character", "w1\n"],
    ])("is null for a workspace ID with %s, so the upload is not shared", (_, workspaceId) => {
      expect(blobScope({ id: "p1", workspaceId })).toBeNull();
    });
    test.each(["w1", "0123456789abcdef", "01JFZX9Q4T8V2M6N", "7f3c1a52-1b2e-4c55-9a7d-0a1b2c3d4e5f", "team_a.b", "_a1", "-a1", "V1StGXR8_Z5jdHi6B-myT"])("takes the workspace ID %s", (workspaceId) => {
      expect(blobScope({ id: "p1", workspaceId })).toBe(workspaceId);
    });
    test("is _demo_{sessionId} without a project: one scope per anonymous session", () => {
      expect(blobScope(null, "0123456789abcdef")).toBe("_demo_0123456789abcdef");
      expect(blobScope(null, "fedcba9876543210")).not.toBe(blobScope(null, "0123456789abcdef"));
    });
    test("is null for a demo upload without a well-formed session ID", () => {
      expect(blobScope(null)).toBeNull();
      expect(blobScope(null, null)).toBeNull();
      expect(blobScope(null, "")).toBeNull();
      expect(blobScope(null, "../x")).toBeNull();
      expect(blobScope(null, "a/b")).toBeNull();
    });
  });

  test("newBlobRef names a new object under the scope and hash every time", () => {
    const [a, b] = [newBlobRef("w1", SHA), newBlobRef("w1", SHA)];
    expect(a).toMatchObject({ scope: "w1", sha256: SHA });
    expect(a.key).toMatch(new RegExp(`^blobs/w1/${SHA}/[0-9a-f]{32}$`));
    expect(a.key).not.toBe(b.key);
  });

  describe("originalKey", () => {
    test("a blob key wins for an asset and for a version", () => {
      expect(originalKey({ id: "a1", filename: "f.zip", blobKey: `blobs/w1/${SHA}/x` })).toBe(`blobs/w1/${SHA}/x`);
      expect(originalKey({ id: "v1", assetId: "a1", filename: "f.zip", blobKey: `blobs/w1/${SHA}/x` })).toBe(`blobs/w1/${SHA}/x`);
    });
    test("a version without one is under its version prefix", () => {
      expect(originalKey({ id: "v1", assetId: "a1", filename: "f.zip" })).toBe("assets/a1/v/v1/f.zip");
      expect(originalKey({ id: "v1", assetId: "a1", filename: "f.zip", blobKey: null })).toBe("assets/a1/v/v1/f.zip");
    });
    test("an asset row without one is the legacy first-upload key", () => {
      expect(originalKey({ id: "a1", filename: "f.zip" })).toBe("assets/a1/f.zip");
    });
  });
}
