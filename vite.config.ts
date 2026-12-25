import { reactRouter } from "@react-router/dev/vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type Plugin } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";

/**
 * At the edge a Worker finds the client's own Accept-Encoding in `request.cf`.
 * The dev server puts an `identity` before it, which breaks the S3 requests of
 * the AWS SDKs, since they sign that header. Miniflare takes the value from here.
 */
const acceptEncodingAsSent: Plugin = {
  name: "accept-encoding-as-sent",
  apply: "serve",
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      const cf = JSON.stringify({ clientAcceptEncoding: req.headers["accept-encoding"] ?? "" });
      req.headers["mf-cf-blob"] = cf;
      req.rawHeaders.push("MF-CF-Blob", cf);
      next();
    });
  },
};

export default defineConfig({
  plugins: [
    acceptEncodingAsSent,
    cloudflare({ viteEnvironment: { name: "ssr" } }),
    tailwindcss(),
    reactRouter(),
    tsconfigPaths(),
  ],
  // Vite answers 403 to a Host outside localhost and *.localhost.
  server: {
    allowedHosts: process.env.SERVE_DEV_ALLOWED_HOSTS?.split(",").filter(Boolean),
  },
  // jSquash ships .wasm files that the Worker imports as default modules.
  // Vite's dep-optimizer otherwise rewrites them to file:// URLs, which the
  // Workers runtime cannot fetch — generation throws "Fetch API cannot load
  // file://..." in dev. Excluding the package lets wrangler's WASM bundler
  // handle the imports directly.
  ssr: {
    noExternal: ["@jsquash/jpeg", "@jsquash/png", "@jsquash/webp", "@jsquash/resize"],
  },
  optimizeDeps: {
    exclude: ["@jsquash/jpeg", "@jsquash/png", "@jsquash/webp", "@jsquash/resize"],
  },
});
