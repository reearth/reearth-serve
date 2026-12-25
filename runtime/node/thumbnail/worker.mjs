// Starts worker.ts from source. The production build puts the bundled worker in this place.
import { registerHooks } from "node:module";
import { register } from "tsx/esm/api";

const compiler = new URL("./wasm-module.ts", import.meta.url).href;

registerHooks({
  load(url, context, nextLoad) {
    if (!url.split("?")[0].endsWith(".wasm")) return nextLoad(url, context);
    const source = `import { readFileSync } from "node:fs";
import { compileCodec } from ${JSON.stringify(compiler)};
export default compileCodec(readFileSync(new URL(${JSON.stringify(url)})));`;
    return { format: "module", source, shortCircuit: true };
  },
});
register();
await import("./worker.ts");
