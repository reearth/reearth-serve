/** Compares the size of the Worker that `npm run build` made with its budget. */
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { WORKER_KIB } from "./limits";

const BUILT = path.resolve(import.meta.dirname, "../../../build/server");
/** Built beside the Worker but no module of it. */
const NOT_UPLOADED = /\.(map|css)$|(^|\/)(wrangler\.json|\.dev\.vars)$/;

const files = (await readdir(BUILT, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile())
  .map((entry) => path.relative(BUILT, path.join(entry.parentPath, entry.name)))
  .filter((name) => !NOT_UPLOADED.test(name));
const modules = await Promise.all(files.map(async (name) => ({ name, kib: (await stat(path.join(BUILT, name))).size / 1024 })));
const total = Math.round(modules.reduce((sum, { kib }) => sum + kib, 0));

console.log(`Worker: ${total} KiB in ${modules.length} modules, budget ${WORKER_KIB} KiB`);
if (total > WORKER_KIB) {
  const largest = modules.sort((a, b) => b.kib - a.kib).slice(0, 8).map(({ name, kib }) => `  ${Math.round(kib)} KiB  ${name}`);
  console.error(`OVER BUDGET: Worker, size ${total} KiB > ${WORKER_KIB} KiB. The largest modules:\n${largest.join("\n")}\nCompare them with a build of main, and leave out what the change does not need. Raise WORKER_KIB in scripts/perf/budgets/limits.ts only for a written reason.`);
  process.exitCode = 1;
}
