import type { StripRule } from "./model";

/**
 * The names gcs-unzip v0.1.10 gives an archive's entries (ADR-019 §2), byte
 * for byte. Serve's own names (core/archive/names.ts) follow other rules.
 */

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const shiftJis = new TextDecoder("shift_jis");
const REPLACEMENT = "\ufffd";

export type ObjectNameParts = { archiveName: string; extension: string };

/** Go's `path.Ext`: from the last dot, which may be the first character. */
export function splitObjectName(objectName: string): ObjectNameParts {
  const dot = objectName.lastIndexOf(".");
  return dot < 0 ? { archiveName: objectName, extension: "" } : { archiveName: objectName.slice(0, dot), extension: objectName.slice(dot) };
}

/** What the source application unpacks beside an original. Its case counts there, so `.ZIP` is an ordinary file. */
export const ARCHIVE_EXTENSIONS = [".zip", ".7z"];

export function isArchive(filename: string): boolean {
  return ARCHIVE_EXTENSIONS.includes(splitObjectName(filename).extension);
}

export function zipEntryName(raw: Uint8Array): string {
  return decodeName(raw).replaceAll("\\", "/");
}

function decodeName(raw: Uint8Array): string {
  try {
    return strictUtf8.decode(raw);
  } catch {
    return decodeShiftJis(raw);
  }
}

/** golang.org/x/text's decoder, which never fails and differs from the platform's on control bytes, user-defined and unmapped pairs. */
function decodeShiftJis(raw: Uint8Array): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const lead = raw[i];
    if (lead <= 0x80) out += String.fromCharCode(lead);
    else if (lead >= 0xa1 && lead < 0xe0) out += String.fromCharCode(lead + 0xff61 - 0xa1);
    else if (lead === 0xa0 || lead >= 0xfd || i + 1 === raw.length || raw[i + 1] < 0x40 || raw[i + 1] === 0x7f) out += REPLACEMENT;
    else {
      out += decodePair(raw.subarray(i, i + 2));
      i++;
    }
  }
  return out;
}

function decodePair(pair: Uint8Array): string {
  const userDefined = pair[0] >= 0xf0 && pair[0] <= 0xf9;
  if (userDefined || pair[1] >= 0xfd) return REPLACEMENT;
  const text = shiftJis.decode(pair);
  return text.includes(REPLACEMENT) ? REPLACEMENT : text;
}

export function isMeta(name: string): boolean {
  const segments = name.split("/");
  const last = segments.pop()!;
  return segments.includes("__MACOSX") || last === ".DS_Store" || last === "Thumbs.db" || last === "__MACOSX";
}

/** Whether a file's name lets `skip-top` drop the top folder; it drops only when every file's does. */
export function underTop(name: string, archiveName: string): boolean {
  return name === archiveName || name.startsWith(`${archiveName}/`);
}

export function stripsTop(rule: StripRule, everyFileUnderTop: boolean): boolean {
  return rule === "skip-top" && everyFileUnderTop;
}

/**
 * The entry's path inside the mounted folder. Null when it lies outside the
 * archive's own folder there: nobody can write an entry, so one with `..` in
 * its name would take a neighbour's key for good.
 */
export function mountedName(name: string, archiveName: string, strip: boolean): string | null {
  const relative = strip ? name.slice(archiveName.length + 1) : name;
  const out: string[] = [];
  for (const segment of `${archiveName}/${relative}`.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") out.push(segment);
    else if (out.pop() === undefined) return null;
  }
  const path = out.join("/");
  return archiveName !== "" && (path === archiveName || path.startsWith(`${archiveName}/`)) ? path : null;
}
