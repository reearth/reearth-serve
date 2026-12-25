import { TOO_MANY_UPLOADS, type CompatError } from "../model";
import { element, xmlDocument } from "./xml";

const ERRORS = {
  AccessDenied: [403, "Access Denied"],
  AuthorizationHeaderMalformed: [400, "The authorization header is malformed."],
  AuthorizationQueryParametersError: [400, "The query-string authentication parameters are malformed."],
  BadDigest: [400, "The Content-MD5 or checksum value that you specified did not match what the server received."],
  EntityTooLarge: [400, "Your proposed upload exceeds the maximum allowed object size."],
  IncompleteBody: [400, "You did not provide the number of bytes specified by the Content-Length HTTP header."],
  InternalError: [500, "An internal error occurred. Try again."],
  InvalidArgument: [400, "Invalid argument."],
  InvalidDigest: [400, "The Content-MD5 or checksum value that you specified is not valid."],
  InvalidPart: [400, "One or more of the specified parts could not be found. The part might not have been uploaded, or its ETag or checksum might not match."],
  InvalidPartOrder: [400, "The list of parts was not in ascending order."],
  InvalidRange: [416, "The requested range is not satisfiable."],
  InvalidRequest: [400, "Invalid request."],
  KeyTooLongError: [400, "Your key is too long."],
  MalformedTrailerError: [400, "The request contained trailing data that was not well-formed or did not conform to our published schema."],
  MalformedXML: [400, "The XML that you provided was not well formed or did not validate against our published schema."],
  MaxMessageLengthExceeded: [400, "Your request was too large."],
  MethodNotAllowed: [405, "The specified method is not allowed against this resource."],
  MissingContentLength: [411, "You must provide the Content-Length HTTP header."],
  NoSuchBucket: [404, "The specified bucket does not exist."],
  NoSuchKey: [404, "The specified key does not exist."],
  NoSuchUpload: [404, "The specified multipart upload does not exist."],
  NotImplemented: [501, "A header or operation you provided implies functionality that is not implemented."],
  PreconditionFailed: [412, "At least one of the preconditions that you specified did not hold."],
  QuotaExceeded: [403, "The storage quota is exceeded."],
  RequestTimeTooSkewed: [403, "The difference between the request time and the server's time is too large."],
  ServiceUnavailable: [503, "The object's store did not answer. Please try again."],
  SignatureDoesNotMatch: [403, "The request signature that the server calculated does not match the signature that you provided."],
  SlowDown: [503, "Another write to this object is in progress. Please try again."],
  XAmzContentSHA256Mismatch: [400, "The provided 'x-amz-content-sha256' header does not match what was computed."],
} as const satisfies Record<string, readonly [number, string]>;

export type S3ErrorCode = keyof typeof ERRORS;

export type S3Error = { code: S3ErrorCode; message: string };

export function s3Error(code: S3ErrorCode, message?: string): S3Error {
  return { code, message: message ?? ERRORS[code][1] };
}

export type S3Result<T> = { ok: true; value: T } | { ok: false; error: S3Error };

export function refuse(code: S3ErrorCode, message?: string): { ok: false; error: S3Error } {
  return { ok: false, error: s3Error(code, message) };
}

export function unsupported(what: string): S3Error {
  return s3Error("NotImplemented", `Not implemented: ${what}.`);
}

export function s3ErrorOf(error: CompatError): S3Error {
  switch (error.code) {
    case "no_such_bucket": return s3Error("NoSuchBucket");
    case "no_such_key": return s3Error("NoSuchKey");
    case "no_such_upload": return s3Error("NoSuchUpload");
    case "conflict": return s3Error("InvalidRequest", error.message);
    case "no_such_grant": return s3Error("InvalidRequest");
    case "password_protected": return s3Error("InvalidRequest", "The object is password protected.");
    case "forbidden": return s3Error("AccessDenied");
    case "precondition_failed": return s3Error("PreconditionFailed");
    case "busy": return s3Error("SlowDown");
    case "too_many_uploads": return s3Error("SlowDown", TOO_MANY_UPLOADS);
    case "invalid": return s3Error("InvalidArgument", error.message);
    case "too_large": return s3Error("EntityTooLarge");
    case "bad_digest": return s3Error("BadDigest");
    case "invalid_part": return s3Error("InvalidPart");
    case "upstream_unavailable": return s3Error("ServiceUnavailable");
    case "not_implemented": return unsupported(error.what);
  }
}

export function s3ErrorResponse(error: S3Error, method = "GET"): Response {
  const [status] = ERRORS[error.code];
  const headers: Record<string, string> = { "Cache-Control": "no-store", "Content-Type": "application/xml" };
  if (status === 503) headers["Retry-After"] = "1";
  if (method === "HEAD") return new Response(null, { status, headers });
  return new Response(xmlDocument(`<Error>${element("Code", error.code)}${element("Message", error.message)}</Error>`), { status, headers });
}
