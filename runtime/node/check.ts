/**
 * Checks the settings without starting the server, and prints every problem:
 *   node check.mjs              the settings alone
 *   node check.mjs --connect    also whether the database, the store and launcher answer
 */
import { runCheck } from "./settings";

await runCheck(process.argv.slice(2), process.env);
