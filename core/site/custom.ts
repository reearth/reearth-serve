/**
 * Custom-domain validation and the verification record (ADR-013 B5) — pure,
 * no I/O.
 *
 * `names.ts` is the equivalent for `subdomain` rows and validates a single
 * label; this validates a whole DNS name the customer already owns. The two
 * are deliberately separate rule sets: a name under our suffix is ours to
 * reserve words in, and `map.city.example.jp` is not.
 */

import type { Refusal } from "../errors";
import type { SiteHost } from "./repository";

/** The label the TXT record is published under. */
export const VERIFY_LABEL = "_reearth-serve-verify";

/** The `key=value` shape of the TXT record's contents. */
export const VERIFY_PREFIX = "reearth-serve-verify";

export const CUSTOM_HOST_ERRORS = {
  format:
    "hostname must be a DNS name of 1–253 characters with at least two labels of " +
    "1–63 letters, digits or hyphens (no leading or trailing hyphen)",
  reserved: "hostname must not be under this service's own domain",
  notCustom: "host is not a custom domain",
  unverified: "verification record not found",
  previews: "previews are not available on custom domains",
  /** The name is claimed, but its owner has not proved it: publish and claim again. */
  contested: (hostname: string, token: string) =>
    `${hostname} is claimed by another project but not verified; to take it over, publish the TXT record ` +
    `${verificationRecordName(hostname)} with the value ${verificationRecordValue(token)} and claim it again`,
  rateLimited: "too many verification lookups for this hostname; try again later",
} as const;

export type CustomHostCheck =
  | { ok: true; hostname: string }
  | Refusal;

const invalid: Refusal = { ok: false, code: "name_invalid", detail: CUSTOM_HOST_ERRORS.format };
const reserved: Refusal = { ok: false, code: "name_reserved", detail: CUSTOM_HOST_ERRORS.reserved };

const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/**
 * Validate a hostname the customer owns.
 *
 * Everything a DNS name must be (length, labels, no leading/trailing hyphen),
 * plus the two things it must not be here: under our own wildcard suffix —
 * that is a `subdomain` claim, and letting it in as `custom` would let someone
 * register a name the B2 rules reject — and the apex itself, which would take
 * the management surface down.
 */
export function validateCustomHostname(
  input: string,
  opts: { suffix?: string | undefined; apexHost?: string | undefined } = {},
): CustomHostCheck {
  // A trailing dot is the fully-qualified spelling of the same name; the Host
  // header never carries one, so the row must not either.
  const hostname = input.trim().toLowerCase().replace(/\.$/, "");

  if (hostname.length < 1 || hostname.length > 253) return invalid;
  const labels = hostname.split(".");
  // A single label is a host on somebody's internal network, not a domain the
  // public internet can reach, and it cannot carry a `_verify` record we can
  // read.
  if (labels.length < 2) return invalid;
  if (labels.some((label) => label.length < 1 || label.length > 63 || !LABEL.test(label))) {
    return invalid;
  }

  if (opts.suffix && hostname.endsWith(opts.suffix)) return reserved;
  // The suffix without its leading dot is the wildcard's own parent; a row for
  // it would answer on the zone apex.
  if (opts.suffix && hostname === opts.suffix.slice(1)) return reserved;
  if (opts.apexHost && hostname === opts.apexHost.toLowerCase()) return reserved;

  return { ok: true, hostname };
}

/** `_reearth-serve-verify.map.city.example.jp` */
export function verificationRecordName(hostname: string): string {
  return `${VERIFY_LABEL}.${hostname}`;
}

/** `reearth-serve-verify=<token>` */
export function verificationRecordValue(token: string): string {
  return `${VERIFY_PREFIX}=${token}`;
}

/** What the API tells the customer to publish, and where to point the domain. */
export interface CustomHostInstructions {
  verification: { record: string; type: "TXT"; value: string };
  cname: { target: string };
}

export function customHostInstructions(
  host: Pick<SiteHost, "hostname" | "verificationToken">,
  cnameTarget: string,
): CustomHostInstructions {
  return {
    verification: {
      record: verificationRecordName(host.hostname),
      type: "TXT",
      value: verificationRecordValue(host.verificationToken ?? ""),
    },
    cname: { target: cnameTarget },
  };
}

/**
 * The token a project publishes to prove a domain: 32 hex characters that name
 * the project and the hostname.
 *
 * It is not a secret. The proof is that whoever controls the domain's DNS
 * published it, and it stands for one project only. It is the same on every
 * claim, so a project can publish it before it holds the row.
 */
export async function verificationToken(projectId: string, hostname: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${projectId}\n${hostname}`));
  return [...new Uint8Array(digest, 0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

if (import.meta.vitest) {
  const { describe, test, expect } = import.meta.vitest;

  const SUFFIX = ".serve.example.com";
  const check = (input: string) =>
    validateCustomHostname(input, { suffix: SUFFIX, apexHost: "serve.example.com" });
  const errorOf = (input: string) => {
    const r = check(input);
    if (r.ok) return null;
    expect(r.code).toBe(r.detail === CUSTOM_HOST_ERRORS.format ? "name_invalid" : "name_reserved");
    return r.detail;
  };

  describe("validateCustomHostname accepts", () => {
    test("a normal two-or-more-label name", () => {
      expect(check("map.city.example.jp")).toEqual({ ok: true, hostname: "map.city.example.jp" });
      expect(check("example.jp")).toEqual({ ok: true, hostname: "example.jp" });
      expect(check("a-b.c-d.example")).toEqual({ ok: true, hostname: "a-b.c-d.example" });
    });

    test("mixed case, surrounding space and the fully-qualified trailing dot", () => {
      expect(check("  Map.City.Example.JP. ")).toEqual({ ok: true, hostname: "map.city.example.jp" });
    });

    test("punycode, which is plain [a-z0-9-] once encoded", () => {
      expect(check("xn--p8j2a.example.jp").ok).toBe(true);
    });
  });

  describe("validateCustomHostname rejects with the format error", () => {
    test("a single label", () => {
      expect(errorOf("localhost")).toBe(CUSTOM_HOST_ERRORS.format);
      expect(errorOf("")).toBe(CUSTOM_HOST_ERRORS.format);
    });

    test("characters outside [a-z0-9-.]", () => {
      expect(errorOf("map_1.example.jp")).toBe(CUSTOM_HOST_ERRORS.format);
      expect(errorOf("港.example.jp")).toBe(CUSTOM_HOST_ERRORS.format);
      expect(errorOf("map.example.jp:8080")).toBe(CUSTOM_HOST_ERRORS.format);
      expect(errorOf("map .example.jp")).toBe(CUSTOM_HOST_ERRORS.format);
    });

    test("an empty, over-long or hyphen-edged label", () => {
      expect(errorOf("map..example.jp")).toBe(CUSTOM_HOST_ERRORS.format);
      expect(errorOf("-map.example.jp")).toBe(CUSTOM_HOST_ERRORS.format);
      expect(errorOf("map-.example.jp")).toBe(CUSTOM_HOST_ERRORS.format);
      expect(errorOf(`${"a".repeat(64)}.example.jp`)).toBe(CUSTOM_HOST_ERRORS.format);
    });

    test("a name longer than 253 characters", () => {
      const long = `${Array.from({ length: 26 }, () => "a".repeat(9)).join(".")}.example.jp`;
      expect(long.length).toBeGreaterThan(253);
      expect(errorOf(long)).toBe(CUSTOM_HOST_ERRORS.format);
    });
  });

  describe("validateCustomHostname rejects our own domain", () => {
    test("anything under the configured suffix", () => {
      expect(errorOf("harbor.serve.example.com")).toBe(CUSTOM_HOST_ERRORS.reserved);
      expect(errorOf("a.b.serve.example.com")).toBe(CUSTOM_HOST_ERRORS.reserved);
    });

    test("the suffix's own apex and the deployment's apex", () => {
      expect(errorOf("serve.example.com")).toBe(CUSTOM_HOST_ERRORS.reserved);
      expect(
        validateCustomHostname("api.example.com", { apexHost: "api.example.com" }),
      ).toEqual({ ok: false, code: "name_reserved", detail: CUSTOM_HOST_ERRORS.reserved });
    });

    test("but a lookalike that merely starts the same is fine", () => {
      expect(check("notserve.example.com").ok).toBe(true);
    });
  });

  test("the verification record names the label and the token", () => {
    expect(verificationRecordName("map.city.example.jp")).toBe(
      "_reearth-serve-verify.map.city.example.jp",
    );
    expect(verificationRecordValue("abc")).toBe("reearth-serve-verify=abc");
  });

  test("verificationToken is 32 hex characters, fixed for one project and hostname", async () => {
    const a = await verificationToken("p1", "map.example.jp");
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(await verificationToken("p1", "map.example.jp")).toBe(a);
    expect(await verificationToken("p2", "map.example.jp")).not.toBe(a);
    expect(await verificationToken("p1", "other.example.jp")).not.toBe(a);
  });
}
