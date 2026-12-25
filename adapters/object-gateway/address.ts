// Apart from the gateway, because the Worker shares code that names the address
// and must not bundle the S3 client, whose Node modules do not exist there.

export const GATEWAY_PATH = "/internal/object-store";
/** The one bucket a container sees. The name of the real one is not its business. */
export const GATEWAY_BUCKET = "files";
