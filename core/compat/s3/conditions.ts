import type { ObjectInfo } from "../model";
import { hexOf } from "../hash";

/**
 * The entity tag, unquoted: the hex MD5 when Serve knows the MD5 of the exact
 * bytes, and otherwise a value with a `-`, which no client takes for an MD5.
 */
export function etagOf(info: Pick<ObjectInfo, "etag" | "hashes">): string {
  return info.hashes ? hexOf(info.hashes.md5) : `${info.etag}-0`;
}

export type Conditions = {
  ifMatch: string | null;
  ifNoneMatch: string | null;
  ifModifiedSince: string | null;
  ifUnmodifiedSince: string | null;
};

export type Verdict = "proceed" | "not_modified" | "precondition_failed";

export function conditionsOf(header: (name: string) => string | null, prefix = ""): Conditions {
  return {
    ifMatch: header(`${prefix}if-match`),
    ifNoneMatch: header(`${prefix}if-none-match`),
    ifModifiedSince: header(`${prefix}if-modified-since`),
    ifUnmodifiedSince: header(`${prefix}if-unmodified-since`),
  };
}

/** Clients send tags with and without the quotes. */
const names = (tag: string, etag: string): boolean => {
  const bare = tag.replace(/^"(.*)"$/, "$1");
  return bare === "*" || bare === etag;
};

/** For `If-Match` and `If-Range`: a weak tag does not say the bytes are the same, so it never matches (RFC 9110 section 8.8.3.2). */
export function strongMatch(list: string, etag: string): boolean {
  return list.split(",").some((tag) => names(tag.trim(), etag));
}

function weakMatch(list: string, etag: string): boolean {
  return list.split(",").some((tag) => names(tag.trim().replace(/^W\//, ""), etag));
}

const seconds = (ms: number) => Math.floor(ms / 1000);

/** A date that does not parse is no condition (RFC 9110 section 13.1). */
function dateOf(value: string | null): number | null {
  const at = value === null ? NaN : Date.parse(value);
  return Number.isNaN(at) ? null : seconds(at);
}

/** In the order of RFC 9110 section 13.2.2: a tag condition hides the date condition beside it. */
export function evaluate(conditions: Conditions, info: Pick<ObjectInfo, "etag" | "hashes" | "updated">): Verdict {
  const etag = etagOf(info);
  const modified = seconds(info.updated.getTime());
  const { ifMatch, ifNoneMatch } = conditions;
  const unmodifiedSince = dateOf(conditions.ifUnmodifiedSince);
  const modifiedSince = dateOf(conditions.ifModifiedSince);
  if (ifMatch !== null ? !strongMatch(ifMatch, etag) : unmodifiedSince !== null && modified > unmodifiedSince) return "precondition_failed";
  if (ifNoneMatch !== null ? weakMatch(ifNoneMatch, etag) : modifiedSince !== null && modified <= modifiedSince) return "not_modified";
  return "proceed";
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;
  const at = new Date("2026-01-02T03:04:05.678Z");
  const md5 = new Uint8Array(16).fill(0xab);
  const info = { etag: "0123456789abcdef", hashes: { md5, crc32c: 0 }, updated: at };
  const tag = `"${"ab".repeat(16)}"`;
  const none: Conditions = { ifMatch: null, ifNoneMatch: null, ifModifiedSince: null, ifUnmodifiedSince: null };
  const [before, same, after] = [-1000, 0, 1000].map((ms) => new Date(at.getTime() + ms).toUTCString());

  test("a tag is the MD5 when it is known, and cannot be one otherwise", () => {
    expect(etagOf(info)).toBe("ab".repeat(16));
    expect(etagOf({ ...info, hashes: null })).toBe("0123456789abcdef-0");
  });

  test.each<[string, Partial<Conditions>, Verdict]>([
    ["nothing", {}, "proceed"],
    ["the tag to match", { ifMatch: tag }, "proceed"],
    ["the tag without quotes", { ifMatch: "ab".repeat(16) }, "proceed"],
    ["one tag of a list", { ifMatch: `"x", ${tag}` }, "proceed"],
    ["another tag to match", { ifMatch: '"x"' }, "precondition_failed"],
    ["its own tag to match, marked weak", { ifMatch: `W/${tag}` }, "precondition_failed"],
    ["its own tag not to match, marked weak", { ifNoneMatch: `W/${tag}` }, "not_modified"],
    ["its own tag not to match", { ifNoneMatch: tag }, "not_modified"],
    ["any tag not to match", { ifNoneMatch: "*" }, "not_modified"],
    ["another tag not to match", { ifNoneMatch: '"x"' }, "proceed"],
    ["modified since before", { ifModifiedSince: before }, "proceed"],
    ["modified since its own second", { ifModifiedSince: same }, "not_modified"],
    ["unmodified since its own second", { ifUnmodifiedSince: same }, "proceed"],
    ["unmodified since before", { ifUnmodifiedSince: before }, "precondition_failed"],
    ["a matching tag beside a failing date", { ifMatch: tag, ifUnmodifiedSince: before }, "proceed"],
    ["another tag beside a date that says unmodified", { ifNoneMatch: '"x"', ifModifiedSince: after }, "proceed"],
    ["a date that does not parse", { ifModifiedSince: "yesterday" }, "proceed"],
  ])("%s", (_, conditions, verdict) => {
    expect(evaluate({ ...none, ...conditions }, info)).toBe(verdict);
  });
}
