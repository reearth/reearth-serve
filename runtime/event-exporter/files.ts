import { z } from "zod";
import { PROJECT_ID } from "../../shared/events";
import type { ErasureEntry, ErasureList, ExportStaging, StagingRun } from "../../core/event/archive";

/** What this Worker uses of an `R2Bucket`. */
export type FileBucket = Pick<R2Bucket, "put" | "get" | "delete" | "list">;

const STAGING_PREFIX = "staging/";
const ERASURE_PREFIX = "erasures/";

async function keysUnder(bucket: FileBucket, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor });
    keys.push(...page.objects.map((object) => object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

async function readText(bucket: FileBucket, key: string): Promise<string | null> {
  return await (await bucket.get(key))?.text() ?? null;
}

export class BucketExportStaging implements ExportStaging {
  constructor(private readonly bucket: FileBucket) {}

  async write(run: StagingRun, name: string, body: string): Promise<void> { await this.bucket.put(folder(run) + name, body); }
  read(run: StagingRun, name: string): Promise<string | null> { return readText(this.bucket, folder(run) + name); }
  async remove(run: StagingRun): Promise<void> {
    const keys = await keysUnder(this.bucket, folder(run));
    if (keys.length > 0) await this.bucket.delete(keys);
  }
}

const folder = ({ day, token }: StagingRun) => `${STAGING_PREFIX}${day}/${token}/`;

const entrySchema: z.ZodType<ErasureEntry> = z.object({
  id: z.string().min(1),
  requestedAt: z.number(),
  lastChangeAt: z.number().nullable(),
  subject: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("project"), projectId: z.string().regex(PROJECT_ID) }),
    z.object({
      kind: z.literal("person"),
      actorIds: z.array(z.string()),
      siteHosts: z.array(z.object({ hostname: z.string(), createdAt: z.number() })),
      credentialIds: z.array(z.string()),
    }),
  ]),
});

export class BucketErasureList implements ErasureList {
  constructor(private readonly bucket: FileBucket) {}

  async put(entry: ErasureEntry): Promise<void> { await this.bucket.put(fileOf(entry.id), JSON.stringify(entry)); }
  async remove(id: string): Promise<void> { await this.bucket.delete(fileOf(id)); }

  async list(): Promise<{ entries: ErasureEntry[]; unreadable: number }> {
    const entries: ErasureEntry[] = [];
    let unreadable = 0;
    for (const key of await keysUnder(this.bucket, ERASURE_PREFIX)) {
      const text = await readText(this.bucket, key);
      if (text === null) continue;
      const entry = parseEntry(text);
      if (entry && fileOf(entry.id) === key) entries.push(entry);
      else unreadable++;
    }
    return { entries, unreadable };
  }
}

const fileOf = (id: string) => `${ERASURE_PREFIX}${id}.json`;

function parseEntry(text: string): ErasureEntry | null {
  try {
    return entrySchema.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}
