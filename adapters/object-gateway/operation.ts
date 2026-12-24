import type { ObjectAction } from "../../core/container/grant";
import { objectPath } from "../s3/client";
import { decodeStrictly } from "./sigv4";
import { denied, invalid, Refusal } from "./refusal";

const MAX_PARTS = 10_000;

export type Operation =
  | { name: "GetObject" | "HeadObject" | "PutObject" | "DeleteObject" | "CreateMultipartUpload" }
  | { name: "UploadPart"; uploadId: string; partNumber: number }
  | { name: "CompleteMultipartUpload" | "AbortMultipartUpload"; uploadId: string };

export const ACTIONS: Record<Operation["name"], ObjectAction> = {
  GetObject: "read",
  HeadObject: "read",
  PutObject: "write",
  CreateMultipartUpload: "write",
  UploadPart: "write",
  CompleteMultipartUpload: "write",
  AbortMultipartUpload: "write",
  DeleteObject: "delete",
};

/** The S3 calls of the containers, by method and query parameters. Anything else is refused. */
const OPERATIONS: Record<string, Operation["name"]> = {
  "GET ": "GetObject",
  "HEAD ": "HeadObject",
  "PUT ": "PutObject",
  "DELETE ": "DeleteObject",
  "POST uploads": "CreateMultipartUpload",
  "PUT partNumber,uploadId": "UploadPart",
  "POST uploadId": "CompleteMultipartUpload",
  "DELETE uploadId": "AbortMultipartUpload",
};

export function parseOperation(method: string, params: ReadonlyMap<string, string>): Operation {
  const names = [...params.keys()].filter((name) => name !== "x-id").sort();
  const name = OPERATIONS[`${method} ${names.join(",")}`];
  if (!name || (params.has("x-id") && params.get("x-id") !== name) || params.get("uploads")) {
    throw denied("the operation is not supported");
  }
  const uploadId = params.get("uploadId") ?? "";
  switch (name) {
    case "UploadPart": {
      const number = params.get("partNumber") ?? "";
      const partNumber = Number(number);
      if (!/^[1-9]\d{0,4}$/.test(number) || partNumber > MAX_PARTS) throw invalid("the part number is not valid");
      return { name, uploadId, partNumber };
    }
    case "CompleteMultipartUpload":
    case "AbortMultipartUpload":
      return { name, uploadId };
    default:
      return { name };
  }
}

/** The object key under `prefix`, or a refusal when the path could name anything else. */
export function parseKey(path: string, prefix: string): string {
  if (!path.startsWith(prefix)) throw denied();
  const encoded = path.slice(prefix.length);
  // Segment by segment, so an encoded slash is never taken for a separator.
  const key = encoded.split("/").map((segment) => {
    const decoded = decodeStrictly(segment);
    if (decoded.includes("/")) throw invalid("the object key contains an encoded slash");
    return decoded;
  }).join("/");
  if (objectPath(key) === null || objectPath(decodedFurther(key)) === null) throw invalid("the object key is not valid");
  return key;
}

/** What the key would name to a store or a proxy that decodes it again. */
function decodedFurther(key: string): string {
  const next = key.replace(/%(00|25|2e|2f)/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return next === key ? key : decodedFurther(next);
}

export function parseRange(header: string | null): { offset: number; length: number } | undefined {
  if (header === null) return undefined;
  const match = /^bytes=(\d{1,15})-(\d{1,15})$/.exec(header);
  const [offset, last] = (match ?? []).slice(1).map(Number);
  if (!match || last < offset) throw new Refusal(416, "InvalidRange", "the range must be bytes=first-last");
  return { offset, length: last - offset + 1 };
}
