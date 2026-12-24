import { z } from "zod";
import { callForJson, renewed } from "../container/cloud-api";

const METADATA = "http://metadata.google.internal";
const tokenSchema = z.object({ access_token: z.string().min(1), expires_in: z.number().positive() });

/** An access token of the service account that this program runs as. */
export function serviceAccountToken(metadata = METADATA): () => Promise<string> {
  return renewed(async () => {
    const request = new Request(`${metadata}/computeMetadata/v1/instance/service-accounts/default/token`, { headers: { "Metadata-Flavor": "Google" } });
    const answer = tokenSchema.parse(await callForJson("reading the token of the service account", request, () => undefined));
    return { value: answer.access_token, expiresAt: Date.now() + answer.expires_in * 1000 };
  });
}
