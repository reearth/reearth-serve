import { CHECKSUM_HEADERS } from "./payload";
import type { AuthenticatedRequest } from "./auth";
import { unsupported, type S3Error } from "./errors";
import { USER_META_PREFIX } from "./wire";

/** What each operation reads. A request that names anything else is refused, never half obeyed. */
type Shape = { query: readonly string[]; amz: readonly string[]; userMeta?: true };

const BODY = ["x-amz-decoded-content-length", "x-amz-trailer", "x-amz-sdk-checksum-algorithm", ...CHECKSUM_HEADERS];
const ATTRIBUTES = ["x-amz-acl", "x-amz-storage-class"];
const COPY_CONDITIONS = ["match", "none-match", "modified-since", "unmodified-since"].map((name) => `x-amz-copy-source-if-${name}`);
export const OVERRIDES = [
  "response-content-type", "response-content-disposition", "response-content-language", "response-cache-control", "response-expires",
] as const;

const SHAPES = {
  GetObject: { query: OVERRIDES, amz: ["x-amz-checksum-mode"] },
  HeadObject: { query: OVERRIDES, amz: ["x-amz-checksum-mode"] },
  PutObject: { query: [], amz: [...BODY, ...ATTRIBUTES], userMeta: true },
  CopyObject: { query: [], amz: ["x-amz-copy-source", "x-amz-metadata-directive", ...COPY_CONDITIONS, ...ATTRIBUTES], userMeta: true },
  DeleteObject: { query: [], amz: [] },
  DeleteObjects: { query: ["delete"], amz: BODY },
  ListObjectsV2: {
    query: ["list-type", "prefix", "delimiter", "max-keys", "continuation-token", "start-after", "encoding-type", "fetch-owner"], amz: [],
  },
  HeadBucket: { query: [], amz: [] },
  GetBucketLocation: { query: ["location"], amz: [] },
  CreateMultipartUpload: {
    query: ["uploads"], amz: ["x-amz-checksum-algorithm", "x-amz-checksum-type", ...ATTRIBUTES], userMeta: true,
  },
  UploadPart: { query: ["partNumber", "uploadId"], amz: BODY },
  UploadPartCopy: { query: ["partNumber", "uploadId"], amz: ["x-amz-copy-source", "x-amz-copy-source-range", ...COPY_CONDITIONS] },
  ListParts: { query: ["uploadId", "max-parts", "part-number-marker", "encoding-type"], amz: [] },
  CompleteMultipartUpload: { query: ["uploadId"], amz: ["x-amz-checksum-type", "x-amz-mp-object-size", ...CHECKSUM_HEADERS] },
  AbortMultipartUpload: { query: ["uploadId"], amz: [] },
} satisfies Record<string, Shape>;

export type Operation = keyof typeof SHAPES;

const COMMON_AMZ = ["x-amz-date", "x-amz-content-sha256", "x-amz-user-agent"];

function bucketOperation(method: string, has: (name: string) => boolean): Operation | null {
  switch (method) {
    case "HEAD": return "HeadBucket";
    case "POST": return has("delete") ? "DeleteObjects" : null;
    case "GET": return has("location") ? "GetBucketLocation" : has("list-type") ? "ListObjectsV2" : null;
    default: return null;
  }
}

function objectOperation(method: string, has: (name: string) => boolean, copies: boolean): Operation | null {
  switch (method) {
    case "HEAD": return "HeadObject";
    case "GET": return has("uploadId") ? "ListParts" : "GetObject";
    case "PUT": return has("uploadId") || has("partNumber") ? (copies ? "UploadPartCopy" : "UploadPart") : copies ? "CopyObject" : "PutObject";
    case "POST": return has("uploads") ? "CreateMultipartUpload" : has("uploadId") ? "CompleteMultipartUpload" : null;
    case "DELETE": return has("uploadId") ? "AbortMultipartUpload" : "DeleteObject";
    default: return null;
  }
}

/** The operation a request names, once every parameter and `x-amz-*` header it carries is one the operation reads. */
export function operationOf(method: string, onObject: boolean, { query, amzHeaders, header }: AuthenticatedRequest): Operation | S3Error {
  const names = query.map(([name]) => name);
  const has = (name: string) => names.includes(name);
  const operation = onObject ? objectOperation(method, has, header("x-amz-copy-source") !== null) : bucketOperation(method, has);
  if (!operation) return unsupported(`${method} on ${onObject ? "an object" : "a bucket"}${names.length > 0 ? ` with ${names.join(", ")}` : ""}`);
  const shape: Shape = SHAPES[operation];
  const parameter = names.find((name) => name !== "x-id" && !shape.query.includes(name));
  if (parameter !== undefined) return unsupported(`the ${parameter} parameter on ${operation}`);
  const twice = names.find((name, i) => names.indexOf(name) !== i);
  if (twice !== undefined) return unsupported(`the ${twice} parameter given twice`);
  const amz = amzHeaders.find((name) =>
    !COMMON_AMZ.includes(name) && !shape.amz.includes(name) && !(shape.userMeta && name.startsWith(USER_META_PREFIX)));
  return amz === undefined ? operation : unsupported(`the ${amz} header on ${operation}`);
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  const request = (query: string[], amz: Record<string, string> = {}) => ({
    query: query.map((name) => [name, "1"] as const), amzHeaders: Object.keys(amz), header: (name: string) => amz[name] ?? null,
  }) as unknown as AuthenticatedRequest;

  test.each<[string, boolean, string[], Record<string, string>, Operation]>([
    ["GET", true, [], {}, "GetObject"],
    ["GET", true, ["x-id", "response-content-type"], {}, "GetObject"],
    ["PUT", true, [], { "x-amz-meta-a": "1", "x-amz-acl": "private" }, "PutObject"],
    ["PUT", true, [], { "x-amz-copy-source": "a/b" }, "CopyObject"],
    ["PUT", true, ["partNumber", "uploadId"], {}, "UploadPart"],
    ["PUT", true, ["partNumber", "uploadId"], { "x-amz-copy-source": "a/b" }, "UploadPartCopy"],
    ["GET", true, ["uploadId"], {}, "ListParts"],
    ["POST", true, ["uploads"], {}, "CreateMultipartUpload"],
    ["POST", true, ["uploadId"], {}, "CompleteMultipartUpload"],
    ["DELETE", true, ["uploadId"], {}, "AbortMultipartUpload"],
    ["DELETE", true, [], {}, "DeleteObject"],
    ["GET", false, ["list-type", "prefix"], {}, "ListObjectsV2"],
    ["GET", false, ["location"], {}, "GetBucketLocation"],
    ["POST", false, ["delete"], {}, "DeleteObjects"],
    ["HEAD", false, [], {}, "HeadBucket"],
  ])("%s on an object: %s with %j %j is %s", (method, onObject, query, amz, operation) => {
    expect(operationOf(method, onObject, request(query, amz))).toBe(operation);
  });

  test.each<[string, boolean, string[], Record<string, string>]>([
    ["GET", false, []],
    ["GET", false, ["versions"]],
    ["GET", false, ["uploads"]],
    ["PUT", false, []],
    ["DELETE", false, []],
    ["GET", true, ["acl"]],
    ["PUT", true, ["acl"]],
    ["PUT", true, ["tagging"]],
    ["GET", true, ["versionId"]],
    ["GET", true, ["partNumber"]],
    ["GET", true, ["response-content-encoding"]],
    ["POST", true, ["select"]],
    ["PATCH", true, []],
    ["PUT", true, [], { "x-amz-server-side-encryption": "AES256" }],
    ["PUT", true, [], { "x-amz-tagging": "a=b" }],
    ["PUT", true, [], { "x-amz-grant-read": "id=1" }],
    ["PUT", true, [], { "x-amz-checksum-md5": "x" }],
    ["PUT", true, [], { "x-amz-expected-bucket-owner": "1" }],
    ["GET", true, [], { "x-amz-meta-a": "1" }],
    ["GET", false, ["list-type", "prefix", "prefix"]],
  ].map(([a, b, c, d]) => [a, b, c, d ?? {}] as [string, boolean, string[], Record<string, string>]))(
    "%s on an object: %s with %j %j is not implemented", (method, onObject, query, amz) => {
      expect(operationOf(method, onObject, request(query, amz))).toMatchObject({ code: "NotImplemented" });
    });
}
