import { runCheck } from "../node/settings";
import { AWS } from "./platform";

await runCheck(process.argv.slice(2), process.env, AWS);
