import { describe, expect, test } from "vitest";
import { ownHosts, parseAllowedInternalHosts, parseWebhookUrl, targetPolicy } from "./target";

test("accepts https on a public host name, and normalises it", () => {
  expect(parseWebhookUrl("https://Hooks.Example.com:443/a/../b?token=1")).toEqual({ url: "https://hooks.example.com/b?token=1", hostname: "hooks.example.com" });
  expect(parseWebhookUrl("HTTPS://hooks.example.com")?.url).toBe("https://hooks.example.com/");
  expect(parseWebhookUrl("https://例え.jp/hook")?.hostname).toBe("xn--r8jz45g.jp");
});

test.each([
  ["another scheme", "http://hooks.example.com/"],
  ["no scheme", "hooks.example.com/"],
  ["one slash", "https:/hooks.example.com/"],
  ["no slash", "https:hooks.example.com/"],
  ["a port", "https://hooks.example.com:8443/"],
  ["port 80", "https://hooks.example.com:80/"],
  ["a user", "https://user@hooks.example.com/"],
  ["a user and password", "https://user:pass@hooks.example.com/"],
  ["an empty user", "https://@hooks.example.com/"],
  ["a user that looks like the host", "https://hooks.example.com@evil.example.net/"],
  ["a fragment", "https://hooks.example.com/#a"],
  ["an empty fragment", "https://hooks.example.com/#"],
  ["a backslash", "https://hooks.example.com\\@evil.example.net/"],
  ["a backslash in the path", "https://hooks.example.com/a\\b"],
  ["a tab in the host", "https://hooks.exam\tple.com/"],
  ["a newline", "https://hooks.example.com/\n"],
  ["a leading space", " https://hooks.example.com/"],
  ["dotted IPv4", "https://127.0.0.1/"],
  ["public IPv4", "https://8.8.8.8/"],
  ["decimal IPv4", "https://2130706433/"],
  ["hex IPv4", "https://0x7f000001/"],
  ["hex parts", "https://0x7f.0.0.1/"],
  ["octal IPv4", "https://0177.0.0.1/"],
  ["short IPv4", "https://127.1/"],
  ["IPv4 with a trailing dot", "https://127.0.0.1./"],
  ["percent-encoded IPv4", "https://%31%32%37.0.0.1/"],
  ["full-width IPv4", "https://１２７.０.０.１/"],
  ["circled digits", "https://①②⑦.⓪.⓪.①/"],
  ["IPv6", "https://[::1]/"],
  ["mapped IPv6", "https://[::ffff:127.0.0.1]/"],
  ["IPv6 with a zone", "https://[fe80::1%25eth0]/"],
  ["a name ending in a number", "https://hooks.example.123/"],
  ["a trailing dot", "https://hooks.example.com./"],
  ["an ideographic trailing dot", "https://hooks.example.com。/"],
  ["an empty label", "https://hooks..example.com/"],
  ["one label", "https://intranet/"],
  ["localhost", "https://localhost/"],
  ["under localhost", "https://a.localhost/"],
  [".local", "https://printer.local/"],
  [".internal", "https://metadata.google.internal/"],
  [".home.arpa", "https://router.home.arpa/"],
  [".onion", "https://abcdef.onion/"],
  [".test", "https://a.test/"],
  [".lan in capitals", "https://NAS.LAN/"],
  ["an underscore", "https://a_b.example.com/"],
  ["a label of 64 characters", `https://${"a".repeat(64)}.example.com/`],
  ["a name of more than 253 characters", `https://${"a.".repeat(125)}example.com/`],
  ["a URL of more than 2048 characters", `https://hooks.example.com/${"a".repeat(2048)}`],
  ["a URL too long once encoded", `https://hooks.example.com/${"é".repeat(1000)}`],
  ["nothing", ""],
])("refuses %s", (_what, url) => {
  expect(parseWebhookUrl(url)).toBeNull();
});

describe("this deployment's own hosts", () => {
  const own = ownHosts({
    baseUrl: "https://serve.example.com", siteHostSuffix: ".sites.example.net:8443", siteFallbackOrigin: "https://Fallback.example.org/",
    compatApiHost: "storage.example.com:443", compatObjectsHost: "objects.example.com",
    compatS3: { host: "s3.example.com:8443" },
  });
  const policy = targetPolicy(own, async (hostname) => hostname === "map.city.example.jp");

  test.each([
    "serve.example.com", "SERVE.example.com", "sites.example.net", "a.sites.example.net", "a.b.sites.example.net", "fallback.example.org",
    "storage.example.com", "bucket.storage.example.com", "objects.example.com", "bucket.objects.example.com", "s3.example.com", "bucket.s3.example.com", "map.city.example.jp",
  ])("%s is refused", async (host) => {
    expect(await policy(`https://${host}/hook`)).toBeNull();
  });

  test.each(["hooks.example.com", "notsites.example.net", "example.net", "serve.example.com.evil.example.org", "city.example.jp"])("%s is not one", async (host) => {
    expect(await policy(`https://${host}/hook`)).not.toBeNull();
  });

  test("with nothing else configured, only the API host is refused", async () => {
    const minimal = ownHosts({ baseUrl: "https://serve.example.com", siteHostSuffix: "", siteFallbackOrigin: undefined, compatApiHost: undefined, compatObjectsHost: undefined, compatS3: null });
    expect(minimal("serve.example.com")).toBe(true);
    expect(minimal("hooks.example.com")).toBe(false);
  });
});

test("the allow list holds exact names, and one that no URL can have is an error", () => {
  expect([...parseAllowedInternalHosts(" Hooks.corp.example.com ,b.example.com,")]).toEqual(["hooks.corp.example.com", "b.example.com"]);
  expect(parseAllowedInternalHosts(undefined).size).toBe(0);
  for (const bad of ["10.0.0.1", "*.example.com", "hooks.example.com:8443", "https://hooks.example.com", "receiver.internal", "localhost", "a.example.com/x"]) {
    expect(() => parseAllowedInternalHosts(bad), bad).toThrow("WEBHOOK_ALLOWED_INTERNAL_HOSTS");
  }
});
