/**
 * Site-name validation (ADR-013 B2) — pure, no I/O.
 *
 * Everything the table cannot tell us lives here: DNS-label shape, the `--`
 * ban that keeps B4's preview separator unambiguous, the ID shape that lets
 * the resolver answer ID hosts without touching the table (B6), and the
 * reserved list. Uniqueness and the release cooldown need the table and are
 * checked in the use case.
 */

import type { Refusal } from "../errors";

/** Asset and version IDs: 16 lowercase hex characters (B1). */
export const ID_LABEL = /^[0-9a-f]{16}$/;

/**
 * Reserved names. Current and planned first-party subdomains plus the shapes
 * that make convincing phishing hosts. `latest` is here because B4 gives it
 * meaning; `v{digits}` is rejected by rule for the same reason.
 */
export const RESERVED_NAMES: ReadonlySet<string> = new Set([
  "www", "api", "app", "admin", "dashboard", "login", "auth", "files",
  "static", "assets", "cdn", "mail", "ftp", "ns1", "ns2", "status", "docs",
  "help", "support", "latest", "serve",
]);

/** The exact error strings B6 specifies. Handlers return these verbatim. */
export const NAME_ERRORS = {
  format:
    'name must be 3–50 lowercase letters, digits or hyphens and may not contain "--"',
  reserved: "name is reserved",
  taken: "name is taken",
} as const;

/** "name was recently released and is on cooldown until …" (B6). */
export function cooldownError(until: number): string {
  return `name was recently released and is on cooldown until ${new Date(until).toISOString()}`;
}

export type NameCheck =
  | { ok: true; name: string }
  | Refusal;

const invalid: Refusal = { ok: false, code: "name_invalid", detail: NAME_ERRORS.format };
const reserved: Refusal = { ok: false, code: "name_reserved", detail: NAME_ERRORS.reserved };

/**
 * Take the bare label out of whatever the caller sent.
 *
 * The API accepts either form, `flood-map` or the full
 * `flood-map.serve.example.com`, because the response prints the
 * full host and round-tripping it should work. A host that does not end with
 * the suffix is returned unchanged and then fails validation on its dots.
 */
export function toSiteName(input: string, suffix: string | undefined): string {
  const value = input.trim().toLowerCase().replace(/\.$/, "");
  if (suffix && value.endsWith(suffix)) {
    return value.slice(0, value.length - suffix.length);
  }
  return value;
}

/**
 * Validate a bare site name.
 *
 * Long hex and `v{n}` names report "name is reserved" rather than a format
 * error: they are well-formed labels that the system has taken for itself,
 * which is what "reserved" means to the person typing one.
 */
export function validateSiteName(input: string): NameCheck {
  const name = input.trim().toLowerCase();

  if (name.length < 3 || name.length > 50) return invalid;
  if (!/^[a-z0-9-]+$/.test(name)) return invalid;
  if (name.startsWith("-") || name.endsWith("-")) return invalid;
  // Anywhere, not just at positions 3–4 where IDNA forbids it: B4 splits on
  // the first `--`, so a name containing one would make the split ambiguous.
  if (name.includes("--")) return invalid;

  if (/^[0-9a-f]{16,}$/.test(name)) return reserved;
  if (/^v[0-9]+$/.test(name)) return reserved;
  // Hyphen-delimited parts too, so `api-v2` and `login-portal` are out. Cheap,
  // and it removes the obvious phishing shapes.
  if (name.split("-").some((part) => RESERVED_NAMES.has(part))) {
    return reserved;
  }

  return { ok: true, name };
}

if (import.meta.vitest) {
  const { describe, test, expect } = import.meta.vitest;

  const ok = (input: string) => validateSiteName(input);
  const errorOf = (input: string) => {
    const r = validateSiteName(input);
    if (r.ok) return null;
    expect(r.code).toBe(r.detail === NAME_ERRORS.format ? "name_invalid" : "name_reserved");
    return r.detail;
  };

  describe("validateSiteName accepts", () => {
    test("plain DNS labels", () => {
      expect(ok("flood-map")).toEqual({ ok: true, name: "flood-map" });
      expect(ok("abc")).toEqual({ ok: true, name: "abc" });
      expect(ok("a1b")).toEqual({ ok: true, name: "a1b" });
      expect(ok("123")).toEqual({ ok: true, name: "123" });
      expect(ok("z".repeat(50)).ok).toBe(true);
    });

    test("mixed case and surrounding space, lowercased", () => {
      expect(ok("  Flood-Map ")).toEqual({ ok: true, name: "flood-map" });
    });

    test("short hex labels and longer labels with a non-hex character", () => {
      expect(ok("3f9a1c2b4d5e6f7").ok).toBe(true);
      expect(ok("g" + "f".repeat(32)).ok).toBe(true);
      expect(ok("f".repeat(32) + "g").ok).toBe(true);
      expect(ok("3f9a1c2b4d5e6f7g").ok).toBe(true);
    });

    test("a reserved word that is not a whole hyphen-delimited part", () => {
      expect(ok("apiary").ok).toBe(true);
      expect(ok("wwwx").ok).toBe(true);
      expect(ok("serverless").ok).toBe(true);
    });

    test("v followed by something that is not only digits", () => {
      expect(ok("v1a").ok).toBe(true);
      expect(ok("viewer").ok).toBe(true);
    });
  });

  describe("validateSiteName rejects with the format error", () => {
    test("too short or too long", () => {
      expect(errorOf("ab")).toBe(NAME_ERRORS.format);
      expect(errorOf("")).toBe(NAME_ERRORS.format);
      expect(errorOf("z".repeat(51))).toBe(NAME_ERRORS.format);
      expect(errorOf("a".repeat(51))).toBe(NAME_ERRORS.format);
    });

    test("characters outside [a-z0-9-]", () => {
      expect(errorOf("Harbor_Map")).toBe(NAME_ERRORS.format);
      expect(errorOf("flood.map")).toBe(NAME_ERRORS.format);
      expect(errorOf("harbor flood")).toBe(NAME_ERRORS.format);
      expect(errorOf("港")).toBe(NAME_ERRORS.format);
      expect(errorOf("xn--p8j2a")).toBe(NAME_ERRORS.format); // punycode: also a `--`
    });

    test("leading or trailing hyphen", () => {
      expect(errorOf("-map")).toBe(NAME_ERRORS.format);
      expect(errorOf("map-")).toBe(NAME_ERRORS.format);
      expect(errorOf("---")).toBe(NAME_ERRORS.format);
    });

    test("a double hyphen anywhere, not just at positions 3–4", () => {
      expect(errorOf("v3--map")).toBe(NAME_ERRORS.format);
      expect(errorOf("ab--cd")).toBe(NAME_ERRORS.format);
      expect(errorOf("map--")).toBe(NAME_ERRORS.format);
      expect(errorOf("harbor--flood--map")).toBe(NAME_ERRORS.format);
    });
  });

  describe("validateSiteName rejects with the reserved error", () => {
    test.each([16, 17, 20, 32, 50])("%i hex digits", (length) => {
      expect(errorOf("0123456789ABCDEF".repeat(4).slice(0, length))).toBe(NAME_ERRORS.reserved);
    });

    test("version-shaped names", () => {
      expect(errorOf("v42")).toBe(NAME_ERRORS.reserved);
      expect(errorOf("v100")).toBe(NAME_ERRORS.reserved);
      // `v1` and `v0` never reach the rule — they are below the 3-character
      // minimum — but they are rejected all the same, which is what matters.
      expect(errorOf("v1")).toBe(NAME_ERRORS.format);
    });

    test("every word on the reserved list", () => {
      for (const word of RESERVED_NAMES) {
        expect(errorOf(word), word).toBe(NAME_ERRORS.reserved);
      }
    });

    test("reserved words as hyphen-delimited parts", () => {
      expect(errorOf("api-v2")).toBe(NAME_ERRORS.reserved);
      expect(errorOf("login-portal")).toBe(NAME_ERRORS.reserved);
      expect(errorOf("harbor-admin")).toBe(NAME_ERRORS.reserved);
      expect(errorOf("my-cdn-1")).toBe(NAME_ERRORS.reserved);
    });

    test("format is checked before reserved", () => {
      // `www` is reserved, but this one is malformed first.
      expect(errorOf("-www")).toBe(NAME_ERRORS.format);
    });
  });

  describe("toSiteName", () => {
    const suffix = ".serve.example.com";

    test("passes a bare label through, lowercased", () => {
      expect(toSiteName("Flood-Map", suffix)).toBe("flood-map");
    });

    test("strips the configured suffix from a full host", () => {
      expect(toSiteName("flood-map.serve.example.com", suffix)).toBe("flood-map");
      expect(toSiteName("HARBOR.SERVE.EXAMPLE.COM", suffix)).toBe("harbor");
      expect(toSiteName("harbor.serve.example.com.", suffix)).toBe("harbor");
    });

    test("leaves a host under a different suffix alone (it then fails validation)", () => {
      expect(toSiteName("map.city.example.jp", suffix)).toBe("map.city.example.jp");
      expect(validateSiteName("map.city.example.jp").ok).toBe(false);
    });

    test("without a configured suffix nothing is stripped", () => {
      expect(toSiteName("flood-map", undefined)).toBe("flood-map");
    });
  });

  test("cooldownError names the moment the name frees up", () => {
    expect(cooldownError(Date.UTC(2026, 8, 11))).toBe(
      "name was recently released and is on cooldown until 2026-09-11T00:00:00.000Z",
    );
  });
}
