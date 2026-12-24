/**
 * Asks a running server for one cron tick, for schedulers that start a program:
 *   node tick.mjs               one tick, and a non-zero status if it failed
 *   node tick.mjs --every 60    one tick a minute, never two at once
 */
import { setTimeout as sleep } from "node:timers/promises";
import type { Env } from "./config";

/** A tick waits for thumbnails and hashes files, which may take minutes. */
const TIMEOUT_MS = 30 * 60 * 1000;

/** Resolves to what the tick did, as the server describes it. */
export async function tick(env: Env, timeoutMs = TIMEOUT_MS): Promise<string> {
  const base = env.CONTAINER_CALLBACK_URL || env.BASE_URL;
  if (!base || !URL.canParse(base)) throw new Error("set CONTAINER_CALLBACK_URL or BASE_URL to the address of the server");
  if (!env.INTERNAL_API_SECRET) throw new Error("INTERNAL_API_SECRET is not set");
  let response: Response;
  try {
    response = await fetch(new URL("/internal/cron", base), {
      method: "POST",
      headers: { Authorization: `Bearer ${env.INTERNAL_API_SECRET}` },
      // The secret is for this server only.
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const { name, cause } = e as Error & { cause?: { code?: string } };
    throw new Error(`the server did not answer (${cause?.code ?? name})`);
  }
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error(`the server answered ${response.status}`);
  }
  return response.text();
}

export function parseInterval(args: readonly string[]): number | null {
  if (args.length === 0) return null;
  const seconds = Number(args[1]);
  if (args[0] !== "--every" || args.length !== 2 || !Number.isInteger(seconds) || seconds < 1 || seconds > 86_400) {
    throw new Error("usage: tick [--every <seconds, 1 to 86400>]");
  }
  return seconds;
}

export async function run(args: readonly string[], env: Env): Promise<void> {
  const seconds = parseInterval(args);
  do {
    const startedAt = Date.now();
    try {
      console.log(`Cron tick done: ${await tick(env)}`);
    } catch (e) {
      console.error(`Cron tick failed: ${e instanceof Error ? e.message : e}`);
      if (seconds === null) process.exitCode = 1;
    }
    if (seconds !== null) await sleep(Math.max(0, startedAt + seconds * 1000 - Date.now()));
  } while (seconds !== null);
}
