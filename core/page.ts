import { z } from "zod";

const utf8 = new TextEncoder();
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// Versions use their version number. Other lists use the creation time.
export type Cursor = { position: number; id: string };
export type Page = { limit: number; cursor?: Cursor };

export function encodeCursor({ position, id }: Cursor): string {
  let binary = "";
  for (const byte of utf8.encode(`${position}:${id}`)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeCursor(value: string): Cursor | undefined {
  let text: string;
  try {
    const binary = atob(value);
    if (btoa(binary) !== value) return undefined;
    text = strictUtf8.decode(Uint8Array.from(binary, c => c.charCodeAt(0)));
  } catch {
    return undefined;
  }
  const match = /^(0|[1-9]\d*):(.*)$/s.exec(text);
  if (!match) return undefined;
  const position = Number(match[1]);
  return Number.isSafeInteger(position) ? { position, id: match[2] } : undefined;
}

export function pageQuery(options: { default: number; max: number }) {
  const range = `Use an integer from 1 to ${options.max}.`;
  return z.object({
    limit: z.string(range).regex(/^[1-9]\d*$/, range).transform(Number).refine((n) => n <= options.max, range)
      .optional().transform((value) => value ?? options.default)
      .describe(`Page size from 1 to ${options.max} in decimal digits without leading zeros. Default ${options.default}.`),
    cursor: z.string().max(2048).transform((value, ctx) => {
      const cursor = decodeCursor(value);
      if (cursor) return cursor;
      ctx.addIssue({ code: "custom", message: "Use the cursor from the previous page." });
      return z.NEVER;
    }).optional().describe("Omit for the first page. Pass the previous page's cursor unchanged until a page has no cursor."),
  });
}
