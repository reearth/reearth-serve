import { describe, expect, test } from "vitest";
import { NO_QUOTAS, parseStorageQuotas } from "./quota";

describe("parseStorageQuotas", () => {
  test("every quota is off while unset", () => {
    expect(parseStorageQuotas({})).toEqual(NO_QUOTAS);
  });

  test("each setting limits its own kind of scope", () => {
    expect(parseStorageQuotas({ STORAGE_QUOTA_PROJECT_BYTES: "1", STORAGE_QUOTA_WORKSPACE_BYTES: "9007199254740991" }))
      .toEqual({ project: 1, workspace: Number.MAX_SAFE_INTEGER, anonymous: null });
  });

  test("a number written without quotes in wrangler.toml is read as one", () => {
    expect(parseStorageQuotas({ STORAGE_QUOTA_PROJECT_BYTES: 1024 as unknown as string }).project).toBe(1024);
  });

  describe.each(["STORAGE_QUOTA_PROJECT_BYTES", "STORAGE_QUOTA_WORKSPACE_BYTES", "STORAGE_QUOTA_ANONYMOUS_BYTES"])("%s", (setting) => {
    test.each(["", " ", "0", "-1", "1.5", "1e9", "10GB", " 10", "0x10", "9007199254740992", "Infinity"])("refuses %j and names the setting", (value) => {
      expect(() => parseStorageQuotas({ [setting]: value })).toThrow(setting);
    });
  });
});
