import { runCheck } from "../node/settings";
import { GOOGLE_CLOUD } from "./platform";

await runCheck(process.argv.slice(2), process.env, GOOGLE_CLOUD);
