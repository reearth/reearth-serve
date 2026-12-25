import { crc32 } from "../zip/directory";
import { BLOCK, isZero, readTarHeader, type TarHeader } from "./header";
import { readPax, type PaxRecords } from "./pax";

/** Go refuses a longer PAX header or GNU long name. */
const MAX_META = 1024 * 1024;

export interface TarEntry {
  name: string;
  directory: boolean;
  /** Where its data starts in the tar. */
  offset: number;
  size: number;
  crc32: number;
}

export interface TarLimits {
  maxBytes: number;
  maxEntries: number;
}

/** `ambiguous` is an archive that is damaged, or that Go's archive/tar could read otherwise. */
export type TarRefusal = "ambiguous" | "too-large";

export type TarOutcome =
  /** `closed` says that the tar has its end marker, and does not just stop. */
  | { ok: true; entries: number; bytes: number; closed: boolean }
  | { ok: false; reason: TarRefusal };

type Stage =
  | { at: "header"; filled: number }
  | { at: "meta"; type: string; name: Uint8Array; body: Uint8Array; filled: number }
  | { at: "data"; entry: Omit<TarEntry, "crc32">; left: number; crc: number }
  | { at: "padding"; left: number }
  | { at: "closed" }
  | { at: "refused"; reason: TarRefusal };

interface Pending {
  pax?: PaxRecords;
  longName?: Uint8Array;
  longLink?: true;
}

const DATA_TYPES = new Set(["0", "\0"]);
const DIRECTORY = "5";
/** Links, devices and FIFOs. Go gives them no data whatever their size says. */
const EMPTY_TYPES = new Set(["1", "2", "3", "4", DIRECTORY, "6"]);
const PAX = "x";
const GLOBAL_PAX = "g";
const LONG_NAME = "L";
const LONG_LINK = "K";
const META_TYPES = new Set([PAX, GLOBAL_PAX, LONG_NAME, LONG_LINK]);

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * One pass over a tar, in chunks of any size, that reports the entries Go's
 * archive/tar reports. It refuses the whole archive rather than guess: what
 * extraction makes of it decides then.
 */
export function createTarParser(limits: TarLimits, onEntry: (entry: TarEntry) => void) {
  const block = new Uint8Array(BLOCK);
  let stage: Stage = { at: "header", filled: 0 };
  let pending: Pending = {};
  let zeroBlock = false;
  let consumed = 0;
  let entries = 0;

  const refuse = (reason: TarRefusal): Stage => ({ at: "refused", reason });

  const header = (): Stage => {
    if (isZero(block)) {
      if (zeroBlock) return Object.keys(pending).length === 0 ? { at: "closed" } : refuse("ambiguous");
      zeroBlock = true;
      return { at: "header", filled: 0 };
    }
    const read = zeroBlock ? null : readTarHeader(block);
    if (!read) return refuse("ambiguous");
    if (!META_TYPES.has(read.type)) return start(read);
    if (read.size > MAX_META) return refuse("ambiguous");
    const meta = { at: "meta", type: read.type, name: read.name, body: new Uint8Array(read.size), filled: 0 } as const;
    return read.size === 0 ? endOfMeta(meta) : meta;
  };

  const start = ({ type, name, size }: TarHeader): Stage => {
    const { pax, longName } = pending;
    pending = {};
    if (pax?.path && longName) return refuse("ambiguous");
    size = pax?.size ?? size;
    if (size > limits.maxBytes - consumed) return refuse("too-large");
    const path = decode(longName ?? pax?.path ?? name);
    if (path === null) return refuse("ambiguous");
    const directory = type === DIRECTORY || (type === "\0" && path.endsWith("/"));
    const empty = directory || EMPTY_TYPES.has(type);
    if ((!empty && !DATA_TYPES.has(type)) || (empty && size > 0)) return refuse("ambiguous");
    const entry = { name: path, directory, offset: consumed, size };
    return size === 0 ? endOfData(entry, 0) : { at: "data", entry, left: size, crc: 0 };
  };

  const endOfData = (entry: Omit<TarEntry, "crc32">, crc: number): Stage => {
    if (++entries > limits.maxEntries) return refuse("too-large");
    onEntry({ ...entry, crc32: crc });
    return padding(entry.size);
  };

  const endOfMeta = ({ type, name, body }: Extract<Stage, { at: "meta" }>): Stage => {
    if (type === LONG_NAME) {
      const longName = untilNul(body);
      if (pending.longName || !longName) return refuse("ambiguous");
      pending.longName = longName;
    } else if (type === LONG_LINK) {
      if (pending.longLink) return refuse("ambiguous");
      pending.longLink = true;
    } else {
      const records = readPax(body);
      if (!records) return refuse("ambiguous");
      if (type === PAX) {
        if (pending.pax) return refuse("ambiguous");
        pending.pax = records;
      } else {
        // Go reports a global header as an entry of its own and applies it to no other.
        const path = decode(name);
        if (path === null || records.path || records.size !== undefined || Object.keys(pending).length > 0) return refuse("ambiguous");
        const next = endOfData({ name: path, directory: false, offset: consumed, size: 0 }, 0);
        return next.at === "refused" ? next : padding(body.byteLength);
      }
    }
    return padding(body.byteLength);
  };

  const step = (chunk: Uint8Array): number => {
    switch (stage.at) {
      case "header": {
        const part = chunk.subarray(0, BLOCK - stage.filled);
        block.set(part, stage.filled);
        consumed += part.byteLength;
        stage.filled += part.byteLength;
        if (stage.filled === BLOCK) stage = header();
        return part.byteLength;
      }
      case "meta": {
        const part = chunk.subarray(0, stage.body.byteLength - stage.filled);
        stage.body.set(part, stage.filled);
        consumed += part.byteLength;
        stage.filled += part.byteLength;
        if (stage.filled === stage.body.byteLength) stage = endOfMeta(stage);
        return part.byteLength;
      }
      case "data": {
        const part = chunk.subarray(0, stage.left);
        stage.crc = crc32(part, stage.crc);
        consumed += part.byteLength;
        stage.left -= part.byteLength;
        if (stage.left === 0) stage = endOfData(stage.entry, stage.crc);
        return part.byteLength;
      }
      case "padding": {
        const length = Math.min(stage.left, chunk.byteLength);
        consumed += length;
        stage.left -= length;
        if (stage.left === 0) stage = { at: "header", filled: 0 };
        return length;
      }
      default:
        consumed += chunk.byteLength;
        return chunk.byteLength;
    }
  };

  return {
    /** False once the archive is refused, when more of it changes nothing. */
    push(chunk: Uint8Array): boolean {
      if (chunk.byteLength > limits.maxBytes - consumed) stage = refuse("too-large");
      for (let at = 0; at < chunk.byteLength && stage.at !== "refused"; ) at += step(chunk.subarray(at));
      return stage.at !== "refused";
    },
    end(): TarOutcome {
      if (stage.at === "refused") return { ok: false, reason: stage.reason };
      const closed = stage.at === "closed";
      const stopsBetweenEntries = stage.at === "header" && stage.filled === 0 && Object.keys(pending).length === 0;
      return closed || stopsBetweenEntries ? { ok: true, entries, bytes: consumed, closed } : { ok: false, reason: "ambiguous" };
    },
  };
}

function padding(size: number): Stage {
  const left = (BLOCK - (size % BLOCK)) % BLOCK;
  return left === 0 ? { at: "header", filled: 0 } : { at: "padding", left };
}

/** What comes before the first NUL, or null when that is nothing or when anything but NULs follows. */
function untilNul(body: Uint8Array): Uint8Array | null {
  const nul = body.indexOf(0);
  const end = nul < 0 ? body.byteLength : nul;
  return end > 0 && isZero(body.subarray(end)) ? body.slice(0, end) : null;
}

function decode(name: Uint8Array): string | null {
  try {
    return strictUtf8.decode(name);
  } catch {
    return null;
  }
}
