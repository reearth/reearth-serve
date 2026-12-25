/** URI encoding as Signature Version 4 defines it for S3. */

export type QueryPair = readonly [name: string, value: string];

const utf8 = new TextEncoder();
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Every UTF-8 byte but the unreserved characters, as an upper-case escape. */
export function uriEncode(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Decodes each escape once. Null for a bad escape, a NUL, or bytes that are not UTF-8. */
export function uriDecode(raw: string): string | null {
  if (/%(?![0-9A-Fa-f]{2})/.test(raw)) return null;
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "%") {
      bytes.push(parseInt(raw.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (raw.charCodeAt(i) < 0x80) {
      bytes.push(raw.charCodeAt(i));
    } else {
      const character = String.fromCodePoint(raw.codePointAt(i)!);
      bytes.push(...utf8.encode(character));
      i += character.length - 1;
    }
  }
  if (bytes.includes(0)) return null;
  try {
    return strictUtf8.decode(Uint8Array.from(bytes));
  } catch {
    return null;
  }
}

/** `path` with every byte but the unreserved characters and `/` escaped. */
export function encodePath(path: string): string {
  return path.split("/").map(uriEncode).join("/");
}

/** The pairs of a raw query, in order. A `+` is a space, as in a form. Null when a pair does not decode. */
export function parseQuery(search: string): QueryPair[] | null {
  const pairs: QueryPair[] = [];
  for (const part of search.replace(/^\?/, "").split("&")) {
    if (part === "") continue;
    const eq = part.indexOf("=");
    const [name, value] = [eq === -1 ? part : part.slice(0, eq), eq === -1 ? "" : part.slice(eq + 1)]
      .map((text) => uriDecode(text.replaceAll("+", "%20")));
    if (name === null || value === null) return null;
    pairs.push([name, value]);
  }
  return pairs;
}

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function canonicalQuery(pairs: readonly QueryPair[]): string {
  return pairs
    .map(([name, value]) => [uriEncode(name), uriEncode(value)] as const)
    .sort((a, b) => byCodeUnit(a[0], b[0]) || byCodeUnit(a[1], b[1]))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
}

if (import.meta.vitest) {
  const { test, expect } = import.meta.vitest;

  test("encodes all but the unreserved characters, in upper-case hex", () => {
    expect(uriEncode("Az09-._~ /+*'()!é")).toBe("Az09-._~%20%2F%2B%2A%27%28%29%21%C3%A9");
    expect(encodePath("/b/a b/é")).toBe("/b/a%20b/%C3%A9");
  });

  test("decodes once, and refuses what is no escaped UTF-8", () => {
    expect(uriDecode("a%2520b%2F+é")).toBe("a%20b/+é");
    for (const bad of ["%", "%2", "%zz", "%ff", "%c3", "a%00b"]) expect(uriDecode(bad)).toBeNull();
  });

  test("a query keeps order and repeats, and its canonical form is sorted by the encoded text", () => {
    expect(parseQuery("?b=2&a&b=1&c=x%20y+z")).toEqual([["b", "2"], ["a", ""], ["b", "1"], ["c", "x y z"]]);
    expect(canonicalQuery(parseQuery("?b=2&a&b=1&B=/")!)).toBe("B=%2F&a=&b=1&b=2");
    expect(parseQuery("?a=%zz")).toBeNull();
  });
}
