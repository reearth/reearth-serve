import { describe, expect, test } from "vitest";
import { anonymousUploadEnabled } from "./anonymous-upload";

const PUBLIC = "https://serve.example.test";

describe("anonymousUploadEnabled", () => {
  test.each([undefined, "", "1", "TRUE", "True", "yes", " true"])("ENABLED=%j stays off on any base URL", (value) => {
    for (const BASE_URL of ["http://localhost:8788", PUBLIC]) {
      expect(anonymousUploadEnabled({ ANONYMOUS_UPLOAD_ENABLED: value, BASE_URL })).toBe(false);
      expect(anonymousUploadEnabled({
        ANONYMOUS_UPLOAD_ENABLED: value, ANONYMOUS_UPLOAD_IN_PRODUCTION: "true", BASE_URL,
      })).toBe(false);
    }
  });

  test.each([
    "http://localhost:8788",
    "http://LOCALHOST:8788/",
    "http://localhost.:8788",
    "http://serve.localhost:8788",
    "http://127.0.0.1:8788",
    "http://127.1.2.3",
    "http://127.1",
    "http://[::1]:8788",
    "http://[0:0:0:0:0:0:0:1]",
  ])("ENABLED=true on loopback %s is on without the opt-in", (BASE_URL) => {
    expect(anonymousUploadEnabled({ ANONYMOUS_UPLOAD_ENABLED: "true", BASE_URL })).toBe(true);
  });

  test.each([
    PUBLIC,
    "http://10.0.0.1:8788",
    "http://128.0.0.1",
    "http://0.0.0.0:8788",
    "http://localhost.example.test",
    "http://notlocalhost",
    "not a url",
    undefined,
  ])("ENABLED=true on non-loopback %s refuses without the opt-in", (BASE_URL) => {
    for (const optIn of [undefined, "", "1", "TRUE", "false"]) {
      expect(() => anonymousUploadEnabled({
        ANONYMOUS_UPLOAD_ENABLED: "true", ANONYMOUS_UPLOAD_IN_PRODUCTION: optIn, BASE_URL,
      })).toThrow(/ANONYMOUS_UPLOAD_IN_PRODUCTION="true".*unset ANONYMOUS_UPLOAD_ENABLED/);
    }
    expect(anonymousUploadEnabled({
      ANONYMOUS_UPLOAD_ENABLED: "true", ANONYMOUS_UPLOAD_IN_PRODUCTION: "true", BASE_URL,
    })).toBe(true);
  });

  test("the error names the BASE_URL host", () => {
    expect(() => anonymousUploadEnabled({ ANONYMOUS_UPLOAD_ENABLED: "true", BASE_URL: PUBLIC }))
      .toThrow(/BASE_URL host "serve\.example\.test"/);
  });

  test("an explicit base URL wins over env.BASE_URL", () => {
    const env = { ANONYMOUS_UPLOAD_ENABLED: "true", BASE_URL: PUBLIC };
    expect(anonymousUploadEnabled(env, "http://localhost:9000")).toBe(true);
    expect(() => anonymousUploadEnabled({ ...env, BASE_URL: undefined }, PUBLIC)).toThrow(/ANONYMOUS_UPLOAD_IN_PRODUCTION/);
  });
});
