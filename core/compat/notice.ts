import { importJWK, SignJWT } from "jose";
import type { Deps } from "../types";
import type { SubrequestBudget } from "../cleanup/usecase";
import { isArchive } from "./entry-names";
import { retryDelay } from "./import";
import { mountedArchive, openMounted, type MountDeps } from "./mount-archive";
import { resolveKey, type ResolvedFile } from "./mounts";
import { placeOf } from "./mount-rule";
import type { NewNotice, Notice, NoticeOutcome, NoticeSettlement } from "./notice-store";
import type { NoticeConfig } from "./notice-config";
import type { CompatBucket, ObjectKey } from "./model";

/**
 * The completion notice of a mounted archive (ADR-019 section 7), in the
 * shape of a Pub/Sub push: once per version, when its entries can be read or
 * never will be, to the one application the operator configured.
 */
export type NoticeDeps = MountDeps & Pick<Deps, "compatNotice">;

export const NOTICES_PER_PASS = 20;
export const NOTICE_COST = 15;
export const MAX_NOTICE_ATTEMPTS = 14;
const LEASE_MS = 5 * 60 * 1000;
const PASS_MS = 2 * 60 * 1000;
const ANSWER_MS = 15_000;
const TOKEN_SECONDS = 300;
/** How long a recorded version may take to appear before its write is taken for dead. */
const APPEARS_WITHIN_MS = 24 * 60 * 60 * 1000;
const APPEARS_AGAIN_MS = 5 * 60 * 1000;

/** The notice a version of `key` is owed once its metadata is `userMeta`. Null when it is owed none. */
export function owedNotice(
  config: NoticeConfig | null, bucket: CompatBucket, key: ObjectKey,
  { assetId, versionId }: { assetId: string; versionId: string | null }, userMeta: Record<string, string>,
): NewNotice | null {
  if (!config || config.bucket !== bucket.name || config.projectId !== bucket.projectId || !userMeta[config.metadataKey]) return null;
  const place = placeOf(bucket.mount, key);
  if (!place || place.name.includes("/") || !isArchive(place.name)) return null;
  return { objectRef: versionId ?? assetId, assetId, bucket: bucket.name, key };
}

type Judged = { kind: "send"; id: string; outcome: NoticeOutcome } | { kind: "settle"; settlement: NoticeSettlement };

async function judge(deps: NoticeDeps, config: NoticeConfig, notice: Notice, now: number): Promise<Judged> {
  const drop = (error: string): Judged => ({ kind: "settle", settlement: { state: "dropped", error } });
  const bucket = await deps.compat.findBucket(notice.bucket);
  if (!bucket || config.bucket !== bucket.name || config.projectId !== bucket.projectId) return drop("not_configured");
  const found = await resolveKey(deps, bucket, notice.key);
  const file = found.ok && found.value?.kind === "file" ? found.value : null;
  if (!file || (file.version?.id ?? file.asset.id) !== notice.objectRef) {
    if (file && await exists(deps, notice)) return drop("superseded");
    if (now - notice.createdAt >= APPEARS_WITHIN_MS) return drop("never_written");
    return { kind: "settle", settlement: { state: "waiting", error: "not_written", nextAt: now + APPEARS_AGAIN_MS } };
  }
  const id = (file.version ?? file.asset).userMeta?.[config.metadataKey];
  if (typeof id !== "string" || id === "") return drop("no_id");
  const outcome = await outcomeOf(deps, bucket, file);
  return outcome === "unknown" ? { kind: "settle", settlement: retried(notice, "unreadable", now) } : { kind: "send", id, outcome };
}

async function exists({ metadata, versions }: NoticeDeps, { objectRef, assetId }: Notice): Promise<boolean> {
  return (objectRef === assetId ? await metadata.find(assetId) : await versions.find(objectRef)) !== null;
}

/** Opening builds the entry table when there is none. An archive that is not mounted, as a 7z, never has one. */
async function outcomeOf(deps: NoticeDeps, bucket: CompatBucket, { binding, asset, version }: ResolvedFile): Promise<NoticeOutcome | "unknown"> {
  const archive = binding.kind === "folder" && bucket.mount ? mountedArchive(binding.key, bucket.mount.strip, asset, version) : null;
  if (!archive) return "failed";
  const opened = await openMounted(deps, archive);
  if (opened.ok) return "done";
  return opened.reason === "missing" ? "unknown" : "failed";
}

function retried({ attempts }: Notice, error: string, now: number): NoticeSettlement {
  return attempts >= MAX_NOTICE_ATTEMPTS ? { state: "failed", error } : { state: "pending", error, nextAt: now + retryDelay(attempts) };
}

export async function noticeRequest(config: NoticeConfig, { messageId, createdAt, key: objectId }: Notice, id: string, outcome: NoticeOutcome, now: number): Promise<Request> {
  const data = new TextEncoder().encode(JSON.stringify({ type: config.messageType, [config.idField]: id, status: outcome }));
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  const issuedAt = Math.floor(now / 1000);
  const [key] = config.keys;
  const token = await new SignJWT({ email: config.email, email_verified: true })
    .setProtectedHeader({ alg: "RS256", kid: key.kid, typ: "JWT" })
    .setIssuer(config.issuer).setSubject(config.email).setAudience(config.audience)
    .setIssuedAt(issuedAt).setExpirationTime(issuedAt + TOKEN_SECONDS)
    .sign(await importJWK(key.privateJwk, "RS256"));
  return new Request(config.url, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(ANSWER_MS),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      message: { data: btoa(binary), attributes: { bucketId: config.bucket, objectId }, messageId, publishTime: new Date(createdAt).toISOString() },
      subscription: `projects/${config.projectId}/subscriptions/${config.bucket}`,
    }),
  });
}

async function deliver(config: NoticeConfig, notice: Notice, id: string, outcome: NoticeOutcome, now: number): Promise<NoticeSettlement> {
  let status: number;
  try {
    const res = await fetch(await noticeRequest(config, notice, id, outcome, now));
    status = res.status;
    await res.body?.cancel().catch(() => undefined);
  } catch {
    return retried(notice, "unreachable", now);
  }
  return status >= 200 && status < 300 ? { state: "sent", outcome } : retried(notice, `status_${status}`, now);
}

export type NoticePass = { sent: number; pending: number; dropped: number; failed: number };

export async function sendNotices(deps: NoticeDeps, budget: SubrequestBudget, now: () => number = Date.now): Promise<NoticePass> {
  const pass: NoticePass = { sent: 0, pending: 0, dropped: 0, failed: 0 };
  const config = deps.compatNotice;
  if (!config) return pass;
  const started = now();
  for (let sent = 0; sent < NOTICES_PER_PASS && budget.canAfford(NOTICE_COST) && now() - started < PASS_MS; sent++) {
    budget.charge(NOTICE_COST);
    const notice = await deps.compat.notices.claim(now(), now() + LEASE_MS);
    if (!notice) break;
    const judged = await judge(deps, config, notice, now()).catch((e: unknown): Judged => {
      console.error(`compat: the archive of notice ${notice.messageId} could not be read:`, e);
      return { kind: "settle", settlement: retried(notice, "unreadable", now()) };
    });
    const settlement = judged.kind === "send" ? await deliver(config, notice, judged.id, judged.outcome, now()) : judged.settlement;
    try {
      await deps.compat.notices.settle(notice, settlement, now());
    } catch (e) {
      console.error(`compat: notice ${notice.messageId} was not recorded as ${settlement.state}, and goes again:`, e);
      continue;
    }
    pass[settlement.state === "waiting" ? "pending" : settlement.state]++;
    if (settlement.state === "failed") console.error(`compat: notice ${notice.messageId} was given up: ${settlement.error}`);
  }
  return pass;
}
