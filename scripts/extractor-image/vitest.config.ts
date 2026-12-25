import { defineConfig } from "vitest/config";

export default defineConfig({
  define: { "import.meta.vitest": "undefined" },
  test: { include: ["scripts/extractor-image/*.integration.test.ts"], execArgv: ["--experimental-sqlite"], fileParallelism: false },
});
