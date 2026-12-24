import { sqlClientContract } from "../contract/sql-client";
import { createSqliteClient } from "./sqlite-node";

sqlClientContract(() => createSqliteClient(":memory:", []));
