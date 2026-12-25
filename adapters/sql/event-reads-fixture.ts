import type { SqlClient, SqlStatement } from "../../core/sql/port";
import { EventRecorder } from "./events";
import { assetCreated } from "./event-drafts";

/** How the insert of deliveries finds the events it is about, each time it reads them. */
export async function eventReads(db: SqlClient): Promise<string[]> {
  const sent: SqlStatement[] = [];
  const spy: SqlClient = {
    execute: (sql, args) => db.execute(sql, args),
    batch: async (statements) => {
      sent.push(...statements);
      return statements.map(() => ({ rows: [], rowsAffected: 0 }));
    },
  };
  await new EventRecorder(spy, { webhooks: true }).batch([assetCreated("a1", "text/plain")]);
  const deliveries = sent.filter(({ sql }) => /^INSERT INTO webhook_deliveries/.test(sql));
  const plans = await Promise.all(deliveries.map(({ sql, args }) => db.execute(`EXPLAIN QUERY PLAN ${sql}`, args)));
  return plans.flatMap(({ rows }) => rows).map(({ detail }) => /^(SCAN|SEARCH) (?:e|events)\b/.exec(String(detail))?.[1]).filter((how) => how !== undefined);
}
