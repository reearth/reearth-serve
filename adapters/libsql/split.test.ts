import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { DOMAIN_MIGRATIONS, NODE_MIGRATIONS, readMigrations } from "../sql/ledger";
import { splitStatements } from "./split";

describe("splitStatements", () => {
  test("semicolons in strings, names and comments do not end a statement", () => {
    expect(splitStatements(`
      -- first; it's a comment
      SELECT 'a;''b', "c;d", [e;f], \`g;h\` /* i;j */;
      SELECT 4 - 2 / 1;
      -- nothing after this;
    `)).toEqual([
      `-- first; it's a comment\n      SELECT 'a;''b', "c;d", [e;f], \`g;h\` /* i;j */`,
      "SELECT 4 - 2 / 1",
    ]);
  });

  test("a trigger is one statement, even with a CASE in its body", () => {
    const trigger = "CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE a SET n = CASE WHEN n THEN 1 END; DELETE FROM b; END";
    expect(splitStatements(`${trigger}; SELECT 1`)).toEqual([trigger, "SELECT 1"]);
  });

  test("the migrations give the same schema split as whole", () => {
    const schema = (apply: (db: DatabaseSync, sql: string) => void) => {
      const db = new DatabaseSync(":memory:");
      for (const { sql } of readMigrations([DOMAIN_MIGRATIONS, NODE_MIGRATIONS])) apply(db, sql);
      return db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
    };
    expect(schema((db, sql) => splitStatements(sql).forEach((statement) => db.prepare(statement).run())))
      .toEqual(schema((db, sql) => db.exec(sql)));
  });
});
