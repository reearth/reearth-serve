import { z } from "zod";
import { ArchiveError, type ArchiveStatus, type ArchiveTask, type EventArchive, type ExportStaging } from "../../core/event/archive";
import type { Reply } from "./container";

export interface WarehouseService {
  send(method: string, path: string, body: string): Promise<Reply>;
  read(path: string): Promise<Reply | null>;
}

const count = z.number().int().nonnegative();
const statusSchema: z.ZodType<ArchiveStatus> = z.discriminatedUnion("state", [
  z.object({ state: z.literal("running") }),
  z.object({ state: z.literal("unknown") }),
  z.object({ state: z.literal("failed"), error: z.string().regex(/^[a-z_]{1,40}$/) }),
  z.object({
    state: z.literal("succeeded"),
    result: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("export"), rows: count }),
      z.object({ kind: z.literal("expire") }),
      z.object({ kind: z.literal("erase"), deleted: z.record(z.string(), count) }),
      z.object({ kind: z.literal("cleanup") }),
    ]),
  }),
]);

/** Hands the container its staged files, so the container needs no access to the bucket that holds them. */
export class ContainerEventArchive implements EventArchive {
  constructor(private readonly service: WarehouseService, private readonly staging: ExportStaging) {}

  async start(id: string, task: ArchiveTask, deadline: number): Promise<void> {
    if (task.kind === "export") {
      for (const { name } of task.manifest.parts) {
        const body = await this.staging.read(task.manifest, name);
        if (body === null) throw new ArchiveError("staging_gone");
        accept(await this.service.send("PUT", `/tasks/${id}/parts/${name}`, body));
      }
    }
    accept(await this.service.send("POST", `/tasks/${id}`, JSON.stringify({ deadline, task })));
  }

  async status(id: string): Promise<ArchiveStatus> {
    const reply = await this.service.read(`/tasks/${id}`);
    if (reply === null) return { state: "unknown" };
    accept(reply);
    return statusSchema.parse(JSON.parse(reply.body));
  }
}

function accept({ status }: Reply): void {
  if (status === 409) throw new ArchiveError("archive_busy");
  if (status < 200 || status > 299) throw new ArchiveError("archive_refused");
}
