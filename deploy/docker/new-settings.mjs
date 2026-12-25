// Writes deploy/docker/.env with new random secrets, for compose.yaml:
//   node deploy/docker/new-settings.mjs https://files.example.com
// It never replaces a file, because the database and the store keep the old secrets.
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const [baseUrl, ...rest] = process.argv.slice(2);
if (rest.length > 0 || !URL.canParse(baseUrl ?? "") || new URL(baseUrl).pathname !== "/") {
  console.error("usage: node new-settings.mjs <public URL of Serve, such as https://files.example.com>");
  process.exit(2);
}

const secret = () => randomBytes(32).toString("base64url");

/** The database gets the public half, and the private half is forgotten after signing one token. */
function databaseAccess() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode({ a: "rw" })}`;
  return {
    key: publicKey.export({ format: "jwk" }).x,
    token: `${unsigned}.${sign(null, Buffer.from(unsigned), privateKey).toString("base64url")}`,
  };
}

const database = databaseAccess();
const settings = {
  BASE_URL: new URL(baseUrl).origin,
  INTERNAL_API_SECRET: secret(),
  SIGNING_SECRET: secret(),
  DATABASE_AUTH_JWT_KEY: database.key,
  DATABASE_AUTH_TOKEN: database.token,
  OBJECT_STORE_ACCESS_KEY_ID: randomBytes(10).toString("hex"),
  OBJECT_STORE_SECRET_ACCESS_KEY: secret(),
};
const file = fileURLToPath(new URL(".env", import.meta.url));
const lines = Object.entries(settings).map(([name, value]) => `${name}=${value}\n`);
try {
  writeFileSync(file, `${lines.join("")}\n# Who may sign in. Without these, nobody can.\n# OIDC_ISSUER_URL=\n# OIDC_AUDIENCE=\n`, { flag: "wx", mode: 0o600 });
} catch (e) {
  console.error(e.code === "EEXIST" ? `${file} exists already; nothing was changed` : e.message);
  process.exit(1);
}
console.log(`Wrote ${file}. Keep a copy: without these secrets the stored data cannot be used.`);
