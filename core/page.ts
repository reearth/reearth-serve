import { z } from "zod";

// Versions use their version number. Other lists use the creation time.
export type Cursor = { position: number; id: string };
export type Page = { limit: number; after?: Cursor | null };

export function encodeCursor({ position, id }: Cursor): string {
  return btoa(`${position}:${id}`);
}

function decodeCursor(value: string): Cursor | null {
  let text: string;
  try {
    text = atob(value);
  } catch {
    return null;
  }
  const match = /^(0|[1-9]\d*):(.+)$/s.exec(text);
  if (!match || btoa(text) !== value) return null;
  const position = Number(match[1]);
  return Number.isSafeInteger(position) ? { position, id: match[2] } : null;
}

export function withPage<T extends { limit: number; cursor?: Cursor }>({ cursor, ...rest }: T) {
  return { ...rest, after: cursor ?? null };
}

export function pageQuery(options: { default: number; max: number }) {
  const range = `Use an integer from 1 to ${options.max}.`;
  return z.object({
    limit: z.string(range).regex(/^[1-9]\d*$/, range).transform(Number).refine((n) => n <= options.max, range)
      .optional().transform((value) => value ?? options.default)
      .describe(`Page size from 1 to ${options.max} in decimal digits without leading zeros. Default ${options.default}.`),
    cursor: z.string().max(128).transform((value, ctx) => {
      const after = decodeCursor(value);
      if (after) return after;
      ctx.addIssue({ code: "custom", message: "Use the cursor from the previous page." });
      return z.NEVER;
    }).optional().describe("Omit for the first page. Pass the previous page's cursor unchanged until a page has no cursor."),
  }).transform(withPage);
}
