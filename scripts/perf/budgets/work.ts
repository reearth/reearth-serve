/** A fixed piece of work of the kind a listing does, to compare processor times of one run with. */
export function work(): number {
  let kept = 0;
  for (let round = 0; round < 10; round++) {
    const lines = Array.from({ length: 2_000 }, (_, i) => JSON.stringify({ path: `tiles/${String((i * 7919) % 2_000).padStart(6, "0")}.bin`, size: i + round, contentType: "application/octet-stream" }));
    const text = new TextDecoder().decode(new TextEncoder().encode(lines.join("\n")));
    const entries = text.split("\n").map((line) => JSON.parse(line) as { path: string; size: number });
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    kept += entries[0].size;
  }
  return kept;
}
