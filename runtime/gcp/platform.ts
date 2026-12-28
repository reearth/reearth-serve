import { setUpCloudRunLauncher } from "../../adapters/gcp/launcher";
import { objectionsOfCloud, type Platform } from "../node/platform";

/** Cloud Run, with Cloud Storage through its S3 interface, which takes only fixed (HMAC) keys. */
export const GOOGLE_CLOUD: Platform = {
  launchers: { "cloud-run": setUpCloudRunLauncher },
  storeCredentials: null,
  // `cpu_idle` in deploy/terraform/gcp/server.tf.
  runsBetweenRequests: false,
  objections: objectionsOfCloud,
};
