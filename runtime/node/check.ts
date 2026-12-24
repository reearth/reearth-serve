/**
 * Checks the settings without starting the server, and prints every problem:
 *   node check.mjs              the settings alone
 *   node check.mjs --connect    also whether the database, the store and Docker answer
 */
import { loadConfig } from "./config";
import { checkConnections, checkSettings } from "./settings";

const args = process.argv.slice(2);
if (args.some((arg) => arg !== "--connect")) {
  console.error("usage: check [--connect]");
  process.exit(2);
}
const { errors, warnings } = checkSettings(process.env);
if (errors.length === 0 && args.includes("--connect")) errors.push(...(await checkConnections(loadConfig(process.env))));
for (const warning of warnings) console.warn(`warning: ${warning}`);
for (const error of errors) console.error(`error: ${error}`);
if (errors.length === 0) console.log("The settings are valid.");
process.exitCode = errors.length === 0 ? 0 : 1;
