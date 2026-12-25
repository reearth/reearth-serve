import { z } from "zod";
import { callForJson, renewed } from "../container/cloud-api";
import { SecretKey, type CredentialSource } from "../s3/config";

/** Where the ECS agent answers, inside every task. */
const AGENT = "http://169.254.170.2";

const credentialsSchema = z.object({
  AccessKeyId: z.string().min(1),
  SecretAccessKey: z.string().min(1),
  Token: z.string().min(1),
  Expiration: z.iso.datetime(),
});

/** The keys of the task's role, which ECS replaces every few hours. */
export function taskRoleCredentials(env: Record<string, string | undefined>, agent = AGENT): CredentialSource {
  const path = env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
  if (!path || !/^\/[\w/.-]+$/.test(path)) {
    throw new Error("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI is not set: this program runs in an ECS task that has a task role");
  }
  return renewed(async () => {
    const answer = credentialsSchema.parse(await callForJson("reading the credentials of the task role", new Request(`${agent}${path}`), () => undefined));
    return {
      value: {
        accessKeyId: answer.AccessKeyId,
        secretAccessKey: new SecretKey(answer.SecretAccessKey),
        sessionToken: new SecretKey(answer.Token),
      },
      expiresAt: Date.parse(answer.Expiration),
    };
  });
}
