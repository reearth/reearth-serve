import { afterEach, expect, test, vi } from "vitest";
import { BearerCredential } from "../core/auth/types";
import type { SqlClient } from "../core/sql/port";
import { MemoryKeyValue } from "./memory/memory-kv";
import { buildTenancy, parseTenancyConfig } from "./tenancy";

afterEach(() => vi.unstubAllGlobals());

test("a deployment that changes its issuer or directory looks every user up again", async () => {
  let users = 0;
  vi.stubGlobal("fetch", async () => Response.json({ id: `user-${++users}` }));
  const kv = new MemoryKeyValue();
  const idUnder = async (issuer: string, directory: string) => {
    const config = parseTenancyConfig({ OIDC_ISSUER_URL: issuer, OIDC_AUDIENCE: "serve", EXTERNAL_DIRECTORY_URL: directory });
    const { user } = await buildTenancy(config, { kv, sql: {} as SqlClient })
      .enter({ kind: "user", sub: "idp|alice", credential: new BearerCredential("t") });
    return user?.id;
  };
  expect(await idUnder("https://idp-1.test/", "https://dir-1.test")).toBe("user-1");
  expect(await idUnder("https://idp-1.test/", "https://dir-1.test")).toBe("user-1");
  expect(await idUnder("https://idp-2.test/", "https://dir-1.test")).toBe("user-2");
  expect(await idUnder("https://idp-1.test/", "https://dir-2.test")).toBe("user-3");
});
