import { afterEach, describe, expect, test, vi } from "vitest";
import { loadConfig } from "./config";

const OBJECT_STORE = {
  OBJECT_STORE_ENDPOINT: "https://s3.test",
  OBJECT_STORE_ACCESS_KEY_ID: "key",
  OBJECT_STORE_SECRET_ACCESS_KEY: "secret",
  OBJECT_STORE_BUCKET: "files",
};

describe("loadConfig", () => {
  afterEach(() => vi.restoreAllMocks());

  test("an empty environment yields a runnable scratch configuration", () => {
    const config = loadConfig({});
    expect(config.port).toBe(8788);
    expect(config.baseUrl).toBe("http://localhost:8788");
    expect(config.sqlitePath).toBe(":memory:");
    expect(config.objectStore).toBeNull();
    expect(config.containerLauncher).toBe("none");
    // No secret by default: protected sites (ADR-013 B7) fail closed until an
    // operator sets one, rather than running on a guessable default.
    expect(config.signingSecret).toBeUndefined();
  });

  test("containers call back at BASE_URL unless CONTAINER_CALLBACK_URL names another origin", () => {
    expect(loadConfig({ BASE_URL: "https://serve.test" }).containerCallbackUrl).toBe("https://serve.test");
    expect(loadConfig({ INTERNAL_PORT: "8789", CONTAINER_CALLBACK_URL: "http://serve:8789/" }).containerCallbackUrl).toBe("http://serve:8789");
  });

  test("with site hosts, CONTAINER_CALLBACK_URL with another host needs a side that answers it", () => {
    const withoutSites = { BASE_URL: "https://serve.test", CONTAINER_CALLBACK_URL: "http://serve:8788" };
    expect(loadConfig(withoutSites).containerCallbackUrl).toBe("http://serve:8788");
    const env = { ...withoutSites, SITE_HOST_SUFFIX: ".sites.example.net", SITE_REGISTRABLE_DOMAIN: "example.net" };
    expect(() => loadConfig(env)).toThrow("CONTAINER_CALLBACK_URL with another host than BASE_URL needs INTERNAL_PORT or SERVE_SIDE");
    expect(loadConfig({ ...env, SERVE_SIDE: "internal" }).side).toBe("internal");
    expect(loadConfig({ ...env, CONTAINER_CALLBACK_URL: "http://localhost:8788" }).side).toBe("both");
  });

  test.each(["serve:8788", "ftp://serve", "http://serve/path", "http://user:hunter2@serve", "http://serve?x=1"])(
    "a CONTAINER_CALLBACK_URL that is more than an origin fails without showing its value: %s",
    (value) => {
      expect(() => loadConfig({ CONTAINER_CALLBACK_URL: value })).toThrow(/^CONTAINER_CALLBACK_URL must be (?!.*hunter2)/);
    },
  );

  test("CONTAINER_CALLBACK_URL must not take over a compat or site host", () => {
    const taken = { BASE_URL: "https://serve.example", COMPAT_GCS_HOST: "gcs.test", SITE_HOST_SUFFIX: ".sites.example.net", SITE_REGISTRABLE_DOMAIN: "example.net" };
    for (const host of ["gcs.test", "abc.sites.example.net"]) {
      expect(() => loadConfig({ ...taken, CONTAINER_CALLBACK_URL: `http://${host}` })).toThrow(/^CONTAINER_CALLBACK_URL/);
    }
  });

  test("SIGNING_SECRET is read, and an empty value is no secret at all", () => {
    expect(loadConfig({ SIGNING_SECRET: "s3cret" }).signingSecret).toBe("s3cret");
    expect(loadConfig({ SIGNING_SECRET: "" }).signingSecret).toBeUndefined();
  });

  test("a malformed storage quota fails naming the setting", () => {
    expect(loadConfig({ STORAGE_QUOTA_WORKSPACE_BYTES: "1024" }).storageQuotas).toEqual({ project: null, workspace: 1024, anonymous: null });
    for (const setting of ["STORAGE_QUOTA_PROJECT_BYTES", "STORAGE_QUOTA_WORKSPACE_BYTES", "STORAGE_QUOTA_ANONYMOUS_BYTES"]) {
      expect(() => loadConfig({ [setting]: "10GB" })).toThrow(setting);
    }
  });

  test("without CERBOS_ENDPOINT the local directory and the policy table decide", () => {
    expect(loadConfig({}).tenancy).toEqual({ kind: "local" });
    expect(loadConfig({ CERBOS_ENDPOINT: "" }).tenancy).toEqual({ kind: "local" });
  });

  test("CERBOS_ENDPOINT selects Cerbos, and a value that is not an http(s) URL fails naming the setting", () => {
    expect(loadConfig({ CERBOS_ENDPOINT: "http://localhost:3592" }).tenancy).toEqual({
      kind: "cerbos",
      endpoint: "http://localhost:3592",
    });
    expect(() => loadConfig({ CERBOS_ENDPOINT: "localhost:3592" })).toThrow(/CERBOS_ENDPOINT/);
    expect(() => loadConfig({ CERBOS_ENDPOINT: "not a url" })).toThrow(/CERBOS_ENDPOINT/);
  });

  describe("external directory", () => {
    const oidc = { OIDC_ISSUER_URL: "https://idp.example.test/", OIDC_AUDIENCE: "serve" };
    const external = (origin: string) => ({ kind: "external", origin, issuer: oidc.OIDC_ISSUER_URL });

    test.each([
      ["https://directory.example.test", "https://directory.example.test"],
      ["  https://directory.example.test/\n", "https://directory.example.test"],
      ["http://localhost:8100", "http://localhost:8100"],
      ["http://127.0.0.1:8100", "http://127.0.0.1:8100"],
      ["http://[::1]:8100/", "http://[::1]:8100"],
    ])("EXTERNAL_DIRECTORY_URL %j selects the directory at %s", (url, origin) => {
      expect(loadConfig({ ...oidc, EXTERNAL_DIRECTORY_URL: url }).tenancy).toEqual(external(origin));
    });

    test("the old name alone selects the same directory, with or without an audience", () => {
      const env = { OIDC_ISSUER_URL: oidc.OIDC_ISSUER_URL, ACCOUNTS_URL: "https://directory.example.test" };
      expect(loadConfig(env).tenancy).toEqual(external("https://directory.example.test"));
      expect(loadConfig({ ...env, ...oidc }).tenancy).toEqual(external("https://directory.example.test"));
    });

    test("both names may hold one origin, spelled differently", () => {
      expect(loadConfig({
        ...oidc, EXTERNAL_DIRECTORY_URL: "https://directory.example.test", ACCOUNTS_URL: "https://Directory.example.test:443/",
      }).tenancy).toEqual(external("https://directory.example.test"));
    });

    test.each([
      ["both names with different origins",
        { ...oidc, EXTERNAL_DIRECTORY_URL: "https://a.test", ACCOUNTS_URL: "https://b.test" },
        "EXTERNAL_DIRECTORY_URL and its old name ACCOUNTS_URL are set to different origins"],
      ["both names with one origin and no audience",
        { OIDC_ISSUER_URL: oidc.OIDC_ISSUER_URL, EXTERNAL_DIRECTORY_URL: "https://a.test", ACCOUNTS_URL: "https://a.test" },
        "EXTERNAL_DIRECTORY_URL needs OIDC_AUDIENCE"],
      ["the new name without an audience",
        { OIDC_ISSUER_URL: oidc.OIDC_ISSUER_URL, EXTERNAL_DIRECTORY_URL: "https://a.test" }, "EXTERNAL_DIRECTORY_URL needs OIDC_AUDIENCE"],
      ["the new name with a blank audience",
        { ...oidc, OIDC_AUDIENCE: " ", EXTERNAL_DIRECTORY_URL: "https://a.test" }, "EXTERNAL_DIRECTORY_URL needs OIDC_AUDIENCE"],
      ["a blank new name beside a valid old one",
        { ...oidc, EXTERNAL_DIRECTORY_URL: "", ACCOUNTS_URL: "https://a.test" }, "EXTERNAL_DIRECTORY_URL is set but blank"],
      ["a blank old name beside a valid new one",
        { ...oidc, EXTERNAL_DIRECTORY_URL: "https://a.test", ACCOUNTS_URL: " " }, "ACCOUNTS_URL is set but blank"],
    ])("%s fails at startup", (_, env, message) => {
      expect(() => loadConfig(env)).toThrow(message);
    });

    describe.each(["EXTERNAL_DIRECTORY_URL", "ACCOUNTS_URL"])("%s", (setting) => {
      test.each([
        ["blank", { ...oidc, [setting]: "" }, `${setting} is set but blank`],
        ["whitespace", { ...oidc, [setting]: " \n" }, `${setting} is set but blank`],
        ["set beside CERBOS_ENDPOINT",
          { ...oidc, [setting]: "https://a.test", CERBOS_ENDPOINT: "http://pdp:3592" }, `Set at most one of ${setting} and CERBOS_ENDPOINT`],
        ["set with a blank issuer", { ...oidc, OIDC_ISSUER_URL: " ", [setting]: "https://a.test" }, `${setting} needs OIDC_ISSUER_URL`],
        ["set without an issuer", { OIDC_AUDIENCE: "serve", [setting]: "https://a.test" }, `${setting} needs OIDC_ISSUER_URL`],
        ["plain http to a remote host",
          { ...oidc, [setting]: "http://directory.example.test" }, `${setting} must use https unless its host is localhost, 127.0.0.1 or [::1]`],
        ["not a URL", { ...oidc, [setting]: "directory.example.test" }, `${setting} must be an http or https URL`],
        ...["https://a.test/api", "https://a.test/?x=1", "https://a.test/?", "https://a.test/#f", "https://u:p@a.test", "https://u@a.test"]
          .map((url): [string, Record<string, string>, string] =>
            [url, { ...oidc, [setting]: url }, `${setting} must be an origin, with no userinfo, path, query or fragment`]),
      ])("%s fails at startup naming the setting", (_, env, message) => {
        expect(() => loadConfig(env)).toThrow(message);
      });
    });

    test("REQUIRE_EXTERNAL_DIRECTORY=true turns a missing directory into an error", () => {
      const required = { ...oidc, REQUIRE_EXTERNAL_DIRECTORY: "true" };
      expect(() => loadConfig(required)).toThrow("EXTERNAL_DIRECTORY_URL is not set");
      expect(() => loadConfig({ ...required, CERBOS_ENDPOINT: "http://pdp:3592" })).toThrow("EXTERNAL_DIRECTORY_URL is not set");
      for (const setting of ["EXTERNAL_DIRECTORY_URL", "ACCOUNTS_URL"]) {
        expect(loadConfig({ ...required, [setting]: "https://a.test" }).tenancy).toEqual(external("https://a.test"));
      }
    });

    test("REQUIRE_EXTERNAL_DIRECTORY takes only \"true\"", () => {
      for (const value of ["", " ", "1", "TRUE", "false"]) {
        expect(() => loadConfig({ ...oidc, EXTERNAL_DIRECTORY_URL: "https://a.test", REQUIRE_EXTERNAL_DIRECTORY: value }))
          .toThrow('REQUIRE_EXTERNAL_DIRECTORY must be "true" or unset');
      }
    });

    test("the log names the local backends", async () => {
      vi.resetModules();
      const fresh = await import("./config");
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      fresh.loadConfig({});
      fresh.loadConfig({ CERBOS_ENDPOINT: "http://user:secret@pdp:3592" });
      expect(log.mock.calls).toEqual([["Tenancy: local directory"], ["Tenancy: local directory, with decisions from CERBOS_ENDPOINT"]]);
    });

    test("the log names the backend, its origin and the setting once, and warns only about the old name", () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      for (let n = 0; n < 2; n++) loadConfig({ ...oidc, EXTERNAL_DIRECTORY_URL: "https://log-new.test" });
      expect(log.mock.calls).toEqual([["Tenancy: external directory https://log-new.test, from EXTERNAL_DIRECTORY_URL"]]);
      expect(warn).not.toHaveBeenCalled();
      log.mockClear();
      for (let n = 0; n < 2; n++) loadConfig({ ...oidc, ACCOUNTS_URL: "https://log-old.test" });
      expect(log.mock.calls).toEqual([["Tenancy: external directory https://log-old.test, from ACCOUNTS_URL"]]);
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Set EXTERNAL_DIRECTORY_URL to https://log-old.test"));
    });

    test("the old name without an audience warns that foreign tokens are accepted", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      loadConfig({ OIDC_ISSUER_URL: oidc.OIDC_ISSUER_URL, ACCOUNTS_URL: "https://log-audience.test" });
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^OIDC_AUDIENCE is not set/));
    });
  });

  test("BASE_URL defaults to the configured port, not the default one", () => {
    expect(loadConfig({ PORT: "9000" }).baseUrl).toBe("http://localhost:9000");
    expect(loadConfig({ PORT: "9000", BASE_URL: "https://x.test" }).baseUrl).toBe("https://x.test");
  });

  test("anonymous uploads stay closed unless the value is \"true\", and an unclear value refuses to start", () => {
    expect(loadConfig({}).anonymousUploadEnabled).toBe(false);
    expect(loadConfig({ ANONYMOUS_UPLOAD_ENABLED: "false" }).anonymousUploadEnabled).toBe(false);
    for (const unclear of ["1", "TRUE", "yes"]) {
      expect(() => loadConfig({ ANONYMOUS_UPLOAD_ENABLED: unclear })).toThrow("ANONYMOUS_UPLOAD_ENABLED");
    }
    expect(loadConfig({ ANONYMOUS_UPLOAD_ENABLED: "true" }).anonymousUploadEnabled).toBe(true);
  });

  test("anonymous uploads on a public BASE_URL refuse to start without ANONYMOUS_UPLOAD_IN_PRODUCTION", () => {
    const anonymous = { ANONYMOUS_UPLOAD_ENABLED: "true" };
    expect(loadConfig({ ...anonymous, PORT: "9000" }).anonymousUploadEnabled).toBe(true);
    expect(loadConfig({ ...anonymous, BASE_URL: "http://127.0.0.1:8788" }).anonymousUploadEnabled).toBe(true);
    expect(() => loadConfig({ ...anonymous, BASE_URL: "https://serve.example.test" }))
      .toThrow(/ANONYMOUS_UPLOAD_IN_PRODUCTION/);
    expect(loadConfig({ ...anonymous, BASE_URL: "https://serve.example.test", ANONYMOUS_UPLOAD_IN_PRODUCTION: "true" })
      .anonymousUploadEnabled).toBe(true);
    expect(loadConfig({ BASE_URL: "https://serve.example.test", ANONYMOUS_UPLOAD_IN_PRODUCTION: "true" })
      .anonymousUploadEnabled).toBe(false);
  });

  test.each([
    ["anonymous upload on, BASE_URL unset", { ANONYMOUS_UPLOAD_ENABLED: "true" }, true],
    ["anonymous upload on, BASE_URL loopback", { ANONYMOUS_UPLOAD_ENABLED: "true", BASE_URL: "http://localhost:8788" }, true],
    ["both settings, BASE_URL unset", { ANONYMOUS_UPLOAD_ENABLED: "true", ANONYMOUS_UPLOAD_IN_PRODUCTION: "true" }, false],
    ["anonymous upload off", {}, false],
    ["anonymous upload off with the opt-in", { ANONYMOUS_UPLOAD_IN_PRODUCTION: "true" }, false],
  ])("whether the server listens on loopback only: %s", (_, env, loopbackOnly) => {
    expect(loadConfig(env).loopbackOnly).toBe(loopbackOnly);
  });

  test("numbers take no unit, and switches only true or false", () => {
    expect(loadConfig({ ASSET_TTL_SECONDS: "60", TRUST_PROXY: "false" })).toMatchObject({ assetTtlSeconds: 60, trustProxy: false });
    expect(loadConfig({ ASSET_TTL_SECONDS: "" }).assetTtlSeconds).toBe(3600);
    for (const [name, value] of [["ASSET_TTL_SECONDS", "1h"], ["ASSET_TTL_SECONDS", "0"], ["EXTRACTION_STUCK_THRESHOLD_SECONDS", "30m"], ["PORT", "http"], ["TRUST_PROXY", "1"], ["HTTP2", "yes"]]) {
      expect(() => loadConfig({ [name]: value }), `${name}=${value}`).toThrow(name);
    }
  });

  test("OBJECT_STORE_* selects the object store, with path-style addressing by default", () => {
    expect(loadConfig(OBJECT_STORE).objectStore).toMatchObject({
      endpoint: "https://s3.test",
      accessKeyId: "key",
      bucket: "files",
      region: "auto",
      pathStyle: true,
    });
  });

  test.each(Object.keys(OBJECT_STORE))("object storage without %s refuses to start", (name) => {
    expect(() => loadConfig({ ...OBJECT_STORE, [name]: undefined })).toThrow(name);
  });

  test("an unknown OBJECT_STORE_* setting refuses to start", () => {
    expect(() => loadConfig({ ...OBJECT_STORE, OBJECT_STORE_BUKCET: "files" })).toThrow("OBJECT_STORE_BUKCET");
  });

  test("an unknown CONTAINER_LAUNCHER fails loudly instead of silently doing nothing", () => {
    expect(() => loadConfig({ CONTAINER_LAUNCHER: "podman" })).toThrow('CONTAINER_LAUNCHER must be "none" or "docker"');
    expect(loadConfig({ CONTAINER_LAUNCHER: "none" }).containerLauncher).toBe("none");
  });

  const LAUNCHER = {
    ...OBJECT_STORE,
    BASE_URL: "https://serve.example.test",
    CONTAINER_LAUNCHER: "docker",
    CONTAINER_NETWORK: "serve-jobs",
    CONTAINER_EXTRACTOR_IMAGE: "extractor",
    CONTAINER_CALLBACK_URL: "http://serve:8789",
    INTERNAL_PORT: "8789",
    INTERNAL_API_SECRET: "x".repeat(32),
  };

  test("CONTAINER_LAUNCHER=docker, and stalled jobs are retried sooner with a launcher", () => {
    expect(loadConfig(LAUNCHER)).toMatchObject({
      containerLauncher: { kind: "docker" },
      containerCallbackUrl: "http://serve:8789",
      extractionStuckThresholdSeconds: 1800,
    });
    expect(loadConfig({}).extractionStuckThresholdSeconds).toBe(86_400);
    expect(loadConfig({ ...LAUNCHER, EXTRACTION_STUCK_THRESHOLD_SECONDS: "600" }).extractionStuckThresholdSeconds).toBe(600);
  });

  test.each([
    ["no network", { CONTAINER_NETWORK: undefined }, "CONTAINER_NETWORK"],
    ["no image", { CONTAINER_EXTRACTOR_IMAGE: undefined }, "CONTAINER_EXTRACTOR_IMAGE"],
    ["no port of its own for containers", { INTERNAL_PORT: undefined }, "INTERNAL_PORT"],
    ["the same port for everyone", { INTERNAL_PORT: "8788" }, "INTERNAL_PORT"],
    ["no object store", Object.fromEntries(Object.keys(OBJECT_STORE).map((name) => [name, undefined])), "OBJECT_STORE_*"],
    ["no internal secret", { INTERNAL_API_SECRET: undefined }, "INTERNAL_API_SECRET"],
    ["a short internal secret", { INTERNAL_API_SECRET: "x".repeat(31) }, "INTERNAL_API_SECRET"],
    ["a loopback callback address", { CONTAINER_CALLBACK_URL: "http://127.0.0.1:8788" }, "CONTAINER_CALLBACK_URL"],
    ["a server that listens on loopback only", { ANONYMOUS_UPLOAD_ENABLED: "true" }, "loopback"],
  ])("a launcher with %s refuses to start", (_, settings, message) => {
    expect(() => loadConfig({ ...LAUNCHER, ...settings })).toThrow(message);
  });

  test("a misspelled container setting refuses to start, with a launcher or without", () => {
    expect(() => loadConfig({ ...LAUNCHER, CONTAINER_MAX_RUNING: "8" })).toThrow("unknown container setting: CONTAINER_MAX_RUNING");
    expect(() => loadConfig({ CONTAINER_LAUNCHR: "docker" })).toThrow("CONTAINER_LAUNCHR");
    // Azure Container Apps and Distrobox set these in every container.
    expect(loadConfig({ CONTAINER_APP_NAME: "serve", CONTAINER_ID: "box" }).containerLauncher).toBe("none");
    const ofKubernetes = { CONTAINER_REGISTRY_SERVICE_HOST: "10.0.0.1", CONTAINER_REGISTRY_SERVICE_PORT_HTTP: "80", CONTAINER_REGISTRY_PORT: "tcp://10.0.0.1:80", CONTAINER_REGISTRY_PORT_80_TCP_ADDR: "10.0.0.1" };
    expect(loadConfig(ofKubernetes).containerLauncher).toBe("none");
  });

  test("a launcher that has only BASE_URL to call back to needs one that is not localhost", () => {
    const settings = { ...LAUNCHER, CONTAINER_CALLBACK_URL: undefined };
    expect(loadConfig(settings).containerCallbackUrl).toBe("https://serve.example.test");
    expect(() => loadConfig({ ...settings, BASE_URL: undefined })).toThrow("CONTAINER_CALLBACK_URL");
  });

  test("CREDENTIALED_ORIGINS is parsed, and a malformed entry refuses to start", () => {
    expect(loadConfig({}).credentialedOrigins).toEqual([]);
    expect(loadConfig({ CREDENTIALED_ORIGINS: "https://a.example.com,https://b.example.net" }).credentialedOrigins)
      .toEqual(["https://a.example.com", "https://b.example.net"]);
    expect(() => loadConfig({ CREDENTIALED_ORIGINS: "https://a.example.com/app" })).toThrow(/CREDENTIALED_ORIGINS/);
  });

  test("COMPAT_GCS_HOST takes a bare host[:port], and anything else refuses to start", () => {
    expect(loadConfig({}).compatApiHost).toBeUndefined();
    for (const good of ["storage.example.test", "storage.localhost:8788", "storage"]) {
      expect(loadConfig({ COMPAT_GCS_HOST: good }).compatApiHost).toBe(good);
    }
    for (const bad of [
      "https://storage.example.test", "storage.example.test/", "storage.example.test/gcs", "Storage.example.test",
      "user@storage.example.test", "storage.example.test:99999", "storage..example.test", " storage.example.test",
    ]) {
      expect(() => loadConfig({ COMPAT_GCS_HOST: bad })).toThrow(/COMPAT_GCS_HOST/);
    }
  });

  test("a compat host on the BASE_URL host, or one host for both, refuses to start", () => {
    expect(() => loadConfig({ COMPAT_GCS_HOST: "localhost:8788" })).toThrow(/COMPAT_GCS_HOST/);
    expect(() => loadConfig({ BASE_URL: "https://serve.example.test", COMPAT_OBJECTS_HOST: "serve.example.test" })).toThrow(/COMPAT_OBJECTS_HOST/);
    expect(() => loadConfig({ COMPAT_GCS_HOST: "storage.example.test", COMPAT_OBJECTS_HOST: "storage.example.test" }))
      .toThrow(/COMPAT_OBJECTS_HOST/);
  });

  test("an objects host under the site-host suffix, the API host or the BASE_URL host refuses to start", () => {
    expect(() => loadConfig({ SITE_HOST_SUFFIX: ".sites.example.net", SITE_REGISTRABLE_DOMAIN: "example.net", BASE_URL: "https://serve.example.test", COMPAT_OBJECTS_HOST: "o.sites.example.net" }))
      .toThrow(/COMPAT_OBJECTS_HOST/);
    expect(() => loadConfig({ COMPAT_GCS_HOST: "storage.example.test", COMPAT_OBJECTS_HOST: "objects.storage.example.test" })).toThrow(/COMPAT_OBJECTS_HOST/);
    expect(() => loadConfig({ BASE_URL: "https://serve.example.test", COMPAT_OBJECTS_HOST: "objects.serve.example.test" })).toThrow(/COMPAT_OBJECTS_HOST/);
  });

  test("site hosts refuse to start on the API's own registrable domain", () => {
    const sites = { SITE_HOST_SUFFIX: ".sites.example.net", SITE_REGISTRABLE_DOMAIN: "example.net" };
    // The Node default BASE_URL does not count: the operator must say it.
    expect(() => loadConfig(sites)).toThrow(/BASE_URL/);
    expect(() => loadConfig({ ...sites, BASE_URL: "https://api.example.net" })).toThrow(/same site/);
    expect(loadConfig({ ...sites, BASE_URL: "https://api.example.com" }).siteDomainIsPublicSuffix).toBe(false);
    expect(loadConfig({
      SITE_HOST_SUFFIX: ".localhost:8788", BASE_URL: "http://localhost:8788",
      SITE_REGISTRABLE_DOMAIN: "localhost", SITE_DOMAIN_IS_PUBLIC_SUFFIX: "true",
    }).siteDomainIsPublicSuffix).toBe(true);
  });

  test("the S3 API is off when unset, and half of its settings refuses to start", () => {
    const COMPAT_SECRET_KEYS = JSON.stringify({ active: "a", keys: { a: btoa("x".repeat(32)) } });
    expect(loadConfig({}).compatS3).toBeNull();
    expect(loadConfig({ COMPAT_S3_HOST: "s3.example.test", COMPAT_SECRET_KEYS }).compatS3).toMatchObject({ host: "s3.example.test", region: "us-east-1" });
    expect(() => loadConfig({ COMPAT_S3_HOST: "s3.example.test" })).toThrow(/COMPAT_SECRET_KEYS/);
    expect(() => loadConfig({ COMPAT_SECRET_KEYS })).toThrow(/COMPAT_S3_HOST/);
    expect(() => loadConfig({ COMPAT_S3_HOST: "s3.example.test", COMPAT_GCS_HOST: "s3.example.test", COMPAT_SECRET_KEYS })).toThrow(/COMPAT_S3_HOST/);
  });

  test("upstreams and the archive notice are off when unset, and a broken setting refuses to start without repeating it", () => {
    expect(loadConfig({})).toMatchObject({ compatUpstreams: null, compatNotice: null });
    const profile = { endpoint: "https://store.example.test", region: "auto", bucket: "old", accessKeyId: "AK", secretAccessKey: "upstream-secret", projectId: "p1" };
    expect(loadConfig({ COMPAT_UPSTREAMS: JSON.stringify({ old: profile }) }).compatUpstreams?.has("old")).toBe(true);
    for (const broken of [{ ...profile, endpoint: "http://store.example.test" }, { ...profile, projectId: undefined }, { ...profile, extra: 1 }]) {
      const start = () => loadConfig({ COMPAT_UPSTREAMS: JSON.stringify({ old: broken }) });
      expect(start).toThrow(/COMPAT_UPSTREAMS/);
      expect(start).not.toThrow(/upstream-secret/);
    }
    expect(() => loadConfig({ COMPAT_ARCHIVE_NOTICE: "{}" })).toThrow(/COMPAT_NOTICE_KEY/);
  });

  test("DELIVERY_TOKEN_KEYS is off when unset and refuses a short key at startup", () => {
    expect(loadConfig({}).deliveryTokenKeys).toBeNull();
    expect(() =>
      loadConfig({ DELIVERY_TOKEN_KEYS: '{"active":"k1","keys":{"k1":"c2hvcnQ="}}' }),
    ).toThrow("DELIVERY_TOKEN_KEYS: key k1 is shorter than 32 bytes");
    const secret = Buffer.alloc(32, 7).toString("base64");
    const ring = loadConfig({ DELIVERY_TOKEN_KEYS: JSON.stringify({ active: "k1", keys: { k1: secret } }) })
      .deliveryTokenKeys;
    expect(ring?.active.kid).toBe("k1");
  });
});
