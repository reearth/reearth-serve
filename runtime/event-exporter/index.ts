import { D1SqlClient } from "../../adapters/cloudflare/sql";
import { SqlEventErasure } from "../../adapters/sql/event-erasure";
import { SqlEventRetention } from "../../adapters/sql/event-retention";
import { runExporter, STAGING_LIMITS } from "../../core/event/export";
import { operatorSecret } from "../../core/event/operator-auth";
import { exporterApp } from "./app";
import { ContainerEventArchive } from "./archive";
import { INSTANCE } from "./container";
import { exporterConfig, type ExporterEnv } from "./env";
import { BucketErasureList, BucketExportStaging } from "./files";

export { EventWarehouseContainer } from "./container";

function stores(env: ExporterEnv) {
  const db = new D1SqlClient(env.DB);
  return { store: new SqlEventRetention(db), erasures: new SqlEventErasure(db), list: new BucketErasureList(env.STAGING), now: Date.now };
}

export default {
  fetch(request, env, ctx) {
    return exporterApp(operatorSecret(env.OPERATOR_SECRET), () => stores(env)).fetch(request, env, ctx);
  },

  async scheduled(_event, env) {
    const { retention, catalog } = exporterConfig(env);
    const container = env.WAREHOUSE.get(env.WAREHOUSE.idFromName(INSTANCE));
    const staging = new BucketExportStaging(env.STAGING);
    const archive = new ContainerEventArchive({
      send: (method, path, body) => container.send(catalog, method, path, body),
      read: (path) => container.read(path),
    }, staging);
    await runExporter({
      ...stores(env), archive, staging, settings: retention, limits: STAGING_LIMITS, log: (entry) => { console.log(JSON.stringify(entry)); },
    });
  },
} satisfies ExportedHandler<ExporterEnv>;
