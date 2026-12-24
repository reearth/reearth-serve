import { MIN_LIVE_DAYS_ON_D1, parseEventRetention, type EventRetention, type EventRetentionEnv } from "../../core/event/settings";
import type { EventWarehouseContainer } from "./container";

export type ExporterEnv = EventRetentionEnv & {
  DB: D1Database;
  STAGING: R2Bucket;
  WAREHOUSE: DurableObjectNamespace<EventWarehouseContainer>;
  CATALOG_URI?: string;
  CATALOG_WAREHOUSE?: string;
  /** Secret. Reads and writes the warehouse bucket and its catalog. */
  CATALOG_TOKEN?: string;
  /** Secret. Guards every route of this Worker. */
  OPERATOR_SECRET?: string;
};

export type ExporterConfig = { retention: EventRetention; catalog: CatalogEnv };
/** What the container reads from its environment. */
export type CatalogEnv = { CATALOG_URI: string; CATALOG_WAREHOUSE: string; CATALOG_TOKEN: string };

export function exporterConfig(env: Omit<ExporterEnv, "DB" | "STAGING" | "WAREHOUSE">): ExporterConfig {
  const { CATALOG_URI, CATALOG_WAREHOUSE, CATALOG_TOKEN } = env;
  if (!CATALOG_URI || !CATALOG_WAREHOUSE || !CATALOG_TOKEN) {
    throw new Error("CATALOG_URI, CATALOG_WAREHOUSE and CATALOG_TOKEN are required");
  }
  if (!URL.canParse(CATALOG_URI) || new URL(CATALOG_URI).protocol !== "https:") throw new Error("CATALOG_URI must be an https URL");
  return { retention: parseEventRetention(env, MIN_LIVE_DAYS_ON_D1), catalog: { CATALOG_URI, CATALOG_WAREHOUSE, CATALOG_TOKEN } };
}

const MIN_SECRET_LENGTH = 32;

/** Null when the secret is missing or too short to be one: then no request is let in. */
export function operatorSecret(env: Pick<ExporterEnv, "OPERATOR_SECRET">): string | null {
  return env.OPERATOR_SECRET && env.OPERATOR_SECRET.length >= MIN_SECRET_LENGTH ? env.OPERATOR_SECRET : null;
}
