/**
 * `_headers` / `_redirects` parsing and matching (ADR-013 C3).
 *
 * The caps are enforced by the parser alone. Header names and redirect targets
 * are decided again when a stored rule is applied (`core/file/site-rules.test.ts`).
 * Every rejection gets a test, not just the happy path.
 */
import { describe, expect, test } from "vitest";
import {
  boundHosting,
  MAX_CONTROL_FILE_BYTES,
  MAX_HEADER_RULES,
  MAX_HEADER_VALUE_BYTES,
  MAX_HEADERS_PER_RULE,
  MAX_HOSTING_JSON_BYTES,
  MAX_REDIRECT_RULES,
  MAX_REDIRECT_TARGET_LENGTH,
  matchHeaders,
  matchPattern,
  matchRedirect,
  parseHeaders,
  parseRedirects,
} from "./rules";

describe("parseHeaders", () => {
  test("blocks, comments, blank lines and indentation", () => {
    const { rules, warnings } = parseHeaders([
      "# a comment",
      "",
      "/*",
      "  X-Frame-Options: DENY",
      "  Referrer-Policy: no-referrer",
      "",
      "# another comment",
      "/admin/*",
      "\tContent-Security-Policy: default-src 'self'",
    ].join("\n"));

    expect(warnings).toEqual([]);
    expect(rules).toEqual([
      { pattern: "/*", headers: { "x-frame-options": "DENY", "referrer-policy": "no-referrer" } },
      { pattern: "/admin/*", headers: { "content-security-policy": "default-src 'self'" } },
    ]);
  });

  test("names are lowercased and values keep their spacing", () => {
    const { rules } = parseHeaders("/*\n  Permissions-Policy:  geolocation=(self \"https://x.test\")");
    expect(rules[0].headers["permissions-policy"]).toBe('geolocation=(self "https://x.test")');
  });

  test("the last mention of a header wins, inside a block and across blocks", () => {
    const { rules } = parseHeaders([
      "/*",
      "  X-Frame-Options: SAMEORIGIN",
      "  X-Frame-Options: DENY",
      "/a",
      "  X-Frame-Options: SAMEORIGIN",
    ].join("\n"));
    expect(rules[0].headers["x-frame-options"]).toBe("DENY");
    expect(matchHeaders(rules, "/a")).toEqual({ "x-frame-options": "SAMEORIGIN" });
    expect(matchHeaders(rules, "/b")).toEqual({ "x-frame-options": "DENY" });
  });

  test("a denylisted header is dropped with a warning, the rest of the block survives", () => {
    const { rules, warnings } = parseHeaders([
      "/*",
      "  Cache-Control: public, max-age=99999999",
      "  ETag: \"mine\"",
      "  Vary: Origin",
      "  Content-Type: text/plain",
      "  Set-Cookie: a=b",
      "  Access-Control-Allow-Origin: https://evil.test",
      "  Content-Disposition: inline",
      "  X-Content-Type-Options: sniff",
      `  X-Content-SHA256: ${"ab".repeat(32)}`,
      "  Refresh: 0; url=/elsewhere",
      "  Clear-Site-Data: \"*\"",
      "  Transfer-Encoding: chunked",
      "  Connection: close",
      "  X-Frame-Options: DENY",
    ].join("\n"));

    expect(rules).toEqual([{ pattern: "/*", headers: { "x-frame-options": "DENY" } }]);
    expect(warnings).toHaveLength(13);
    for (const name of [
      "cache-control", "etag", "vary", "content-type", "set-cookie",
      "access-control-allow-origin", "content-disposition", "x-content-type-options",
      "x-content-sha256", "refresh", "clear-site-data", "transfer-encoding", "connection",
    ]) {
      expect(warnings.some((w) => w.includes(`"${name}" cannot be set by a rule`))).toBe(true);
    }
  });

  test.each([
    "Refresh", "Clear-Site-Data", "NEL", "Report-To", "Reporting-Endpoints", "Strict-Transport-Security",
    "Service-Worker-Allowed", "Location", "Content-Location", "Alt-Svc", "Set-Cookie2", "Public-Key-Pins",
    "Connection", "Keep-Alive", "Proxy-Authenticate", "TE", "Trailer", "Transfer-Encoding", "Upgrade",
    "Expires", "Pragma", "Age", "CDN-Cache-Control", "Cloudflare-CDN-Cache-Control", "Surrogate-Control",
    "X-Accel-Redirect", "X-Sendfile",
  ])("%s is denied in any case and spacing", (name) => {
    for (const written of [name, name.toLowerCase(), name.toUpperCase(), `${name} \t`]) {
      const { rules, warnings } = parseHeaders(`/*\n  ${written}: x`);
      expect(rules).toEqual([]);
      expect(warnings).toEqual([`_headers line 2: "${name.toLowerCase()}" cannot be set by a rule`]);
    }
  });

  test("link is allowed: preload and canonical act on the site's own page", () => {
    const { rules, warnings } = parseHeaders("/*\n  Link: </app.css>; rel=preload; as=style");
    expect(warnings).toEqual([]);
    expect(rules[0].headers.link).toBe("</app.css>; rel=preload; as=style");
  });

  test("x-robots-tag is allowed — the handler still overrides it on a preview", () => {
    const { rules, warnings } = parseHeaders("/*\n  X-Robots-Tag: all");
    expect(warnings).toEqual([]);
    expect(rules[0].headers["x-robots-tag"]).toBe("all");
  });

  test("malformed lines warn without losing the file", () => {
    const { rules, warnings } = parseHeaders([
      "  X-Early: 1",
      "not-a-path",
      "  X-Orphan: 1",
      "/*",
      "  no colon here",
      "  Bad Name: 1",
      "  X-Good: 1",
    ].join("\n"));
    expect(rules).toEqual([{ pattern: "/*", headers: { "x-good": "1" } }]);
    expect(warnings).toHaveLength(5);
  });

  test("a control character in a value is refused", () => {
    const { rules, warnings } = parseHeaders("/*\n  X-Bad: ab");
    expect(rules).toEqual([]);
    expect(warnings[0]).toContain("control character");
  });

  test("a mid-pattern star is refused", () => {
    const { rules, warnings } = parseHeaders("/a/*/b\n  X: 1");
    expect(rules).toEqual([]);
    expect(warnings[0]).toContain("last segment");
  });

  test("a block with nothing usable left in it is dropped", () => {
    expect(parseHeaders("/*\n  Cache-Control: none").rules).toEqual([]);
  });

  describe("caps ignore the whole file", () => {
    test("file size", () => {
      const text = `/*\n  X-Pad: ${"a".repeat(MAX_CONTROL_FILE_BYTES)}`;
      const { rules, warnings } = parseHeaders(text);
      expect(rules).toEqual([]);
      expect(warnings).toEqual([`_headers ignored: the file is larger than ${MAX_CONTROL_FILE_BYTES} bytes`]);
    });

    test("rule count", () => {
      const text = Array.from(
        { length: MAX_HEADER_RULES + 1 },
        (_, i) => `/p${i}\n  X-A: 1`,
      ).join("\n");
      const { rules, warnings } = parseHeaders(text);
      expect(rules).toEqual([]);
      expect(warnings[0]).toContain(`more than ${MAX_HEADER_RULES} rules`);
    });

    test("headers per rule", () => {
      const headers = Array.from({ length: MAX_HEADERS_PER_RULE + 1 }, (_, i) => `  X-H${i}: 1`);
      const { rules, warnings } = parseHeaders(["/*", ...headers].join("\n"));
      expect(rules).toEqual([]);
      expect(warnings[0]).toContain(`more than ${MAX_HEADERS_PER_RULE} headers`);
    });

    test("value size", () => {
      const { rules, warnings } = parseHeaders(`/*\n  X-Big: ${"a".repeat(MAX_HEADER_VALUE_BYTES + 1)}`);
      expect(rules).toEqual([]);
      expect(warnings[0]).toContain(`larger than ${MAX_HEADER_VALUE_BYTES} bytes`);
    });

    test("exactly at the cap is accepted", () => {
      const headers = Array.from({ length: MAX_HEADERS_PER_RULE }, (_, i) => `  X-H${i}: 1`);
      expect(parseHeaders(["/*", ...headers].join("\n")).rules).toHaveLength(1);
    });
  });
});

describe("matchPattern", () => {
  test("exact, prefix and placeholder forms", () => {
    expect(matchPattern("/about", "/about")).toEqual({ params: {}, splat: "" });
    expect(matchPattern("/about", "/about/")).toBeNull();
    expect(matchPattern("/*", "/")).toEqual({ params: {}, splat: "" });
    expect(matchPattern("/*", "/a/b/c")).toEqual({ params: {}, splat: "a/b/c" });
    expect(matchPattern("/blog/*", "/blog/2026/post")).toEqual({ params: {}, splat: "2026/post" });
    expect(matchPattern("/blog/*", "/other")).toBeNull();
    expect(matchPattern("/users/:id", "/users/42")).toEqual({ params: { id: "42" }, splat: "" });
    expect(matchPattern("/users/:id", "/users/42/edit")).toBeNull();
    // A placeholder stands for a real segment.
    expect(matchPattern("/users/:id", "/users/")).toBeNull();
  });
});

describe("parseRedirects", () => {
  test("targets, statuses, comments and blank lines", () => {
    const { rules, warnings } = parseRedirects([
      "# comment",
      "",
      "/old        /new",
      "/temp       /somewhere        302",
      "/blog/*     /news/:splat      301!",
      "/users/:id  /profiles/:id     307",
      "/*          /index.html       200   # SPA",
    ].join("\n"));

    expect(warnings).toEqual([]);
    expect(rules).toEqual([
      { from: "/old", to: "/new", status: 301, force: false },
      { from: "/temp", to: "/somewhere", status: 302, force: false },
      { from: "/blog/*", to: "/news/:splat", status: 301, force: true },
      { from: "/users/:id", to: "/profiles/:id", status: 307, force: false },
      { from: "/*", to: "/index.html", status: 200, force: false },
    ]);
  });

  test("a bang on the target forces an implied 301", () => {
    expect(parseRedirects("/a /b!").rules).toEqual([
      { from: "/a", to: "/b", status: 301, force: true },
    ]);
  });

  test("external targets are refused", () => {
    const { rules, warnings } = parseRedirects([
      "/a https://evil.test/x 302",
      "/b //evil.test/x 302",
      "/c evil.test/x 302",
      "/d /ok 302",
      "/e /x\\y 302",
    ].join("\n"));
    expect(rules).toEqual([{ from: "/d", to: "/ok", status: 302, force: false }]);
    expect(warnings).toHaveLength(4);
    expect(warnings[1]).toContain("another origin");
  });

  test("a target that leaves the site once its path is resolved is refused", () => {
    const { rules, warnings } = parseRedirects([
      "/a /.//other.example 302",
      "/b /x/..//other.example 302",
      "/c /%2e%2e/other 302",
      "/d /../other 200",
      "/e /x/../ok 302",
    ].join("\n"));
    expect(rules.map((r) => r.from)).toEqual(["/e"]);
    expect(warnings).toHaveLength(4);
    for (const warning of warnings) expect(warning).toContain("leaves the site");
  });

  test("bad statuses, bad sources and malformed lines are refused", () => {
    const { rules, warnings } = parseRedirects([
      "/a /b 418",
      "/a /b 3xx",
      "/a /b 200 extra",
      "a /b 301",
      "/a",
      "/a/*/b /c 301",
    ].join("\n"));
    expect(rules).toEqual([]);
    expect(warnings).toHaveLength(6);
  });

  test("the rule-count cap ignores the file", () => {
    const text = Array.from({ length: MAX_REDIRECT_RULES + 1 }, (_, i) => `/a${i} /b${i} 301`).join("\n");
    const { rules, warnings } = parseRedirects(text);
    expect(rules).toEqual([]);
    expect(warnings[0]).toContain(`more than ${MAX_REDIRECT_RULES} rules`);
  });

  test("the file-size cap ignores the file", () => {
    const line = `/${"a".repeat(200)} /b 301\n`;
    const text = line.repeat(Math.ceil(MAX_CONTROL_FILE_BYTES / line.length) + 1);
    expect(parseRedirects(text).warnings[0]).toContain("larger than");
  });
});

test("a header value outside Latin-1 is refused with a warning", () => {
  const { rules, warnings } = parseHeaders("/*\n  Content-Language: 日本語\n  X-Own: café");
  expect(rules).toEqual([{ pattern: "/*", headers: { "x-own": "café" } }]);
  expect(warnings).toHaveLength(1);
});

describe("matchRedirect", () => {
  const { rules } = parseRedirects([
    "/first     /a   301",
    "/first     /b   302",
    "/blog/*    /news/:splat   301",
    "/u/:id/x   /users/:id     308",
    "/dead/*    /               302",
  ].join("\n"));

  test("first match wins", () => {
    expect(matchRedirect(rules, "/first")).toEqual({ to: "/a", status: 301, force: false });
  });

  test(":splat and :placeholder are substituted", () => {
    expect(matchRedirect(rules, "/blog/2026/post")).toEqual({
      to: "/news/2026/post", status: 301, force: false,
    });
    expect(matchRedirect(rules, "/u/42/x")).toEqual({ to: "/users/42", status: 308, force: false });
    // An empty splat still leaves a rooted path.
    expect(matchRedirect(rules, "/dead/")).toEqual({ to: "/", status: 302, force: false });
  });

  test("a target is judged after substitution, and a refused rule does not match", () => {
    const { rules } = parseRedirects("/s/* /:splat 302\n/s/* /fallback 302");
    expect(matchRedirect(rules, "/s/ok")?.to).toBe("/ok");
    expect(matchRedirect(rules, "/s//other.example")?.to).toBe("/fallback");
    expect(matchRedirect(rules, "/s/\t/other.example")?.to).toBe("/%09/other.example");
  });

  test("a name the pattern does not define stays as written", () => {
    const { rules } = parseRedirects("/p/* /x/:constructor/:toString/:name 302");
    expect(matchRedirect(rules, "/p/1")?.to).toBe("/x/:constructor/:toString/:name");
  });

  test("a target over the size cap is refused, stored or not", () => {
    const to = `/${"a".repeat(MAX_REDIRECT_TARGET_LENGTH)}`;
    const parsed = parseRedirects(`/a ${to} 302`);
    expect(parsed.rules).toEqual([]);
    expect(parsed.warnings).toHaveLength(1);
    expect(matchRedirect([{ from: "/a", to, status: 302, force: false }], "/a")).toBeNull();
    expect(matchRedirect([{ from: "/a", to: to.slice(0, -1), status: 302, force: false }], "/a")).not.toBeNull();
  });

  test("a rule whose substituted target is over the size cap does not match", () => {
    const { rules } = parseRedirects(`/s/* ${"/:splat".repeat(200)} 302\n/s/* /_headers?${":splat".repeat(300)} 200\n/s/* /found 302`);
    expect(rules).toHaveLength(3);
    expect(matchRedirect(rules, "/s/a")?.to).toBe("/a".repeat(200));
    expect(matchRedirect(rules, `/s/${"日".repeat(500)}`)?.to).toBe("/found");
  });

  test("a rewrite's target is the decoded file path", () => {
    const { rules } = parseRedirects("/one /a%20b.html?x=1 200\n/r/* /:splat 200");
    expect(matchRedirect(rules, "/one")?.to).toBe("/a b.html");
    expect(matchRedirect(rules, "/r/50%25 日本.txt")?.to).toBe("/50%25 日本.txt");
  });

  test("no match is null", () => {
    expect(matchRedirect(rules, "/nothing")).toBeNull();
    expect(matchRedirect([], "/anything")).toBeNull();
  });
});

describe("boundHosting", () => {
  test("small rule sets pass through untouched", () => {
    const hosting = { headers: [], redirects: [], warnings: [] };
    expect(boundHosting(hosting)).toBe(hosting);
  });

  test("an oversized rule set is dropped and says so", () => {
    const headers = Array.from({ length: 200 }, (_, i) => ({
      pattern: `/p${i}`,
      headers: { "x-pad": "a".repeat(MAX_HEADER_VALUE_BYTES) },
    }));
    const bounded = boundHosting({ headers, redirects: [], warnings: ["earlier"] });
    expect(bounded.headers).toEqual([]);
    expect(bounded.warnings[0]).toBe("earlier");
    expect(bounded.warnings[1]).toContain(`exceed ${MAX_HOSTING_JSON_BYTES} bytes`);
  });
});
