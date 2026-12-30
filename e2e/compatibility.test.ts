import { expect, test } from "vitest";
import { cases, retired } from "./compatibility-cases";
import { BASE, uploadFile } from "./helpers";

// The runtime assigns the ID. Keep the rest of the request path byte for byte.
for (const [i, { kind, input, expected }] of cases.entries()) {
  if (kind !== "file") continue;
  test.skipIf(retired.has(i + 1))(`file address on line ${i + 1}`, async () => {
    const upload = await uploadFile(new TextEncoder().encode(expected), input.filename ?? "data.geojson", "application/geo+json");
    expect(upload.status).toBe(201);
    const path = input.path.replace(/^\/files\/[a-f0-9]{16}/, `/files/${upload.body.asset.id}`);
    const res = await fetch(BASE + path, { redirect: "manual" });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(expected);
  });
}
