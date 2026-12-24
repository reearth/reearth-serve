import { describe, expect, test } from "vitest";
import { MemoryMetadataStore } from "./fixture";
import type { AssetMetadata } from "../../core/asset/model";

const asset = (over: Partial<AssetMetadata> = {}): AssetMetadata => ({
  id: "a1", filename: "a.txt", contentType: "text/plain", size: 1, type: "file", createdAt: 0, expiresAt: 0, ...over,
} as AssetMetadata);

describe("MemoryMetadataStore.setAccessIfStill", () => {
  test("applies only while the asset still reads as the expected mode, an unset mode reading as public", async () => {
    const store = new MemoryMetadataStore();
    await store.save(asset());
    expect(await store.setAccessIfStill("a1", "restricted", "public")).toBe(false);
    expect((await store.find("a1"))?.access).toBeUndefined();
    expect(await store.setAccessIfStill("a1", "public", "restricted")).toBe(true);
    expect((await store.find("a1"))?.access).toBe("restricted");
    expect(await store.setAccessIfStill("a1", "restricted", "public")).toBe(true);
    expect((await store.find("a1"))?.access).toBe("public");
  });

  test("never matches a password asset, so its material and counter stay", async () => {
    const store = new MemoryMetadataStore();
    await store.save(asset());
    await store.setProtection("a1", { access: "password", hash: "h", salt: "s" });
    for (const from of ["public", "restricted"] as const) {
      expect(await store.setAccessIfStill("a1", from, from === "public" ? "restricted" : "public")).toBe(false);
    }
    expect((await store.find("a1"))?.access).toBe("password");
    expect(await store.findProtection("a1")).toEqual({ hash: "h", salt: "s", version: 1 });
  });

  test("answers false for a missing asset", async () => {
    expect(await new MemoryMetadataStore().setAccessIfStill("none", "public", "restricted")).toBe(false);
  });
});
