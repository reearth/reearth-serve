import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  chmodSync, closeSync, constants, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  readSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";

let configDir: string;
let server: Server;
let origin: string;
let requests: string[];
let reply: { status: number; body: string; files?: string[]; prefix?: string; interrupt?: true | ServerResponse[] };
let pages: (typeof reply)[] | undefined;

beforeEach(async () => {
  configDir = mkdtempSync(join(tmpdir(), "serve-cli-"));
  requests = [];
  pages = undefined;
  reply = { status: 404, body: "" };
  server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.url === "/api/v1/assets/moved") {
      res.writeHead(307, { Location: "/api/v1/assets/a" }).end();
      return;
    }
    if (req.url === "/api/v1/assets/redirect") {
      res.writeHead(303, { Location: "/login" }).end();
      return;
    }
    if (req.url === "/part") {
      res.writeHead(403).end("Part refused");
      return;
    }
    if (reply.files && req.url === "/api/v1/assets/a/files" + (reply.prefix ? `?prefix=${encodeURIComponent(reply.prefix)}` : "")) {
      res.end(reply.files.map(path => JSON.stringify({ path, size: 8, contentType: "text/plain" })).join("\n"));
      return;
    }
    if (reply.interrupt) {
      res.writeHead(200, { "Content-Length": 8, Connection: "close" });
      res.write("new");
      if (reply.interrupt === true) res.end();
      else reply.interrupt.push(res);
      return;
    }
    const response = pages ? pages[requests.length - 1] : reply;
    if (!response) {
      res.writeHead(500).end("Unexpected page");
      return;
    }
    res.writeHead(response.status).end(response.body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
  rmSync(configDir, { recursive: true, force: true });
});

function capturePatches() {
  const bodies: unknown[] = [];
  server.prependListener("request", (req) => {
    if (req.method !== "PATCH") return;
    let text = "";
    req.setEncoding("utf8").on("data", chunk => { text += chunk; });
    req.on("end", () => bodies.push(JSON.parse(text)));
  });
  return bodies;
}

/** Run the CLI the way the README documents it. */
function cli(...args: string[]): Promise<{ code: unknown; stdout: string; stderr: string }> {
  const env = {
    ...process.env, REEARTH_SERVE_CONFIG_DIR: configDir, REEARTH_SERVE_ENDPOINT: origin,
    REEARTH_SERVE_WEBHOOK_SECRET: "whsec_" + Buffer.alloc(32, 7).toString("base64"),
  };
  return new Promise((done) => {
    execFile("npm", ["run", "--silent", "cli", "--", ...args], { env }, (error, stdout, stderr) =>
      done({ code: error?.code ?? 0, stdout, stderr }));
  });
}

test("`npm run cli -- <command> --option` passes the options to the CLI", { timeout: 60_000 }, async () => {
  const { stderr } = await cli("login", "--issuer", origin, "--client-id", "cli", "--audience", "api");

  expect(stderr).toContain(`Failed to fetch OIDC configuration from ${origin}`);
  expect(requests).toEqual(["GET /.well-known/openid-configuration"]);
});

test("an API error is one line and a failed exit", { timeout: 60_000 }, async () => {
  reply = { status: 404, body: JSON.stringify({ error: "Project not found" }) };
  expect(await cli("--endpoint", origin, "project", "show", "p1")).toEqual({
    code: 1, stdout: "",
    stderr: "Error: 404: Project not found\n",
  });

  reply = { status: 502, body: "<html>\n<h1>Bad\u001b[2J gateway</h1>\n</html>" };
  expect(await cli("--endpoint", origin, "project", "show", "p1")).toEqual({
    code: 1, stdout: "",
    stderr: "Error: 502: <html> <h1>Bad [2J gateway</h1> </html>\n",
  });
});

async function failure(...args: string[]) {
  const result = await cli(...args);
  expect(result).toMatchObject({ code: 1, stderr: "" });
  expect(result.stdout).toMatch(/^[^\n]+\n$/);
  return JSON.parse(result.stdout);
}

test.each([
  ["asset --json", "Missing or unknown command"],
  ["help nope --json", "Missing or unknown command"],
  ["--json asset show", "missing required argument"],
  ["asset show id extra --json", "too many arguments"],
  ["unknown --json", "unknown command"],
  ["asset --wrong --json", "unknown option"],
  ["asset upload id missing --wait bad --json", "--wait"],
  ["asset protect id --json", "pass exactly one"],
  ["asset host disable id --json", "Give a name"],
  ["project show --json", "No project"],
  ["workspace show --json", "No workspace"],
  ["workspace member list --json", "No default workspace"],
  ["workspace member add user --role viewer --json", "No default workspace"],
  ["workspace member remove user --json", "No default workspace"],
  ["workspace member update user --role admin --json", "No default workspace"],
  ["file cp -r a . -c -1 --json", "concurrency"],
  ["--json file sync a . -c -1", "concurrency"],
  ["--json --endpoint", "argument missing"],
  ["whoami --json", "Not logged in"],
  ["upload missing --json", "File not found"],
  ["asset upload id missing --json", "File not found"],
  ["file thumb id --size bad --json", "Invalid size"],
  ["file cp id:file . --json", "already exists"],
])("%s reports one local error", { timeout: 60_000 }, async (args, message) => {
  expect(await failure(...args.split(" "))).toEqual({ ok: false, error: expect.stringContaining(message) });
  expect(requests).toEqual([]);
});

test.each([
  ["asset protect a --password=example", "unknown option '--password'"],
  ["upload note --password=example", "unknown option '--password'"],
  ["asset show a --other=example=more", "unknown option '--other'"],
  ["asset protect a --password example", "too many arguments"],
  ["file sync a . -c example", "concurrency"],
  ["asset update a --user-meta example", "--user-meta"],
  ["asset version update a v --user-meta example", "--user-meta"],
])("%s omits option values in both modes", { timeout: 60_000 }, async (args, message) => {
  for (const flags of [[], ["--json"]]) {
    const { code, stdout, stderr } = await cli(...args.split(" "), ...flags);
    expect(code).toBe(1);
    expect(stdout + stderr).not.toContain("example");
    if (flags.length) {
      expect(stderr).toBe("");
      expect(JSON.parse(stdout)).toEqual({ ok: false, error: expect.stringContaining(message) });
    } else {
      expect(stdout).toBe("");
      expect(stderr).toContain(message);
    }
  }
  expect(requests).toEqual([]);
});

test.each([
  ["file thumb a --size large", "Invalid size: large. Use one of: xs, sm, md, lg"],
  ["webhook update wh --project p --events asset.created,asset.dirty", "Unknown event type: asset.dirty"],
])("%s identifies the invalid choice in both modes", { timeout: 60_000 }, async (args, message) => {
  const command = args.split(" ");
  expect(await cli(...command)).toEqual({ code: 1, stdout: "", stderr: `Error: ${message}\n` });
  expect(await failure(...command, "--json")).toEqual({ ok: false, error: message });
  expect(requests).toEqual([]);
});

test("the endpoint can consume a separator or a flag as its value", { timeout: 60_000 }, async () => {
  expect(await failure("--endpoint", "--", "health", "--json")).toEqual({ ok: false, error: expect.any(String) });
  for (const args of [["--endpoint", "--json", "asset", "show"], ["unknown", "--", "--json"], ["--endpoint"]]) {
    expect(await cli(...args)).toMatchObject({ code: 1, stdout: "", stderr: expect.stringMatching(/^error: [^\n]+\n$/) });
  }
});

test.each(["upload", "asset upload"])("%s only tries a direct POST for a missing route", { timeout: 60_000 }, async (command) => {
  const file = join(configDir, "note.txt");
  writeFileSync(file, "note");
  const args = command === "upload" ? ["upload", file] : ["asset", "upload", "a", file];
  const direct = command === "upload" ? "POST /api/v1/assets" : "POST /api/v1/assets/a";
  const session = direct + "/uploads";
  const problem = { detail: "Gone", code: "asset_not_found" };
  for (const body of [
    { error: "Gone" }, { error: "Asset not found", code: null }, { error: "Gone", code: 42 },
    problem, { ...problem, errors: null }, { ...problem, errors: [{}] },
  ]) {
    requests = [];
    reply = { status: 404, body: JSON.stringify(body) };
    const result = await failure(...args, "--json");
    expect(requests.filter(r => r.startsWith("POST "))).toEqual([session]);
    expect(result).toEqual({
      ok: false, status: 404, error: "Upload session creation failed (404): " + ("error" in body ? body.error : problem.detail),
      ...("detail" in body ? { code: problem.code } : {}),
    });
  }
  requests = [];
  reply.body = JSON.stringify({ detail: "Missing route" });
  await failure(...args, "--json");
  expect(requests.filter(r => r.startsWith("POST "))).toEqual([session, direct]);
});

test.each([
  ["upload", "--site"], ["upload", "--password"], ["upload", "--site --password"],
  ["asset create", "--site"], ["asset create", "--password"], ["asset create", "--site --password"],
])("%s with %s prints only URLs in text and the configured asset in JSON", { timeout: 60_000 }, async (command, flags) => {
  const bodies = capturePatches();
  const password = "test-site-only";
  vi.stubEnv("REEARTH_SERVE_SITE_PASSWORD", password);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const file = join(configDir, "map.zip");
  writeFileSync(file, "map");
  const direct = command === "upload";
  const named = flags === "--site --password";
  const args = [...command.split(" "), file, ...flags.split(" "), ...(direct ? ["--direct"] : []), ...(named ? ["--name", "map"] : [])];
  const asset = {
    id: "a", projectId: "p", filename: "map.zip", contentType: "application/zip", size: 3, createdAt: 1,
    type: "archive", status: "pending", access: "public", spa: false,
  };
  const urls = { url: origin + "/files/a/map.zip", siteUrl: "https://a.example.test/" };
  const namedSiteUrl = "https://map.example.test/";
  const patched = {
    ...asset, status: "ready", access: flags.includes("--password") ? "password" : "public", spa: flags.includes("--site"),
  };
  pages = [
    { status: 200, body: "{}" },
    ...(direct ? [] : [
      { status: 201, body: JSON.stringify({ uploadId: "a", url: origin + "/put", headers: {} }) },
      { status: 200, body: "" },
    ]),
    { status: 201, body: JSON.stringify({ asset, ...urls }) },
    { status: 200, body: JSON.stringify({ asset: patched }) },
    ...(named ? [{ status: 201, body: JSON.stringify({ siteUrl: namedSiteUrl }) }] : []),
  ];
  const json = await cli(...args, "--json");
  expect(json.code).toBe(0);
  expect.soft(JSON.parse(json.stdout)).toEqual({ asset: patched, ...urls, ...(named && { namedSiteUrl }) });
  expect(requests).toContain("PATCH /api/v1/assets/a");
  expect(requests).toContain(direct ? "POST /api/v1/assets" : "POST /api/v1/assets/uploads/a/complete");

  requests = [];
  const text = await cli(...args);
  expect(text.code).toBe(0);
  const lines = [urls.url, "Site: " + urls.siteUrl, ...(named ? ["Named site: " + namedSiteUrl] : [])];
  expect(text.stdout).toBe(lines.join("\n") + "\n");
  const expected = {
    ...(flags.includes("--site") && { spa: true }),
    ...(flags.includes("--password") && { access: "password", password }),
  };
  expect(bodies).toEqual([expected, expected]);
});

test("a refused site change stops the upload command before it claims a name", { timeout: 60_000 }, async () => {
  const file = join(configDir, "map.zip");
  writeFileSync(file, "map");
  pages = [
    { status: 200, body: "{}" },
    { status: 201, body: JSON.stringify({ asset: { id: "a", projectId: "p" }, url: origin + "/files/a" }) },
    { status: 403, body: JSON.stringify({ error: "Forbidden" }) },
  ];
  const args = ["upload", file, "--direct", "--site", "--name", "map"];
  expect(await cli(...args)).toEqual({ code: 1, stdout: "", stderr: "Error: 403: Forbidden\n" });
  expect(requests.at(-1)).toBe("PATCH /api/v1/assets/a");
  requests = [];
  expect(await failure(...args, "--json")).toEqual({ ok: false, status: 403, error: "403: Forbidden" });
});

test("a refused multipart upload reports the part status", { timeout: 60_000 }, async () => {
  const file = join(configDir, "part.txt");
  writeFileSync(file, "part");
  reply = { status: 201, body: JSON.stringify({ uploadId: "u", parts: [{ partNumber: 1, url: origin + "/part" }] }) };
  expect(await failure("asset", "upload", "a", file, "--json")).toEqual({
    ok: false, status: 403, error: "Part upload failed (403): Part refused",
  });
});

test("file cp reports a refused download with its status", { timeout: 60_000 }, async () => {
  reply = { status: 403, body: "Forbidden" };
  expect(await failure("file", "cp", "a:note.txt", join(configDir, "download"), "--json")).toEqual({
    ok: false, status: 403, error: "Download failed (403): " + origin + "/files/a/note.txt",
  });
});

test("a thumbnail failure includes its URL", { timeout: 60_000 }, async () => {
  expect(await failure("file", "thumb", "id", "--json")).toEqual({
    ok: false, error: expect.stringContaining("Thumbnail not available"), status: 404, url: origin + "/files/id/_thumbs/md.webp",
  });
});

test("an unhealthy answer is a failure in either mode", { timeout: 60_000 }, async () => {
  reply = { status: 200, body: '{"ok":false,"anonymousUploadEnabled":true}' };
  expect(await cli("health")).toEqual({ code: 1, stdout: "UNHEALTHY\n", stderr: "" });
  expect(await failure("health", "--json")).toEqual(JSON.parse(reply.body));
});

test("an HTTP failure from health reports the refusal", { timeout: 60_000 }, async () => {
  reply = { status: 503, body: '{"detail":"Unavailable","code":"unhealthy"}' };
  expect(await failure("health", "--json")).toEqual({
    ok: false, status: 503, code: "unhealthy", error: "503: Unavailable",
  });
});

test.each([200, 500])("a closed stdout pipe preserves the exit code for HTTP %i", { timeout: 60_000 }, async (status) => {
  reply = { status, body: JSON.stringify(status === 200 ? { ok: true } : { error: "Unavailable" }) };
  const env = { ...process.env, REEARTH_SERVE_CONFIG_DIR: configDir, REEARTH_SERVE_ENDPOINT: origin };
  const result = await new Promise(resolve => {
    const child = execFile(process.execPath, ["--import", "tsx", "cli/index.ts", "health", "--json"], { env },
      (error, _stdout, stderr) => resolve({ code: error?.code ?? 0, stderr }));
    child.stdout?.destroy();
  });
  expect(result).toEqual({ code: status === 200 ? 0 : 1, stderr: "" });
});

test("a broken file list ends with an error line", { timeout: 60_000 }, async () => {
  reply = { status: 200, body: '{"path":"a"}\n{' };
  const result = await cli("file", "ls", "id", "--json");
  expect(result).toMatchObject({ code: 1, stderr: "" });
  expect(result.stdout.trim().split("\n").map(line => JSON.parse(line))).toEqual([
    { path: "a" }, { ok: false, error: expect.any(String) },
  ]);
});

test("the workspace hint follows the code and retains the status", { timeout: 60_000 }, async () => {
  reply = { status: 400, body: '{"code":"workspace_required","detail":"Choose one"}' };
  expect(await failure("project", "create", "map", "--json")).toEqual({
    ok: false, status: 400, code: "workspace_required", error: expect.stringContaining("--workspace <id>"),
  });
});

test("unknown fields suggest an older server once in text and JSON", { timeout: 60_000 }, async () => {
  const errors = [
    { field: "name", code: "too_small", detail: "Too short" },
    { field: "color", code: "unrecognized_keys", detail: "Unknown field" },
    { field: "size", code: "unrecognized_keys", detail: "Unknown field." },
  ];
  reply = { status: 400, body: JSON.stringify({ code: "invalid_request", detail: "Invalid request", errors }) };
  const error = "400: Invalid request: name: Too short; color: Unknown field; size: Unknown field. The server may be older than this client.";
  expect(await cli("project", "create", "map")).toEqual({ code: 1, stdout: "", stderr: `Error: ${error}\n` });
  expect(await failure("project", "create", "map", "--json")).toEqual({ ok: false, status: 400, code: "invalid_request", error, errors });
});

test("other field codes give no server version hint even with the same detail", { timeout: 60_000 }, async () => {
  const errors = [{ field: "name", code: "invalid_value", detail: "Unknown field." }];
  reply = { status: 400, body: JSON.stringify({ code: "invalid_request", detail: "Invalid request", errors }) };
  expect(await failure("project", "create", "map", "--json")).toEqual({
    ok: false, status: 400, code: "invalid_request", error: "400: Invalid request: name: Unknown field.", errors,
  });
});

test("field messages include paths and omit the submitted data", { timeout: 60_000 }, async () => {
  const errors = [{ field: "items.0", code: "too_small", detail: "Too short" }, { field: "size", code: "invalid", detail: "Invalid" }];
  const error = "items.0: Too short; size: Invalid";
  reply = { status: 400, body: JSON.stringify({ success: false, data: { size: "input" }, error: [
    { path: ["items", 0], code: "too_small", message: "Too short" }, { path: ["size"], code: "invalid", message: "Invalid" },
  ] }) };
  expect(await failure("--json", "project", "create", "")).toEqual({ ok: false, status: 400, errors, error: "400: " + error });
  const repeated = [{ field: "name", code: "invalid_value", detail: "Bad name" }];
  reply.body = JSON.stringify({ title: "Bad Request", status: 400, code: "invalid_request", detail: "Bad name", errors: repeated });
  expect(await failure("project", "create", "", "--json")).toEqual({
    ok: false, status: 400, code: "invalid_request", error: "400: name: Bad name", errors: repeated,
  });
  reply.body = JSON.stringify({ success: false, data: { name: "input" }, error: [{ path: [], message: "Invalid request" }] });
  expect(await failure("project", "create", "", "--json")).toMatchObject({ error: "400: Invalid request" });
  reply.body = JSON.stringify({ success: false, data: { size: "input" }, error: [{ message: "Bad input" }] });
  expect(await failure("project", "create", "", "--json")).toEqual({ ok: false, status: 400, error: "400: Bad input", errors: [{ field: "", detail: "Bad input" }] });
  reply.body = JSON.stringify({ success: false, data: { size: "input" }, error: [{}] });
  expect(await failure("project", "create", "", "--json")).toEqual({ ok: false, status: 400, error: "400: Invalid request" });
  reply.body = JSON.stringify({ detail: "Invalid request", code: "validation", errors });
  expect(await failure("project", "create", "", "--json")).toEqual({
    ok: false, status: 400, code: "validation", errors, error: "400: Invalid request: " + error,
  });
});

test("a pipe receives the complete refusal", { timeout: 60_000 }, async () => {
  const detail = "x".repeat(256 * 1024);
  reply = { status: 409, body: JSON.stringify({ detail, code: "name_taken" }) };
  expect(await failure("asset", "show", "id", "--json")).toEqual({ ok: false, status: 409, code: "name_taken", error: "409: " + detail });
});

test("a failed local delivery keeps the event and result", { timeout: 60_000 }, async () => {
  expect(await failure("webhook", "trigger", "asset.created", "--forward-to", origin, "--json")).toMatchObject({
    ok: false, error: expect.stringContaining("404"), status: 404, event: { type: "asset.created" }, result: "404",
  });
});

test("a failed connection has no HTTP status or API code", { timeout: 60_000 }, async () => {
  await new Promise<void>(done => server.close(() => done()));
  expect(await failure("health", "--json")).toEqual({ ok: false, error: expect.stringContaining("fetch failed") });
});

test("help and version still print text", { timeout: 60_000 }, async () => {
  expect(await cli("--json", "asset", "--help")).toMatchObject({ code: 0, stdout: expect.stringContaining("Usage:") });
  expect(await cli("--version", "--json")).toMatchObject({ code: 0, stdout: expect.stringMatching(/^\d+\./) });
});

test.each([
  [undefined, "never"], [null, "never"], [0, "never"], [-1, "never"], [1000, "1970-01-01T00:00:01.000Z"],
  [8_640_000_000_000_000, "+275760-09-13T00:00:00.000Z"],
  [Number.MAX_SAFE_INTEGER, "9007199254740991 milliseconds"],
] as const)("asset and signed URL expiry at %s", { timeout: 60_000 }, async (expiresAt, expected) => {
  reply = { status: 200, body: JSON.stringify({ asset: { id: "a", filename: "note.txt", contentType: "text/plain", createdAt: 0, size: 1, expiresAt } }) };
  const asset = await cli("asset", "show", "a");
  expect(asset.code, asset.stderr).toBe(0);
  expect(asset.stdout).toContain("Expires:      " + expected);
  reply.body = JSON.stringify({ expiresAt, token: "example", urlTemplate: "example" });
  const signed = await cli("asset", "sign", "a");
  expect(signed.code).toBe(0);
  expect(signed.stdout).toContain("Expires at: " + expected);
});

test("job list keeps the full timestamp outside the date range", { timeout: 60_000 }, async () => {
  const job = { id: "j", type: "archive-extraction", status: "pending" };
  reply = { status: 200, body: JSON.stringify({ jobs: [{ ...job, updatedAt: 0 }, { ...job, updatedAt: Number.MAX_SAFE_INTEGER }] }) };
  const result = await cli("job", "list");
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("1970-01-01 00:00:00\n");
  expect(result.stdout).toContain("9007199254740991 milliseconds\n");
});

test.each(["job show", "job retry", "asset extract"])("%s prints one job envelope for either response", { timeout: 60_000 }, async (command) => {
  const job = { id: "j", assetId: "a", type: "archive-extraction", status: "pending", updatedAt: 0, extra: true };
  for (const body of [job, { job }]) {
    reply = { status: 200, body: JSON.stringify(body) };
    const json = await cli(...command.split(" "), "j", "--json");
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({ job });
  }
});

test.each([
  ["show", undefined], ["retry", null], ["show", 0], ["retry", 1000],
] as const)("job %s formats optional dates at %s", { timeout: 60_000 }, async (command, at) => {
  const job = { id: "j", assetId: "a", type: "archive-extraction", status: "pending", updatedAt: 0, startedAt: at, completedAt: at };
  reply = { status: 200, body: JSON.stringify(at == null ? { job } : job) };
  const result = await cli("job", command, "j");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("Status:    pending");
  if (at == null) expect(result.stdout).not.toMatch(/Started:|Completed:/);
  else {
    expect(result.stdout).toContain("Started:   " + new Date(at).toISOString());
    expect(result.stdout).toContain("Completed: " + new Date(at).toISOString());
  }
});

test.each(["sync", "sync --delete", "cp -f", "thumb"])("%s keeps the old file after a short response", { timeout: 60_000 }, async (command) => {
  const dir = mkdtempSync(join(configDir, "files-"));
  const dest = join(dir, "note");
  writeFileSync(dest, "old file");
  reply = { status: 200, body: "new file", files: ["note"], interrupt: true };
  const args = command === "cp -f" ? ["cp", "-f", "a:note", dest]
    : command === "thumb" ? ["thumb", "-f", "a", "-o", dest]
    : [...command.split(" "), "a", dir];
  expect(await failure("file", ...args, "--json")).toMatchObject({ ok: false });
  expect(readFileSync(dest, "utf8")).toBe("old file");
  expect(readdirSync(dir)).toEqual(["note"]);
});

async function waitForPartialFiles(dir: string, count: number) {
  await vi.waitFor(() => {
    expect(readdirSync(dir).filter(name => statSync(join(dir, name)).size === 3)).toHaveLength(count);
  }, { timeout: 10_000 });
}

test.each(["sync", "cp"])("%s cleans up concurrent downloads before exiting", { timeout: 60_000 }, async (command) => {
  const dir = mkdtempSync(join(configDir, "files-"));
  const files = ["note", "slow"];
  for (const name of files) writeFileSync(join(dir, name), "old file");
  const pending: ServerResponse[] = [];
  reply = { status: 200, body: "new file", files, interrupt: pending };
  const result = cli("file", command, ...(command === "cp" ? ["-rf"] : []), "a", dir, "--json");
  await waitForPartialFiles(dir, 2);
  expect(pending).toHaveLength(2);
  pending[0].end();
  expect((await result).code).toBe(1);
  expect(readdirSync(dir).sort()).toEqual(files);
  for (const name of files) expect(readFileSync(join(dir, name), "utf8")).toBe("old file");
});

test.each([["SIGINT", 130], ["SIGTERM", 143]] as const)("a download interrupted by %s keeps the old file", { timeout: 60_000 }, async (signal, code) => {
  const dir = mkdtempSync(join(configDir, "files-"));
  const dest = join(dir, "note");
  writeFileSync(dest, "old file");
  reply = { status: 200, body: "new file", interrupt: [] };
  const env = { ...process.env, REEARTH_SERVE_CONFIG_DIR: configDir, REEARTH_SERVE_ENDPOINT: origin };
  const child = spawn(process.execPath, ["--import", "tsx", "cli/index.ts", "file", "cp", "-f", "a:note", dest], { env });
  const closed = once(child, "close");
  await waitForPartialFiles(dir, 1);
  child.kill(signal);
  expect(await closed).toEqual([code, null]);
  expect(readFileSync(dest, "utf8")).toBe("old file");
  expect(readdirSync(dir)).toEqual(["note"]);
});

test.skipIf(process.platform === "win32")("file cp writes to redirected stdout", { timeout: 60_000 }, async () => {
  const dest = join(configDir, "output");
  const fd = openSync(dest, "a");
  try {
    reply = { status: 200, body: "new file" };
    const env = { ...process.env, REEARTH_SERVE_CONFIG_DIR: configDir, REEARTH_SERVE_ENDPOINT: origin };
    const child = spawn(process.execPath, ["--import", "tsx", "cli/index.ts", "file", "cp", "-f", "a:note", "/dev/stdout"],
      { env, stdio: ["ignore", fd, "pipe"] });
    expect(await once(child, "close")).toEqual([0, null]);
    expect(readFileSync(dest, "utf8")).toMatch(/^new file/);
  } finally {
    closeSync(fd);
  }
});

test.each(["regular file", "relative symlink"])("sync replaces a %s and preserves the target mode", { timeout: 60_000 }, async (kind) => {
  const dir = mkdtempSync(join(configDir, "files-"));
  const link = join(dir, "note");
  const target = kind === "regular file" ? link : join(dir, "target");
  writeFileSync(target, "old file");
  chmodSync(target, 0o761);
  if (target !== link) symlinkSync("target", link);
  reply = { status: 200, body: "new file", files: ["note"] };
  const result = await cli("file", "sync", "a", dir, "--json");
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ downloaded: 1, skipped: 0 });
  expect(lstatSync(link).isSymbolicLink()).toBe(target !== link);
  expect(readFileSync(target, "utf8")).toBe("new file");
  expect(statSync(target).mode & 0o777).toBe(0o761);
  expect(readdirSync(dir).sort()).toEqual(target === link ? ["note"] : ["note", "target"]);
});

test.skipIf(process.platform === "win32")("file cp writes directly to a named pipe", { timeout: 60_000 }, async () => {
  const pipe = join(configDir, "pipe");
  execFileSync("mkfifo", [pipe]);
  const fd = openSync(pipe, constants.O_RDWR | constants.O_NONBLOCK);
  try {
    reply = { status: 200, body: "new file" };
    expect((await cli("file", "cp", "-f", "a:note", pipe)).code).toBe(0);
    expect(statSync(pipe).isFIFO()).toBe(true);
    const bytes = Buffer.alloc(8);
    expect(readSync(fd, bytes)).toBe(8);
    expect(bytes.toString()).toBe("new file");
  } finally {
    closeSync(fd);
  }
});

test("file cp preserves a link whose target crosses a directory link", { timeout: 60_000 }, async () => {
  const dir = join(configDir, "outer");
  const inner = join(dir, "inner");
  const alias = join(configDir, "alias");
  mkdirSync(inner, { recursive: true });
  symlinkSync(inner, alias, "dir");
  const dest = join(configDir, "note");
  symlinkSync("alias/../target", dest);
  reply = { status: 200, body: "new file" };
  expect((await cli("file", "cp", "-f", "a:note", dest)).code).toBe(0);
  expect(lstatSync(dest).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(dir, "target"), "utf8")).toBe("new file");
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("copy respects a read-only file", { timeout: 60_000 }, async () => {
  const dest = join(configDir, "note");
  writeFileSync(dest, "old file", { mode: 0o400 });
  reply = { status: 200, body: "new file" };
  await failure("file", "cp", "-f", "a:note", dest, "--json");
  expect(readFileSync(dest, "utf8")).toBe("old file");
});

test.each([
  ["empty", 200, ""], ["accepted", 202, "{}"], ["redirect", 200, "<html>Sign in</html>"],
] as const)("delete rejects an unconfirmed %s response in both modes", { timeout: 60_000 }, async (id, status, body) => {
  reply = { status, body };
  const plain = await cli("asset", "delete", id);
  expect(plain).toMatchObject({ code: 1, stdout: "", stderr: expect.stringMatching(/deletion is not confirmed/i) });
  expect(await failure("asset", "delete", id, "--json")).toMatchObject({
    ok: false, status, error: expect.stringMatching(/deletion is not confirmed/i),
  });
  if (id === "redirect") expect(requests.filter(r => r === "GET /login")).toHaveLength(2);
});

test("delete follows a redirect that preserves DELETE and returns 204", { timeout: 60_000 }, async () => {
  reply = { status: 204, body: "" };
  const result = await cli("asset", "delete", "moved", "--json");
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ ok: true });
  expect(requests).toEqual(["DELETE /api/v1/assets/moved", "DELETE /api/v1/assets/a"]);
});

test("delete accepts 204", { timeout: 60_000 }, async () => {
  reply = { status: 204, body: "" };
  const result = await cli("asset", "delete", "a", "--json");
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ ok: true });
});

test.each([404, 409, 503])("delete preserves HTTP %i errors in both modes", { timeout: 60_000 }, async (status) => {
  reply = { status, body: '{"detail":"Refused","code":"refused"}' };
  const error = `${status}: Refused`;
  expect(await cli("asset", "delete", "a")).toEqual({ code: 1, stdout: "", stderr: `Error: ${error}\n` });
  expect(await failure("asset", "delete", "a", "--json")).toEqual({ ok: false, status, code: "refused", error });
});

test.each(["both", "original", "joined"])("sync refuses different destinations before listing (folders present: %s)", { timeout: 60_000 }, async which => {
  const dir = mkdtempSync(join(configDir, "sync-"));
  mkdirSync(join(dir, "sub/deep"), { recursive: true });
  symlinkSync("sub/deep", join(dir, "alias"), "dir");
  const folders = { original: join(dir, "sub/real"), joined: join(dir, "real") };
  for (const [name, path] of Object.entries(folders)) {
    if (which !== "both" && name !== which) continue;
    mkdirSync(path);
    writeFileSync(join(path, name), name);
  }
  reply = { status: 200, body: "new file", files: ["note"] };
  const dest = dir + "/alias/../real";
  const result = await failure("file", "sync", "a", dest, "--delete", "--json");
  expect(result.error).toContain(dest);
  expect(result.error).toContain("give the folder directly");
  expect(requests).toEqual([]);
  for (const [name, path] of Object.entries(folders)) {
    if (which !== "both" && name !== which) expect(lstatSync(path, { throwIfNoEntry: false })).toBeUndefined();
    else expect(readdirSync(path)).toEqual([name]);
  }
});

test.each([200, 404])("sync rejects an empty destination but accepts a dot with HTTP %i", { timeout: 60_000 }, async status => {
  const cwd = mkdtempSync(join(configDir, "cwd-"));
  writeFileSync(join(cwd, "extra"), "keep");
  reply = { status, body: "new file", files: ["note"] };
  const env = { ...process.env, REEARTH_SERVE_CONFIG_DIR: configDir, REEARTH_SERVE_ENDPOINT: origin };
  const run = (dest: string) => new Promise<{ code: unknown; stdout: string; stderr: string }>(done => {
    const args = ["--import", join(process.cwd(), "node_modules/tsx/dist/loader.mjs"), join(process.cwd(), "cli/index.ts")];
    execFile(process.execPath, [...args, "--json", "file", "sync", "a", dest, "--delete"], { cwd, env },
      (error, stdout, stderr) => done({ code: error?.code ?? 0, stdout, stderr }));
  });
  const denied = await run("");
  expect(denied).toMatchObject({ code: 1, stderr: "" });
  expect(JSON.parse(denied.stdout)).toMatchObject({ ok: false, error: expect.stringMatching(/"".*give the folder directly/) });
  expect(requests).toEqual([]);
  expect(readdirSync(cwd)).toEqual(["extra"]);
  expect((await run(".")).code).toBe(0);
  expect(readdirSync(cwd)).toEqual(status === 200 ? ["note"] : []);
});

test.each([
  ["sync", "../note"], ["sync --delete", ".."], ["sync --delete", "/note"], ["sync", ""], ["cp -r", "../note"], ["cp -r -f", "sub/../../note"],
])("%s refuses a list that names %j before it changes anything", { timeout: 60_000 }, async (command, name) => {
  reply = { status: 200, body: "new text", files: ["good", name] };
  const dest = join(configDir, "dest");
  mkdirSync(dest);
  const kept = [join(configDir, "note"), join(dest, "extra")];
  for (const path of kept) writeFileSync(path, "old");
  const [verb, ...flags] = command.split(" ");
  const error = `The file list names ${JSON.stringify(name)}, which is not a file inside the destination folder. Nothing was changed.`;

  expect(await cli("file", verb, "a", dest, ...flags)).toEqual({ code: 1, stdout: "", stderr: `Error: ${error}\n` });
  const { code, stdout } = await cli("--json", "file", verb, "a", dest, ...flags);
  expect(code).toBe(1);
  expect(JSON.parse(stdout)).toEqual({ ok: false, error });

  expect(requests).toEqual(Array(2).fill("GET /api/v1/assets/a/files"));
  for (const path of kept) expect(readFileSync(path, "utf8")).toBe("old");
  expect(readdirSync(dest)).toEqual(["extra"]);
});

test("a refused list creates no folder and prints the name without control characters", { timeout: 60_000 }, async () => {
  reply = { status: 200, body: "new text", files: ["good", "../\u001b[2J\u009b\nnote"] };
  const { code, stderr } = await cli("file", "sync", "a", join(configDir, "dest"));
  expect(code).toBe(1);
  expect(stderr).toContain('"../\\u001b[2J \\nnote"');
  expect(stderr).toMatch(/^[^\p{Cc}]*\n$/u);
  expect(readdirSync(configDir)).not.toContain("dest");
});

test("cp -r checks the path that is left after the prefix", { timeout: 60_000 }, async () => {
  reply = { status: 200, body: "new text", files: ["tiles/a..b", "tiles/.../note"], prefix: "tiles/" };
  const dest = join(configDir, "dest");
  expect((await cli("file", "cp", "-r", "a:tiles/", dest)).code).toBe(0);
  expect(readFileSync(join(dest, "a..b"), "utf8")).toBe("new text");
  expect(readFileSync(join(dest, ".../note"), "utf8")).toBe("new text");

  for (const name of ["tiles/../note", "tiles///note", "tiles/"]) {
    reply.files = ["tiles/good", name];
    requests = [];
    const { code, stderr } = await cli("file", "cp", "-r", "a:tiles/", dest);
    expect(code).toBe(1);
    expect(stderr).toContain(JSON.stringify(name));
    expect(requests).toEqual(["GET /api/v1/assets/a/files?prefix=tiles%2F"]);
  }
  expect(readdirSync(dest).sort()).toEqual(["...", "a..b"]);
});

test("list commands send page parameters unchanged and show the server's explanation", { timeout: 60_000 }, async () => {
  reply = { status: 400, body: JSON.stringify({
    code: "invalid_request", detail: "Request validation failed.",
    errors: [{ field: "limit", detail: "Choose a page size." }],
  }) };
  const result = await cli("asset", "list", "--limit", "05", "--cursor", "");
  expect(result.stderr).toContain("limit: Choose a page size.");
  await cli("asset", "versions", "a", "--cursor", "");
  await cli("asset", "version", "list", "a", "--cursor", "");
  await cli("job", "list", "--cursor", "");
  await cli("webhook", "deliveries", "w", "--project", "p");
  expect(requests).toEqual([
    "GET /api/v1/assets?limit=05&cursor=",
    "GET /api/v1/assets/a/versions?limit=20&cursor=",
    "GET /api/v1/assets/a/versions?limit=20&cursor=",
    "GET /api/v1/jobs?limit=20&cursor=",
    "GET /api/v1/projects/p/webhooks/w/deliveries?limit=20",
  ]);
});

test("project list prints all pages together and accepts a single page", { timeout: 60_000 }, async () => {
  const projects = Array.from({ length: 205 }, (_, i) => ({ id: String(205 - i), name: "P", createdAt: 1 }));
  const cursor = "+/8=";
  const first = { status: 200, body: JSON.stringify({ projects: projects.slice(0, 200), cursor }) };
  const last = { status: 200, body: JSON.stringify({ projects: projects.slice(200) }) };
  pages = [first, last];
  const result = await cli("project", "list", "--json");
  expect(result.code).toBe(0);
  expect(requests).toEqual(["GET /api/v1/projects", "GET /api/v1/projects?cursor=%2B%2F8%3D"]);
  expect(JSON.parse(result.stdout)).toEqual({ projects });

  requests = [];
  expect((await cli("project", "list")).stdout).toBe(projects.map(p => p.id + "  P\n").join(""));
  requests = [];
  pages = [last];
  expect((await cli("project", "list")).stdout).toBe("5  P\n4  P\n3  P\n2  P\n1  P\n");
  expect(requests).toEqual(["GET /api/v1/projects"]);
  requests = [];
  pages = [{ status: 200, body: JSON.stringify({ projects: [] }) }];
  expect(JSON.parse((await cli("project", "list", "--json")).stdout)).toEqual({ projects: [] });
});

test("project list reports a later error without printing a partial list", { timeout: 60_000 }, async () => {
  pages = [
    { status: 200, body: JSON.stringify({ projects: [{ id: "p", name: "P" }], cursor: "" }) },
    { status: 503, body: JSON.stringify({ error: "Unavailable" }) },
  ];
  expect(await cli("project", "list")).toEqual({ code: 1, stdout: "", stderr: "Error: 503: Unavailable\n" });
  requests = [];
  expect(await failure("project", "list", "--json")).toEqual({ ok: false, error: "503: Unavailable", status: 503 });
});

test("project list stops if a server ignores the cursor and returns the first page again", { timeout: 60_000 }, async () => {
  const projects = [{ id: "p", name: "P" }];
  pages = [
    { status: 200, body: JSON.stringify({ projects, cursor: "next" }) },
    { status: 200, body: JSON.stringify({ projects }) },
  ];
  expect(await cli("project", "list")).toEqual({ code: 1, stdout: "", stderr: expect.stringMatching(/try again/i) });
  expect(requests).toEqual(["GET /api/v1/projects", "GET /api/v1/projects?cursor=next"]);
  requests = [];
  expect(await failure("project", "list", "--json")).toEqual({ ok: false, error: expect.stringMatching(/try again/i) });
});

test("project list stops at the first empty page in a cursor cycle", { timeout: 60_000 }, async () => {
  pages = ["a", "b", "a"].map(cursor => ({ status: 200, body: JSON.stringify({ projects: [], cursor }) }));
  expect(await failure("project", "list", "--json")).toEqual({ ok: false, error: expect.stringMatching(/try again/i) });
  expect(requests).toHaveLength(1);
});

test("workspace member list prints every page together and accepts a single page", { timeout: 60_000 }, async () => {
  writeFileSync(join(configDir, "config.json"), JSON.stringify({ defaultWorkspace: "w" }));
  const members = Array.from({ length: 205 }, (_, i) => ({ userId: String(i), role: "viewer", createdAt: 1 }));
  pages = [
    { status: 200, body: JSON.stringify({ members: members.slice(0, 200), cursor: "+/8=" }) },
    { status: 200, body: JSON.stringify({ members: members.slice(200) }) },
  ];
  const result = await cli("workspace", "member", "list", "--json");
  expect(result.code).toBe(0);
  expect(requests).toEqual(["GET /api/v1/workspaces/w/members", "GET /api/v1/workspaces/w/members?cursor=%2B%2F8%3D"]);
  expect(JSON.parse(result.stdout)).toEqual({ members });
  requests = [];
  expect((await cli("workspace", "member", "list")).stdout).toBe(
    members.map(m => m.userId + "  viewer  (joined 1970-01-01T00:00:00.001Z)\n").join(""));
  requests = [];
  pages = [{ status: 200, body: JSON.stringify({ members }) }];
  expect(JSON.parse((await cli("workspace", "member", "list", "--json")).stdout)).toEqual({ members });
  expect(requests).toHaveLength(1);
});

test("workspace member list rejects a nonadjacent repeat even if the role changed", { timeout: 60_000 }, async () => {
  writeFileSync(join(configDir, "config.json"), JSON.stringify({ defaultWorkspace: "w" }));
  pages = [
    { status: 200, body: JSON.stringify({ members: [{ userId: "a", role: "viewer" }, { userId: "b", role: "viewer" }], cursor: "next" }) },
    { status: 200, body: JSON.stringify({ members: [{ userId: "a", role: "editor" }] }) },
  ];
  expect(await cli("workspace", "member", "list")).toEqual({
    code: 1, stdout: "", stderr: "Error: The server listed a member twice. Try again.\n",
  });
});

test("asset update clears selected fields and distinguishes empty values", { timeout: 60_000 }, async () => {
  const bodies = capturePatches();
  reply = { status: 200, body: '{"asset":{},"version":{}}' };
  const update = (...args: string[]) => cli("asset", "update", "a", "--json", ...args);
  expect((await update("--clear-description", "--user-meta", "null", "--clear-expiry")).code).toBe(0);
  expect((await update("--description", "", "--user-meta", "{}")).code).toBe(0);
  expect((await update("--clear-expiry")).code).toBe(0);
  expect((await cli("asset", "version", "update", "a", "v", "--user-meta", "null", "--json")).code).toBe(0);
  expect((await update("--description", "keep", "--clear-description")).code).toBe(1);
  expect(bodies).toEqual([
    { description: null, userMeta: null, expiresAt: null }, { description: "", userMeta: {} },
    { expiresAt: null }, { userMeta: null },
  ]);
});
