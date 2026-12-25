import { describe, expect, test, vi } from "vitest";
import { BUCKET, k, mountFixture, seeded, zipOf, type MountFixture } from "../../adapters/memory/mount-fixture";
import type { BucketName } from "./model";
import { compareKeys, type ListQuery } from "./list";
import { LIST_ARCHIVE_CAP, LIST_BURIED_CAP } from "./mount-list";

const query = (q: Partial<ListQuery> = {}): ListQuery => ({
  prefix: "", delimiter: null, startOffset: null, endOffset: null, pageToken: null, maxResults: 1000, ...q,
});

type Page = { objects: string[]; prefixes: string[]; next: string | null };

async function page(f: MountFixture, q: Partial<ListQuery>): Promise<Page> {
  const got = await f.viewer.list(BUCKET, query(q));
  if (!got.ok) throw new Error(got.error.code);
  return { objects: got.value.objects.map((o) => o.key), prefixes: got.value.prefixes, next: got.value.nextPageToken };
}

async function everything(f: MountFixture, q: Partial<ListQuery>, most = 2000): Promise<{ names: string[]; pages: Page[] }> {
  const pages: Page[] = [];
  let pageToken: string | null = null;
  do {
    const got: Page = await page(f, { ...q, pageToken });
    pages.push(got);
    if (pages.length > most) throw new Error("pages never ended");
    pageToken = got.next;
  } while (pageToken);
  return { names: pages.flatMap((p) => [...p.objects, ...p.prefixes].sort(compareKeys)), pages };
}

/** GCS's listing of a plain set of keys. */
function reference(keys: Iterable<string>, { prefix = "", delimiter = null, startOffset = null, endOffset = null }: Partial<ListQuery>): string[] {
  const out: string[] = [];
  for (const key of [...keys].sort(compareKeys)) {
    if (!key.startsWith(prefix)) continue;
    if (startOffset !== null && compareKeys(key, startOffset) < 0) continue;
    if (endOffset !== null && compareKeys(key, endOffset) >= 0) continue;
    const cut = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
    const name = cut >= 0 ? key.slice(0, cut + 1) : key;
    if (out[out.length - 1] !== name) out.push(name);
  }
  return out;
}

const SEGMENTS = ["a", "b", "é", "\u{1f600}", "\ufffd", "a!", "z"];

/** Folders of archives, of single files and of files bound one by one, beside keys in no folder, and the keys they amount to. */
async function randomBucket(rnd: (n: number) => number) {
  const f = await mountFixture();
  const keys = new Set<string>();
  const one = () => SEGMENTS[rnd(SEGMENTS.length)];
  const path = () => Array.from({ length: 1 + rnd(3) }, one).join("/");
  for (let i = 0; i < 1 + rnd(5); i++) {
    const folder = `assets/${one()}/${one()}/`;
    const add = async (name: string, content: string | Uint8Array) => {
      if (keys.has(folder + name)) return;
      keys.add(folder + name);
      await f.put(folder + name, content);
    };
    if ([...keys].some((key) => key.startsWith(folder))) continue;
    const kind = rnd(4);
    if (kind < 3) {
      const base = one();
      const entries = Array.from({ length: rnd(8) }, path);
      const top = rnd(2) === 0;
      const strips = entries.length > 0 && entries.every((name) => top || name === base || name.startsWith(`${base}/`));
      const names = entries.map((name) => (top ? `${base}/${name}` : name));
      const inside = names.map((name) => `${base}/${strips ? name.slice(base.length + 1) : name}`.replace(/\/$/, ""));
      for (const name of inside) if (name.includes("/") && rnd(5) === 0) await add(name, "own, bound before the archive");
      await add(`${base}.zip`, zipOf(...names));
      for (const name of inside) keys.add(folder + name);
    } else {
      await add(`${one()}.txt`, "x");
    }
    for (let extra = rnd(8); extra > 0; extra--) await add(`${path()}.own`, "own");
  }
  for (let i = rnd(3); i > 0; i--) {
    const key = ["top", "assets/loose", "assets/a/loose", "zz/z"][rnd(4)];
    if (!keys.has(key)) await f.put(key, "loose");
    keys.add(key);
  }
  return { f, keys };
}

function randomQuery(rnd: (n: number) => number, keys: string[]): Partial<ListQuery> {
  const near = () => {
    const key = keys.length === 0 ? "assets/a/" : keys[rnd(keys.length)];
    const cut = Array.from(key).slice(0, rnd(Array.from(key).length + 1)).join("");
    return [cut, key, `${key}!`, key.slice(0, key.lastIndexOf("/") + 1)][rnd(4)];
  };
  return {
    prefix: rnd(3) === 0 ? "" : near(),
    delimiter: rnd(2) ? "/" : null,
    startOffset: rnd(3) === 0 ? near() : null,
    endOffset: rnd(3) === 0 ? near() : null,
  };
}

describe("a listing of mounted folders", () => {
  test.each([1, 2, 3, 4])("equals a listing of the keys they hold, at every page size (seed %i)", async (seed) => {
    const rnd = seeded(seed * 7919);
    for (let bucket = 0; bucket < 40; bucket++) {
      const { f, keys } = await randomBucket(rnd);
      const all = [...keys].sort(compareKeys);
      expect((await everything(f, {})).names).toEqual(all);
      for (let i = 0; i < 12; i++) {
        const q = randomQuery(rnd, all);
        const maxResults = [1, 2, 3, 5, 1000][rnd(5)];
        const got = await everything(f, { ...q, maxResults });
        const what = JSON.stringify({ all, q, maxResults });
        expect(got.names, what).toEqual(reference(keys, q));
        for (const p of got.pages) expect(p.objects.length + p.prefixes.length).toBeLessThanOrEqual(maxResults);
      }
    }
  }, 60_000);

  test.each([5, 6])("leaves out the entries that were deleted, at every page size (seed %i)", async (seed) => {
    const rnd = seeded(seed * 7919);
    for (let bucket = 0; bucket < 30; bucket++) {
      const { f, keys } = await randomBucket(rnd);
      await f.compat.updateBucket("p1", BUCKET as BucketName, { upstream: "old" });
      const entries = (await f.viewer.list(BUCKET, query()) as Extract<Awaited<ReturnType<typeof f.viewer.list>>, { ok: true }>).value.objects
        .filter((o) => o.etag.includes("-")).map((o) => o.key);
      for (const key of entries) {
        if (rnd(3) === 0) continue;
        await f.editor.delete(BUCKET, k(key));
        keys.delete(key);
      }
      for (let i = 0; i < 12; i++) {
        const q = randomQuery(rnd, [...keys].sort(compareKeys));
        const got = await everything(f, { ...q, maxResults: [1, 2, 3, 5, 1000][rnd(5)] });
        expect(got.names, JSON.stringify({ keys: [...keys], q })).toEqual(reference(keys, q));
      }
    }
  }, 60_000);

  test("resumes after each of its keys, wherever the page ends", async () => {
    const f = await mountFixture();
    await f.put("assets/a/a/m.zip", zipOf("m/1", "m/2/x", "m/2/y", "m/3"));
    await f.put("assets/a/b/n.zip", zipOf("1"));
    await f.put("assets/a/a/m/2/own", "own");
    const all = [
      "assets/a/a/m.zip", "assets/a/a/m/1", "assets/a/a/m/2/own", "assets/a/a/m/2/x", "assets/a/a/m/2/y", "assets/a/a/m/3",
      "assets/a/b/n.zip", "assets/a/b/n/1",
    ];
    for (let size = 1; size <= all.length; size++) {
      const { names, pages } = await everything(f, { maxResults: size });
      expect(names).toEqual(all);
      expect(pages).toHaveLength(Math.ceil(all.length / size));
    }
    expect((await page(f, { prefix: "assets/a/a/m/", delimiter: "/" }))).toEqual({
      objects: ["assets/a/a/m/1", "assets/a/a/m/3"], prefixes: ["assets/a/a/m/2/"], next: null,
    });
  });

  test("finds a key between more bound keys than one scan reads and the original after them", async () => {
    const f = await mountFixture();
    await f.put("assets/a/a/z.zip", zipOf("z/1"));
    for (let i = 0; i < 1000; i++) await f.put(`assets/a/a/d/${1000 + i}`, "");
    await f.put("assets/a/a/e", "between");
    expect(await page(f, { prefix: "assets/a/a/", delimiter: "/" })).toEqual({
      objects: ["assets/a/a/e", "assets/a/a/z.zip"], prefixes: ["assets/a/a/d/", "assets/a/a/z/"], next: null,
    });
  }, 60_000);

  test("describes each key as reading it does", async () => {
    const f = await mountFixture();
    await f.put("assets/a/a/m.zip", zipOf("m/1.txt", "m/2.json"));
    await f.put("assets/a/a/own.txt", "own");
    await f.put("assets/a/b/m/1.txt", "before the archive");
    await f.put("assets/a/b/m.zip", zipOf("m/1.txt"));
    const got = await f.viewer.list(BUCKET, query());
    if (!got.ok) throw new Error(got.error.code);
    expect(got.value.objects).toHaveLength(6);
    for (const info of got.value.objects) expect(await f.viewer.head(BUCKET, k(info.key))).toEqual({ ok: true, value: info });
  });
});

describe("what one page costs", () => {
  const reads = (f: MountFixture) => {
    const spies = {
      storage: [vi.spyOn(f.storage, "get"), vi.spyOn(f.storage, "head"), vi.spyOn(f.storage, "put")],
      database: [
        vi.spyOn(f.compat, "findBucket"), vi.spyOn(f.compat, "findBindings"), vi.spyOn(f.compat, "scanBindings"), vi.spyOn(f.compat, "records"),
        vi.spyOn(f.metadata, "find"), vi.spyOn(f.versions, "find"), vi.spyOn(f.versions, "findServed"),
      ],
    };
    const sum = (of: { mock: { calls: unknown[] } }[]) => of.reduce((n, spy) => n + spy.mock.calls.length, 0);
    return {
      storage: () => sum(spies.storage), database: () => sum(spies.database),
      clear: () => [...spies.storage, ...spies.database].forEach((spy) => spy.mockClear()),
    };
  };

  test("opens at most 20 archives, then ends early with a token that goes on", async () => {
    const f = await mountFixture();
    const count = LIST_ARCHIVE_CAP * 2 + 5;
    for (let i = 0; i < count; i++) await f.put(`assets/f/${String(i).padStart(3, "0")}/a.zip`, zipOf("x"));
    const cost = reads(f);
    const seen: string[] = [];
    let pageToken: string | null = null;
    let pages = 0;
    do {
      cost.clear();
      const got: Page = await page(f, { pageToken });
      expect(cost.storage()).toBeLessThanOrEqual(LIST_ARCHIVE_CAP * 5);
      expect(cost.database()).toBeLessThanOrEqual(LIST_ARCHIVE_CAP * 2 + LIST_ARCHIVE_CAP + 6);
      seen.push(...got.objects);
      pageToken = got.next;
      pages++;
    } while (pageToken);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(count * 2);
    expect(new Set(seen).size).toBe(count * 2);
  });

  test("ends early in an archive with more deleted entries than a page may pass over", async () => {
    const f = await mountFixture();
    await f.compat.updateBucket("p1", BUCKET as BucketName, { upstream: "old" });
    const entries = Array.from({ length: 12_000 }, (_, i) => `m/${100_000 + i}`);
    await f.put("assets/a/a/m.zip", zipOf(...entries, "m/last"));
    await f.compat.tombstones.add(BUCKET as BucketName, entries.map((name) => ({ scope: "object", key: `assets/a/a/${name}` })), 0);
    const lookups = vi.spyOn(f.compat.tombstones, "buried");
    const { names, pages } = await everything(f, { maxResults: 1 });
    expect(names).toEqual(["assets/a/a/m.zip", "assets/a/a/m/last"]);
    expect(pages.length).toBeLessThan(6);
    expect(lookups.mock.calls.length).toBeLessThanOrEqual(pages.length * LIST_BURIED_CAP);
  }, 60_000);

  test("a page that ends early on a key it lists does not list it again", async () => {
    const f = await mountFixture();
    await f.compat.updateBucket("p1", BUCKET as BucketName, { upstream: "old" });
    const entries = Array.from({ length: 12_000 }, (_, i) => `m/${100_000 + i}`);
    await f.put("assets/a/a/m.zip", zipOf(...entries));
    const isLive = (_: string, i: number) => i % 60 === 11;
    const deleted = entries.filter((name, i) => !isLive(name, i));
    await f.compat.tombstones.add(BUCKET as BucketName, deleted.map((name) => ({ scope: "object", key: `assets/a/a/${name}` })), 0);
    const { names, pages } = await everything(f, { maxResults: 1000 });
    expect(pages).toHaveLength(2);
    expect(names).toEqual(["assets/a/a/m.zip", ...entries.filter(isLive).map((name) => `assets/a/a/${name}`)]);
  }, 60_000);

  test("a delimiter above the folders opens none of them", async () => {
    const f = await mountFixture();
    for (let i = 0; i < 30; i++) await f.put(`assets/f/${i}/a.zip`, zipOf("x"));
    const cost = reads(f);
    for (const prefix of ["", "assets/", "assets/f/"]) {
      cost.clear();
      expect((await page(f, { prefix, delimiter: "/" })).objects).toEqual([]);
      expect(cost.storage()).toBe(0);
      expect(cost.database()).toBeLessThanOrEqual(5);
    }
  });

  test("a prefix inside one folder opens that archive alone", async () => {
    const f = await mountFixture();
    for (let i = 0; i < 30; i++) await f.put(`assets/f/${i}/a.zip`, zipOf("x", "y"));
    await page(f, { prefix: "assets/f/7/" });
    const cost = reads(f);
    expect((await page(f, { prefix: "assets/f/7/a/", maxResults: 1 })).objects).toEqual(["assets/f/7/a/x"]);
    expect(cost.storage()).toBe(0);
    expect(cost.database()).toBeLessThanOrEqual(8);
  });
});
