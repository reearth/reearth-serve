/** Builds the Worker and runs it in workerd, with local D1, KV and R2. */
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const ENTRY = path.join(ROOT, "runtime/cloudflare/index.ts");
const CACHE = "const archives = createArchiveCache();";
const out = await mkdtemp(path.join(tmpdir(), "serve-budgets-"));

await build({
  entryPoints: [path.join(import.meta.dirname, "worker.ts")],
  outfile: path.join(out, "worker.js"),
  bundle: true, format: "esm", target: "es2022", platform: "browser", conditions: ["workerd", "worker", "browser"],
  mainFields: ["module", "main"], external: ["cloudflare:*", "node:*"], keepNames: true, sourcemap: "external", logLevel: "error",
  define: { "import.meta.env.MODE": '"production"', "import.meta.vitest": "undefined", "process.env.NODE_ENV": '"production"' },
  plugins: [{
    name: "worker",
    setup(b) {
      b.onResolve({ filter: /^virtual:/ }, (a) => ({ path: a.path, namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export default {}" }));
      b.onResolve({ filter: /\.wasm$/ }, (a) => ({ path: `./${path.basename(a.path)}`, external: true }));
      b.onLoad({ filter: /runtime\/cloudflare\/index\.ts$/ }, async () => {
        const source = await readFile(ENTRY, "utf8");
        if (source.split(CACHE).length !== 2) throw new Error(`${ENTRY} no longer builds its archive cache once`);
        return { contents: `${source.replace(CACHE, "let archives = createArchiveCache();")}\nexport const resetArchives = () => { archives = createArchiveCache(); };`, loader: "ts" };
      });
    },
  }],
});

const wasm = await Promise.all([
  "jpeg/codec/dec/mozjpeg_dec.wasm", "png/codec/pkg/squoosh_png_bg.wasm", "webp/codec/dec/webp_dec.wasm",
  "webp/codec/enc/webp_enc.wasm", "resize/lib/resize/pkg/squoosh_resize_bg.wasm",
].map(async (file) => {
  const contents = await readFile(path.join(ROOT, "node_modules/@jsquash", file));
  return { type: "CompiledWasm" as const, path: path.basename(file), contents };
}));

const port = Number(process.env.PORT);
/** The variables this process was started with, by the names it was given. */
const vars = Object.fromEntries((process.env.WORKER_VARS ?? "").split(",").map((name) => [name, process.env[name]!]));
const mf = new Miniflare(convertV4MiniflareOptions({
  host: "127.0.0.1", port, inspectorPort: process.env.INSPECTOR_PORT ? Number(process.env.INSPECTOR_PORT) : undefined,
  name: "serve", modulesRoot: out,
  modules: [{ type: "ESModule", path: path.join(out, "worker.js") }, ...wasm.map((m) => ({ ...m, path: path.join(out, m.path) }))],
  compatibilityDate: "2025-03-10", compatibilityFlags: ["nodejs_compat"],
  bindings: vars,
  d1Databases: ["DB"], kvNamespaces: ["KV"], r2Buckets: ["STORAGE"],
  queueProducers: { EXTRACTION_QUEUE: "extraction", THUMBNAIL_QUEUE: "thumbnail" },
  defaultPersistRoot: path.join(out, "state"),
}));
await mf.ready;

const MIGRATIONS = path.join(ROOT, "adapters/cloudflare/migrations");
const db = await mf.getD1Database("DB");
for (const file of (await readdir(MIGRATIONS)).filter((f) => f.endsWith(".sql")).sort()) {
  const text = (await readFile(path.join(MIGRATIONS, file), "utf8")).replace(/--.*$/gm, "");
  await db.batch(text.split(";").filter((s) => s.trim()).map((s) => db.prepare(s)));
}
process.send!({ port });

const stop = async () => {
  await mf.dispose();
  await rm(out, { recursive: true, force: true });
  process.exit(0);
};
process.on("disconnect", () => void stop());
