import { taskRoleCredentials } from "../../adapters/aws/credentials";
import { setUpEcsLauncher } from "../../adapters/aws/launcher";
import { objectionsOfCloud, type Platform } from "../node/platform";

/** ECS on Fargate, with S3. Both are used with the keys of the task's role. */
export const AWS: Platform = {
  launchers: { ecs: (env) => setUpEcsLauncher(env, taskRoleCredentials(env)) },
  storeCredentials: taskRoleCredentials,
  runsBetweenRequests: true,
  objections: objectionsOfCloud,
};
