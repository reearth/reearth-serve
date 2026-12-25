import type { BucketName, ObjectKey } from "./model";

export type NoticeOutcome = "done" | "failed";

/** The completion notice of one version of an archive. Every attempt sends the same `messageId`. */
export type Notice = {
  objectRef: string;
  assetId: string;
  bucket: BucketName;
  key: ObjectKey;
  messageId: string;
  attempts: number;
  createdAt: number;
};

export type NewNotice = Pick<Notice, "objectRef" | "assetId" | "bucket" | "key">;

export type NoticeSettlement =
  /** Nothing was sent because the version is not there yet. It stays pending, with all its attempts. */
  | { state: "waiting"; error: string; nextAt: number }
  | { state: "pending"; error: string; nextAt: number }
  | { state: "sent"; outcome: NoticeOutcome }
  | { state: "dropped" | "failed"; error: string };

export interface NoticeStore {
  /** Record that a version is owed a notice. A second call does nothing, unless the first notice was dropped unsent. */
  add(notice: NewNotice, now: number): Promise<void>;
  /** Take the notice due longest until `until`. Null when none is due. */
  claim(now: number, until: number): Promise<Notice | null>;
  /** Only while this claim's attempt is the latest and the notice is still pending. */
  settle(notice: Notice, settlement: NoticeSettlement, now: number): Promise<boolean>;
}
