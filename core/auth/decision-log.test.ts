import { expect, test, vi } from "vitest";
import { TenancyUnavailableError } from "../tenancy/port";
import { timed } from "./decision-log";

test("a report that fails changes neither a decision nor an outage", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const broken = () => { throw new Error("log sink is down"); };
  const read = { kind: "project", action: "read" } as const;
  await expect(timed(broken, read, async () => ({ ok: true }) as const)).resolves.toEqual({ ok: true });
  await expect(timed(broken, read, async () => { throw new TenancyUnavailableError("down"); }))
    .rejects.toBeInstanceOf(TenancyUnavailableError);
  expect(error).toHaveBeenCalledTimes(2);
  error.mockRestore();
});
