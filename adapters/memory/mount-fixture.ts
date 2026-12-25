import { deflateRawSync } from "node:zlib";
import { fixture } from "./fixture";
import { storeCredentials } from "./service-fixture";
import { MemoryProjectStore } from "./site-fixture";
import { writeZip, type SyntheticEntry } from "./zip";
import type { ServiceRole } from "../../core/auth/types";
import { objectLayer } from "../../core/compat/layer";
import { resumableUploads } from "../../core/compat/upload";
import type {
  BucketName, CredentialId, MountRule, ObjectInfo, ObjectKey, PutMeta, Result, SizedBody,
} from "../../core/compat/model";
import type { Deps } from "../../core/types";

export const BUCKET = "media";
export const MOUNT: MountRule = { prefix: "assets/", depth: 2, strip: "skip-top" };

export async function mountFixture({ mount = MOUNT, now, ...overrides }: Partial<Deps> & { mount?: MountRule | null; now?: () => number } = {}) {
  const projects = new MemoryProjectStore();
  await projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "ws1" });
  const f = await fixture({ projects, ...overrides });
  await f.compat.insertBucket({ name: BUCKET as BucketName, projectId: "p1", mount, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
  await storeCredentials(f.compat, ["cred-viewer"], { role: "viewer" });
  await storeCredentials(f.compat, ["cred-editor"]);
  const service = (role: ServiceRole) => ({
    kind: "service" as const, id: `cred-${role}` as CredentialId, grant: { projectId: "p1", bucket: BUCKET as BucketName, role }, revokedAt: null,
  });
  const as = (role: ServiceRole) => objectLayer(f.deps, service(role), now);
  const editor = as("editor");
  return {
    ...f, editor, viewer: as("viewer"),
    uploads: resumableUploads(f.deps, service("editor"), editor, now),
    assets: () => [...f.metadata.assets.values()].filter((a) => a.projectId === "p1"),
    bindings: () => [...f.compat.bindings.values()].map((r) => `${r.kind} ${r.key}`).sort(),
    put: async (key: string, content: string | Uint8Array, over: Partial<PutMeta> = {}) => written(await editor.put(BUCKET, k(key), meta(over), bodyOf(content))),
  };
}

export type MountFixture = Awaited<ReturnType<typeof mountFixture>>;

export const k = (key: string) => key as ObjectKey;

export const meta = (over: Partial<PutMeta> = {}): PutMeta =>
  ({ contentType: "application/octet-stream", contentEncoding: null, userMeta: {}, ifGenerationMatch: null, access: null, ...over });

export function bodyOf(content: string | Uint8Array): SizedBody {
  const blob = new Blob([content as BlobPart]);
  return { stream: blob.stream(), size: blob.size };
}

export function written(result: Result<ObjectInfo>): ObjectInfo {
  if (!result.ok) throw new Error(`${result.error.code} ${"message" in result.error ? result.error.message : ""}`);
  return result.value;
}

export const stored = (name: string, text: string): SyntheticEntry => ({ name, data: new TextEncoder().encode(text) });

export function deflated(name: string, text: string): SyntheticEntry {
  const data = new TextEncoder().encode(text);
  return { name, data, method: 8, compressed: new Uint8Array(deflateRawSync(data)) };
}

export const zipOf = (...names: string[]): Uint8Array => writeZip(names.map((name) => stored(name, `body of ${name}`)));

export function shuffled<T>(items: readonly T[], rnd: (n: number) => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = rnd(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function seeded(seed: number): (n: number) => number {
  let state = seed;
  return (n) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * n);
  };
}
