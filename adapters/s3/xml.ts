import type { UploadPart } from "../../core/asset/model";

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (_, hex, decimal, name) => {
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    if (decimal) return String.fromCodePoint(parseInt(decimal, 10));
    return NAMED_ENTITIES[name.toLowerCase()];
  });
}

function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** Text of the first `<name>` element. */
export function elementText(xml: string, name: string): string | undefined {
  const match = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml);
  return match ? decodeEntities(match[1]) : undefined;
}

export function rootElement(xml: string): string | undefined {
  return /<([A-Za-z]\w*)/.exec(xml)?.[1];
}

/** The error code of a failed response, unless it is not a plain identifier. */
export function errorCode(xml: string): string | undefined {
  const code = elementText(xml, "Code");
  return code && /^[A-Za-z0-9]{1,64}$/.test(code) ? code : undefined;
}

export function completedUploadResult(xml: string): boolean {
  return /^\s*(?:<\?xml[^>]*\?>\s*)?<CompleteMultipartUploadResult\b[^>]*(?:\/>|>.*<\/CompleteMultipartUploadResult>)\s*$/s.test(xml);
}

/** An incomplete response cannot establish that the client sent bad parts. */
export function completionErrorCode(xml: string): string | undefined {
  return rootElement(xml) === "Error" && xml.trimEnd().endsWith("</Error>") ? errorCode(xml) : undefined;
}

export function listResult(xml: string): { keys: string[]; truncated: boolean; nextToken: string | undefined } {
  // Only a store that honoured `encoding-type=url` encodes keys and says so.
  // Decoding keys from one that ignored it would corrupt a literal `%` or `+`.
  const decode =
    elementText(xml, "EncodingType") === "url"
      ? (key: string) => decodeURIComponent(key.replace(/\+/g, " "))
      : (key: string) => key;
  return {
    keys: xml.split("<Contents>").slice(1).flatMap((entry) => {
      const key = elementText(entry, "Key");
      return key === undefined ? [] : [decode(key)];
    }),
    truncated: elementText(xml, "IsTruncated") === "true",
    nextToken: elementText(xml, "NextContinuationToken"),
  };
}

export function completeUploadBody(parts: readonly UploadPart[]): string {
  const items = [...parts]
    .sort((a, b) => a.partNumber - b.partNumber)
    .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`);
  return `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${items.join("")}</CompleteMultipartUpload>`;
}

/** The parts of a `CompleteMultipartUpload` body, or null for anything but a plain list of numbers and ETags. */
export function completedParts(xml: string): UploadPart[] | null {
  const list = /^\s*(?:<\?xml[^>]*\?>\s*)?<CompleteMultipartUpload(?:\s+xmlns="[^"<>]*")?>(.*)<\/CompleteMultipartUpload>\s*$/s.exec(xml)?.[1];
  if (list === undefined) return null;
  const parts: UploadPart[] = [];
  const part = /\s*<Part>((?:(?!<\/Part>).)*)<\/Part>\s*/sy;
  while (part.lastIndex < list.length) {
    const fields = part.exec(list)?.[1];
    if (fields === undefined) return null;
    const partNumber = elementText(fields, "PartNumber");
    const etag = elementText(fields, "ETag");
    const rest = fields.replace(/<(PartNumber|ETag)>[^<]*<\/\1>/g, "").trim();
    if (!partNumber || !/^[1-9]\d{0,4}$/.test(partNumber) || !etag || rest !== "") return null;
    parts.push({ partNumber: Number(partNumber), etag });
  }
  return parts.length > 0 ? parts : null;
}
