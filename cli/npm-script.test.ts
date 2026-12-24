import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "vitest";

test("`npm run cli -- <command> --option` passes the options to the CLI", { timeout: 60_000 }, async () => {
  const requests: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(404).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const stderr = await new Promise<string>((done) => {
    execFile(
      "npm",
      ["run", "cli", "--", "login", "--issuer", issuer, "--client-id", "cli", "--audience", "api"],
      (_error, _stdout, err) => done(err),
    );
  });
  server.close();

  expect(stderr).toContain(`Failed to fetch OIDC configuration from ${issuer}`);
  expect(requests).toEqual(["/.well-known/openid-configuration"]);
});
