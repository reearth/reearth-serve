import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { decodeShiftJis, RootDetector } from "./names";

const vectors = JSON.parse(readFileSync(new URL("../../scripts/fixtures/zip/data/shift-jis.json", import.meta.url), "utf8")) as { hex: string; name: string | null }[];

test.each(vectors)("Shift_JIS $hex decodes as the extractor decodes it", ({ hex, name }) => {
  expect(decodeShiftJis(Uint8Array.from(Buffer.from(hex, "hex")))).toBe(name);
});

// container/archive-extractor/path.go
test.each([".zip", ".tar", ".tar.gz", ".tgz", ".tar.bz2", ".tar.xz", ".txz", ".tar.zst", ".tzst", ".7z", ".TAR.XZ", ".rar"])(
  "a root folder named like the archive without %s is stripped, as the extractor strips it",
  (extension) => {
    const root = new RootDetector();
    for (const path of ["site/a.txt", "site/b/c.txt"]) root.observe(path);
    expect(root.result(`site${extension}`)).toBe(extension === ".rar" ? "" : "site/");
  },
);
