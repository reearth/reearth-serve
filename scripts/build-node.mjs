// Bundles the Node runtime into dist/node, which runs without node_modules:
//   bin/         the programs, and the thread that makes thumbnails
//   the rest     SQL migrations, where the code in bin/ looks for them
import { cpSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const outDir = `${root}dist/node`;

const PROGRAMS = {
  start: "runtime/node/start.ts",
  tick: "runtime/node/tick.ts",
  check: "runtime/node/check.ts",
  adopt: "runtime/node/adopt.ts",
  "aws-start": "runtime/aws/start.ts",
  "aws-check": "runtime/aws/check.ts",
  "gcp-start": "runtime/gcp/start.ts",
  "gcp-check": "runtime/gcp/check.ts",
  // Named after the file that starts the same thread from source.
  worker: "runtime/node/thumbnail/worker.ts",
};

/** Node cannot import a .wasm file, so each codec is compiled from bytes in the bundle. */
const codecs = {
  name: "codecs",
  setup(plugin) {
    plugin.onLoad({ filter: /\.wasm$/ }, ({ path, suffix }) =>
      suffix === "?bytes" ? undefined : {
        resolveDir: root,
        contents: `import bytes from ${JSON.stringify(`${path}?bytes`)};
import { compileCodec } from "./runtime/node/thumbnail/wasm-module";
export default compileCodec(bytes);`,
      });
  },
};

rmSync(outDir, { recursive: true, force: true });
await build({
  absWorkingDir: root,
  entryPoints: PROGRAMS,
  outdir: `${outDir}/bin`,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  splitting: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: "linked",
  sourcesContent: false,
  loader: { ".wasm": "binary" },
  // Tests that live next to the code they test.
  define: { "import.meta.vitest": "undefined" },
  // Some packages are CommonJS and call require for Node's own modules.
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
  plugins: [codecs],
  logLevel: "warning",
});
cpSync(`${root}adapters/cloudflare/migrations`, `${outDir}/cloudflare/migrations`, { recursive: true });
cpSync(`${root}adapters/sql/migrations`, `${outDir}/bin/migrations`, { recursive: true });
