import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";

/** For tests. A fixed port may belong to another process, which then answers in place of the server under test. */
export async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}
