import type { Result } from "./model";

export type ListQuery = {
  prefix: string;
  delimiter: "/" | null;
  /** Inclusive. */
  startOffset: string | null;
  /** Exclusive. */
  endOffset: string | null;
  pageToken: string | null;
  maxResults: number;
};

export const MAX_LIST_RESULTS = 1000;

export type ListedPage<T> = { objects: T[]; prefixes: string[]; nextPageToken: string | null };

/** Where to read on: every key from `from` but `skip`. */
export type Cursor = { from: string; skip: string | null };

export const at = (key: string): Cursor => ({ from: key, skip: null });
export const after = (key: string): Cursor => ({ from: key, skip: key });

/** `rest` is null once no key is left. A `paused` scan did as much work as one page may, so the page ends there. */
export type Scanned<T> = { rows: T[]; rest: Cursor | null; paused?: boolean };

/** Rows with key in [from, until), ascending by key, at most `limit`. A scan may stop early, `limit` being 2 or more. */
export type KeyScan<T> = (from: string, until: string | null, limit: number) => Promise<Result<Scanned<T>>>;

const INVALID_TOKEN = { ok: false, error: { code: "invalid", message: "Invalid pageToken." } } as const;

/** SQLite orders TEXT by UTF-8 bytes, which is code point order, not UTF-16 code unit order. */
export function compareKeys(a: string, b: string): number {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

export function prefixEnd(prefix: string): string | null {
  if (prefix === "") return null;
  const last = prefix.charCodeAt(prefix.length - 1);
  if (last >= 0xd800 || last === 0x7f) return null;
  return prefix.slice(0, -1) + String.fromCharCode(last + 1);
}

/** After the object `o`, after the common prefix `p`, or from the key `f`. */
type Token = { kind: "o" | "p" | "f"; name: string };

function encodeToken({ kind, name }: Token): string {
  const bytes = new TextEncoder().encode(`${kind}:${name}`);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeToken(token: string): Cursor | null {
  let text: string;
  try {
    const bin = atob(token.replace(/-/g, "+").replace(/_/g, "/"));
    text = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
  } catch {
    return null;
  }
  const name = text.slice(2);
  if (text.startsWith("o:")) return after(name);
  if (text.startsWith("p:") && name.endsWith("/")) return at(prefixEnd(name)!);
  if (text.startsWith("f:")) return at(name);
  return null;
}

function maxKey(...keys: string[]): string {
  return keys.reduce((a, b) => (compareKeys(a, b) >= 0 ? a : b));
}

function minKey(...keys: (string | null)[]): string | null {
  const present = keys.filter((k): k is string => k !== null);
  return present.length === 0 ? null : present.reduce((a, b) => (compareKeys(a, b) <= 0 ? a : b));
}

export async function listPage<T extends { key: string }>(
  query: ListQuery,
  scan: KeyScan<T>,
  batch = MAX_LIST_RESULTS,
): Promise<Result<ListedPage<T>>> {
  const { prefix, delimiter, startOffset, endOffset, maxResults } = query;
  if (!Number.isInteger(maxResults) || maxResults < 1) throw new RangeError(`maxResults ${maxResults} is not a positive integer`);
  const resume = query.pageToken === null ? at("") : decodeToken(query.pageToken);
  if (!resume) return INVALID_TOKEN;
  const until = minKey(prefixEnd(prefix), endOffset);
  let from = maxKey(prefix, startOffset ?? "", resume.from);
  let skip = resume.skip;

  const objects: T[] = [];
  const prefixes: string[] = [];
  let lastPrefix: string | null = null;
  let last: Token | null = null;
  let next: Token | null = null;

  scanning: while (until === null || compareKeys(from, until) < 0) {
    const scanned = await scan(from, until, Math.max(batch, 1) + 1);
    if (!scanned.ok) return scanned;
    const { rows, rest, paused } = scanned.value;
    for (const row of rows) {
      const key = row.key;
      if (key === skip) continue;
      if (!key.startsWith(prefix)) break scanning;
      const cut = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
      const name = cut >= 0 ? key.slice(0, cut + 1) : key;
      if (cut >= 0 && name === lastPrefix) continue;
      if (objects.length + prefixes.length >= maxResults) {
        next = last;
        break scanning;
      }
      if (cut >= 0) {
        prefixes.push(name);
        lastPrefix = name;
      } else {
        objects.push(row);
      }
      last = { kind: cut >= 0 ? "p" : "o", name };
    }
    if (!rest) break;
    if (lastPrefix !== null && rest.from.startsWith(lastPrefix)) {
      ({ from, skip } = at(prefixEnd(lastPrefix)!));
    } else if (paused) {
      next = { kind: rest.from === skip || rest.from === rest.skip ? "o" : "f", name: rest.from };
      break;
    } else {
      ({ from, skip } = rest);
    }
  }

  return { ok: true, value: { objects, prefixes, nextPageToken: next && encodeToken(next) } };
}
