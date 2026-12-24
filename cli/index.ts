import { Command } from "commander";
import { PATHS } from "../shared/paths";
import type { AssetMetadata, AssetVersion, CreateSignedUrlBody, Job, SignedUrl } from "../shared/api";
import { apiGet, apiPost, apiPatch, apiPut, apiDelete, output, formatAsset, formatJob, formatVersion, formatBytes, parseDuration, parseOnOff, promptPasswordTwice } from "./helpers";
import { doUpload } from "./upload";
import { registerFileCommands } from "./file";
import { registerHostCommands } from "./host";
import { login, logout, whoami, type LoginFlags } from "./auth";
import { setConfigValue, SETTABLE_KEYS } from "./config";
import { registerProjectCommands } from "./project";
import { registerWorkspaceCommands } from "./workspace";

const DEFAULT_ENDPOINT = process.env.REEARTH_SERVE_ENDPOINT || "http://localhost:8787";

// --- Program ---

const program = new Command()
  .name("reearth-serve")
  .description("Re:Earth Serve CLI — spatial data delivery")
  .version("0.1.0")
  .option("--endpoint <url>", "Server endpoint", DEFAULT_ENDPOINT)
  .option("--json", "Output JSON", false);

/**
 * `upload <path>`, and its `asset create` alias (ADR-013 C2).
 *
 * Registered twice from one place so the two never drift: an alias that quietly
 * lacks `--site` is worse than no alias.
 */
function registerUploadCommand(parent: Command, name: string, description: string) {
  parent
    .command(name)
    .description(description)
    .argument("<path>", "File to upload, or a directory to zip and upload as a site")
    .option("--direct", "Force direct upload (skip presigned URL)")
    .option("--no-extract", "Skip automatic archive extraction")
    .option("--site", "Turn on the SPA fallback: unknown routes serve index.html (ADR-013 C1)")
    .option("--name <slug>", "Claim a named site host for the upload, e.g. flood-map")
    .option("--password", "Password-protect the site (prompts; never pass it on the command line)")
    .action(async (
      path: string,
      cmdOpts: { direct?: boolean; extract?: boolean; site?: boolean; name?: string; password?: boolean | string },
    ) => {
      const globalOpts = program.opts<{ endpoint: string; json: boolean }>();
      if (typeof cmdOpts.password === "string") {
        console.error(
          "Error: --password takes no value. A password on the command line is visible in `ps`, " +
          "in shell history and in CI logs; pass --password on its own and type it at the prompt.",
        );
        process.exit(1);
      }
      await doUpload(path, {
        endpoint: globalOpts.endpoint,
        direct: !!cmdOpts.direct,
        json: globalOpts.json,
        skipExtraction: cmdOpts.extract === false,
        site: !!cmdOpts.site,
        name: cmdOpts.name,
        password: !!cmdOpts.password,
      });
    });
}

// upload (shortcut)
registerUploadCommand(program, "upload", "Upload a file, or zip a directory and upload it as a site");

// asset
const asset = program
  .command("asset")
  .description("Manage assets");

registerUploadCommand(asset, "create", "Upload a file or directory (alias for upload)");

asset
  .command("list")
  .description("List assets")
  .option("--limit <n>", "Max items per page", "20")
  .option("--cursor <cursor>", "Pagination cursor")
  .action(async (cmdOpts: { limit: string; cursor?: string }) => {
    const opts = program.opts<{ endpoint: string; json: boolean }>();
    const params = new URLSearchParams();
    params.set("limit", cmdOpts.limit);
    if (cmdOpts.cursor) params.set("cursor", cmdOpts.cursor);
    const data = await apiGet<{ assets: AssetMetadata[]; cursor?: string }>(opts.endpoint, `${PATHS.assets}?${params}`);
    if (opts.json) {
      output(data, true);
    } else {
      if (data.assets.length === 0) {
        console.log("No assets");
        return;
      }
      for (const a of data.assets) {
        const status = a.status ? ` [${a.status}]` : "";
        console.log(`${a.id}  ${a.filename}  ${formatBytes(a.size)}${status}`);
      }
      if (data.cursor) {
        console.log(`\nNext page: --cursor ${data.cursor}`);
      }
    }
  });

asset
  .command("show")
  .description("Show asset metadata")
  .argument("<id>", "Asset ID")
  .action(async (id: string) => {
    const opts = program.opts<{ endpoint: string; json: boolean }>();
    const data = await apiGet<{ asset: AssetMetadata }>(opts.endpoint, PATHS.asset(id));
    if (opts.json) {
      output(data, true);
    } else {
      console.log(formatAsset(data.asset));
    }
  });

asset
  .command("delete")
  .description("Delete an asset")
  .argument("<id>", "Asset ID")
  .action(async (id: string) => {
    const opts = program.opts<{ endpoint: string; json: boolean }>();
    await apiDelete(opts.endpoint, PATHS.asset(id));
    if (opts.json) {
      output({ ok: true }, true);
    } else {
      console.log(`Deleted: ${id}`);
    }
  });

asset
  .command("extract")
  .description("Start archive extraction")
  .argument("<id>", "Asset ID")
  .action(async (id: string) => {
    const opts = program.opts<{ endpoint: string; json: boolean }>();
    const data = await apiPost<{ job: Job }>(opts.endpoint, PATHS.assetExtract(id));
    if (opts.json) {
      output(data, true);
    } else {
      console.log(formatJob(data.job));
    }
  });

asset
  .command("upload")
  .description("Upload a new version to an existing asset")
  .argument("<id>", "Asset ID")
  .argument("<file>", "File to upload")
  .option("--no-extract", "Skip automatic archive extraction")
  .action(async (id: string, file: string, cmdOpts: { extract?: boolean }) => {
    const { readFileSync, statSync } = await import("node:fs");
    const { basename } = await import("node:path");
    const { gzipSync } = await import("node:zlib");
    const { lookup } = await import("./mime");
    const { commonHeaders } = await import("./helpers");
    const { isCompressiblePath } = await import("@reearth/compressible");

    const opts = program.opts<{ endpoint: string; json: boolean }>();

    try { statSync(file); } catch { console.error(`Error: File not found: ${file}`); process.exit(1); }

    const fileName = basename(file);
    const fileData = new Uint8Array(readFileSync(file));
    const contentType = lookup(fileName);

    const compress = fileData.byteLength >= 1024 && isCompressiblePath(fileName);
    const uploadData = compress ? new Uint8Array(gzipSync(fileData)) : fileData;

    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Content-Length": String(uploadData.byteLength),
      "X-Filename": fileName,
      ...(await commonHeaders()),
    };
    if (compress) {
      headers["Content-Encoding"] = "gzip";
      headers["X-Original-Size"] = String(fileData.byteLength);
    }
    if (cmdOpts.extract === false) {
      headers["X-Skip-Extraction"] = "true";
    }

    const res = await fetch(`${opts.endpoint}${PATHS.assetUpload(id)}`, {
      method: "POST",
      headers,
      body: uploadData as BodyInit,
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Upload failed (${res.status}): ${body}`);
    }
    const data = await res.json() as { version: AssetVersion; url: string };

    if (opts.json) {
      output(data, true);
    } else {
      console.log(`Version ${data.version.version} created: ${data.version.id}`);
      console.log(data.url);
    }
  });

asset
  .command("update")
  .description("Update asset metadata")
  .argument("<id>", "Asset ID")
  .option("--description <text>", "Description")
  .option("--user-meta <json>", "User metadata (JSON)")
  .option("--spa <on|off>", "SPA fallback: serve the site's index.html for unknown routes (ADR-013 C1)")
  .action(async (id: string, cmdOpts: { description?: string; userMeta?: string; spa?: string }) => {
    const opts = program.opts<{ endpoint: string; json: boolean }>();
    const body: Record<string, unknown> = {};
    if (cmdOpts.description !== undefined) body.description = cmdOpts.description;
    if (cmdOpts.userMeta !== undefined) body.userMeta = JSON.parse(cmdOpts.userMeta);
    if (cmdOpts.spa !== undefined) body.spa = parseOnOff(cmdOpts.spa, "--spa");
    const data = await apiPatch<{ asset: AssetMetadata }>(opts.endpoint, PATHS.asset(id), body);
    if (opts.json) {
      output(data, true);
    } else {
      console.log(formatAsset(data.asset));
    }
  });

/**
 * `asset protect <id> --password | --restricted | --off` (ADR-013 B7,
 * ADR-014 §6).
 *
 * The password is only ever read from a prompt, twice, without echo. Not from
 * an argument: a command line is visible in `ps`, in shell history and in CI
 * logs. `--password` therefore takes no value, and a value passed anyway is
 * refused rather than silently used.
 */
asset
  .command("protect")
  .description("Password-protect a site (archive) asset, restrict an asset to project members, or remove the protection")
  .argument("<id>", "Asset ID")
  .option("--password", "Prompt for a new password (never pass it on the command line)")
  .option("--restricted", "Only project members who send their login token may read the files")
  .option("--off", "Remove the protection: the asset becomes public again")
  .action(async (id: string, cmdOpts: { password?: boolean | string; restricted?: boolean; off?: boolean }) => {
    const opts = program.opts<{ endpoint: string; json: boolean }>();

    if (typeof cmdOpts.password === "string") {
      console.error(
        "Error: --password takes no value. A password on the command line is visible in `ps`, " +
        "in shell history and in CI logs; run `asset protect <id> --password` and type it at the prompt.",
      );
      process.exit(1);
    }
    if ([cmdOpts.password, cmdOpts.restricted, cmdOpts.off].filter(Boolean).length !== 1) {
      console.error("Error: pass exactly one of --password, --restricted or --off");
      process.exit(1);
    }

    const body = cmdOpts.off
      ? { access: "public" as const }
      : cmdOpts.restricted
        ? { access: "restricted" as const }
        : { access: "password" as const, password: await promptPasswordTwice() };

    const data = await apiPatch<{ asset: AssetMetadata }>(opts.endpoint, PATHS.asset(id), body);
    if (opts.json) {
      output(data, true);
    } else if (cmdOpts.off) {
      console.log("Protection removed: the asset is public again.");
    } else if (cmdOpts.restricted) {
      console.log("Restricted. Project members read it with their login token; everyone else gets 401 or 404.");
    } else {
      console.log("Protected. Visitors now get a password page; tools can send HTTP Basic.");
      console.log("Changing the password signs every existing visitor out.");
    }
  });

/**
 * `asset sign <id> [prefix]` (ADR-014 §6): mint a delivery token for a
 * restricted asset. The pin is `--version-id`, because the program's own
 * `--version` is parsed anywhere on the command line and would print the CLI
 * version instead.
 */
asset
  .command("sign")
  .description("Mint a delivery token that reads the asset's files under a prefix without logging in")
  .argument("<id>", "Asset ID or version ID")
  .argument("[prefix]", "Path inside the asset the token covers (default: the whole asset)")
  .option("--expires <duration>", "Token lifetime: seconds, or a number with s, m, h or d (default: 1h, at most 7d)")
  .option("--version-id <versionId>", "Pin the token to this version")
  .action(async (id: string, prefix: string | undefined, cmdOpts: { expires?: string; versionId?: string }) => {
    const opts = program.opts<{ endpoint: string; json: boolean }>();
    const body: CreateSignedUrlBody = {};
    if (cmdOpts.expires !== undefined) body.expiresIn = parseDuration(cmdOpts.expires, "--expires");
    if (prefix !== undefined) body.prefix = prefix;
    if (cmdOpts.versionId !== undefined) body.versionId = cmdOpts.versionId;
    const data = await apiPost<SignedUrl>(opts.endpoint, PATHS.assetSignedUrls(id), body);
    if (opts.json) {
      output(data, true);
    } else {
      console.log(`Token:      ${data.token}`);
      console.log(`Expires at: ${new Date(data.expiresAt).toISOString()}`);
      console.log(`URL:        ${data.urlTemplate}`);
      console.log("Replace {path} with a path inside the asset, or send the token as the X-Serve-Token header.");
    }
  });

asset
  .command("versions")
  .description("List versions of an asset")
  .argument("<id>", "Asset ID")
  .option("--limit <n>", "Max items per page", "20")
  .option("--cursor <cursor>", "Pagination cursor")
  .action(async (id: string, cmdOpts: { limit: string; cursor?: string }) => {
    const opts = program.opts<{ endpoint: string; json: boolean }>();
    const params = new URLSearchParams();
    params.set("limit", cmdOpts.limit);
    if (cmdOpts.cursor) params.set("cursor", cmdOpts.cursor);
    const data = await apiGet<{ versions: AssetVersion[]; cursor?: string }>(opts.endpoint, `${PATHS.assetVersions(id)}?${params}`);
    if (opts.json) {
      output(data, true);
    } else {
      if (data.versions.length === 0) {
        console.log("No versions");
        return;
      }
      for (const v of data.versions) {
        const status = v.status ? ` [${v.status}]` : "";
        console.log(`v${v.version}  ${v.id}  ${v.filename}  ${formatBytes(v.size)}${status}`);
      }
      if (data.cursor) {
        console.log(`\nNext page: --cursor ${data.cursor}`);
      }
    }
  });

// version subcommand
const version = asset
  .command("version")
  .description("Manage asset versions");

version
  .command("list")
  .description("List versions of an asset")
  .argument("<assetId>", "Asset ID")
  .option("--limit <n>", "Max items per page", "20")
  .option("--cursor <cursor>", "Pagination cursor")
  .action(async (assetId: string, cmdOpts: { limit: string; cursor?: string }) => {
    const opts = program.opts<{ endpoint: string; json: boolean }>();
    const params = new URLSearchParams();
    params.set("limit", cmdOpts.limit);
    if (cmdOpts.cursor) params.set("cursor", cmdOpts.cursor);
    const data = await apiGet<{ versions: AssetVersion[]; cursor?: string }>(opts.endpoint, `${PATHS.assetVersions(assetId)}?${params}`);
    if (opts.json) {
      output(data, true);
    } else {
      if (data.versions.length === 0) {
        console.log("No versions");
        return;
      }
      for (const v of data.versions) {
        const status = v.status ? ` [${v.status}]` : "";
        console.log(`v${v.version}  ${v.id}  ${v.filename}  ${formatBytes(v.size)}${status}`);
      }
      if (data.cursor) {
        console.log(`\nNext page: --cursor ${data.cursor}`);
      }
    }
  });

version
  .command("show")
  .description("Show version details")
  .argument("<assetId>", "Asset ID")
  .argument("<versionId>", "Version ID")
  .action(async (assetId: string, versionId: string) => {
    const opts = program.opts<{ endpoint: string; json: boolean }>();
    const data = await apiGet<{ version: AssetVersion }>(opts.endpoint, PATHS.assetVersion(assetId, versionId));
    if (opts.json) {
      output(data, true);
    } else {
      console.log(formatVersion(data.version));
    }
  });

version
  .command("delete")
  .description("Delete a specific version")
  .argument("<assetId>", "Asset ID")
  .argument("<versionId>", "Version ID")
  .action(async (assetId: string, versionId: string) => {
    const opts = program.opts<{ endpoint: string; json: boolean }>();
    await apiDelete(opts.endpoint, PATHS.assetVersion(assetId, versionId));
    if (opts.json) {
      output({ ok: true }, true);
    } else {
      console.log(`Deleted version: ${versionId}`);
    }
  });

version
  .command("update")
  .description("Update version metadata")
  .argument("<assetId>", "Asset ID")
  .argument("<versionId>", "Version ID")
  .option("--user-meta <json>", "User metadata (JSON)")
  .action(async (assetId: string, versionId: string, cmdOpts: { userMeta?: string }) => {
    const opts = program.opts<{ endpoint: string; json: boolean }>();
    const body: Record<string, unknown> = {};
    if (cmdOpts.userMeta !== undefined) body.userMeta = JSON.parse(cmdOpts.userMeta);
    const data = await apiPatch<{ version: AssetVersion }>(opts.endpoint, PATHS.assetVersion(assetId, versionId), body);
    if (opts.json) {
      output(data, true);
    } else {
      console.log(formatVersion(data.version));
    }
  });

// host subcommand (ADR-013 B2/B3)
registerHostCommands(program, asset);

asset
  .command("set-version")
  .description("Set active version for an asset")
  .argument("<id>", "Asset ID")
  .option("--vid <versionId>", "Version ID to set as active")
  .option("--latest", "Reset to latest version")
  .action(async (id: string, cmdOpts: { vid?: string; latest?: boolean }) => {
    const opts = program.opts<{ endpoint: string; json: boolean }>();
    const versionId = cmdOpts.latest ? null : (cmdOpts.vid ?? null);
    const data = await apiPut<{ asset: AssetMetadata }>(opts.endpoint, PATHS.assetActiveVersion(id), { versionId });
    if (opts.json) {
      output(data, true);
    } else {
      const active = data.asset.activeVersionId ?? "latest";
      console.log(`Active version: ${active}`);
    }
  });

// job
const job = program
  .command("job")
  .description("Manage jobs");

job
  .command("list")
  .description("List jobs")
  .option("--limit <n>", "Max items per page", "20")
  .option("--cursor <cursor>", "Pagination cursor")
  .action(async (cmdOpts: { limit: string; cursor?: string }) => {
    const opts = program.opts<{ endpoint: string; json: boolean }>();
    const params = new URLSearchParams();
    params.set("limit", cmdOpts.limit);
    if (cmdOpts.cursor) params.set("cursor", cmdOpts.cursor);
    const data = await apiGet<{ jobs: Job[]; cursor?: string }>(opts.endpoint, `${PATHS.jobs}?${params}`);
    if (opts.json) {
      output(data, true);
    } else {
      if (data.jobs.length === 0) {
        console.log("No jobs");
        return;
      }
      for (const j of data.jobs) {
        const updated = new Date(j.updatedAt).toISOString().replace("T", " ").slice(0, 19);
        console.log(`${j.id}  ${j.status.padEnd(10)}  ${j.type}  ${updated}`);
      }
      if (data.cursor) {
        console.log(`\nNext page: --cursor ${data.cursor}`);
      }
    }
  });

job
  .command("show")
  .description("Show job status")
  .argument("<id>", "Job ID")
  .action(async (id: string) => {
    const opts = program.opts<{ endpoint: string; json: boolean }>();
    const data = await apiGet<Job>(opts.endpoint, PATHS.job(id));
    if (opts.json) {
      output(data, true);
    } else {
      console.log(formatJob(data));
    }
  });

job
  .command("retry")
  .description("Retry a failed job")
  .argument("<id>", "Job ID")
  .action(async (id: string) => {
    const opts = program.opts<{ endpoint: string; json: boolean }>();
    const data = await apiPost<Job>(opts.endpoint, PATHS.jobRetry(id));
    if (opts.json) {
      output(data, true);
    } else {
      console.log(formatJob(data));
    }
  });

// file
const file = program
  .command("file")
  .description("Manage asset files");

registerFileCommands(program, file);

// project
const project = program
  .command("project")
  .description("Manage projects");

registerProjectCommands(program, project);

// workspace
const workspace = program
  .command("workspace")
  .description("Manage workspaces");

registerWorkspaceCommands(program, workspace);

// login
program
  .command("login")
  .description("Log in via OAuth2 (opens browser)")
  .option("--issuer <url>", "OIDC issuer URL")
  .option("--client-id <id>", "OAuth2 client ID")
  .option("--audience <value>", "API audience to request, the server's OIDC_AUDIENCE")
  .action(async (cmdOpts: LoginFlags) => {
    try {
      await login(cmdOpts);
    } catch (e) {
      console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    }
  });

// config
program
  .command("config")
  .description("Manage CLI settings")
  .command("set")
  .description("Save a setting; an empty value removes it")
  .argument("<key>", SETTABLE_KEYS.join(", "))
  .argument("<value>", "Value to save")
  .action((key: string, value: string) => {
    try {
      setConfigValue(key, value);
    } catch (e) {
      console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    }
  });

// logout
program
  .command("logout")
  .description("Clear stored credentials")
  .action(() => {
    logout();
  });

// whoami
program
  .command("whoami")
  .description("Show current user info")
  .action(() => {
    const opts = program.opts<{ json: boolean }>();
    whoami(opts.json);
  });

// health
program
  .command("health")
  .description("Check server health")
  .action(async () => {
    const opts = program.opts<{ endpoint: string; json: boolean }>();
    const data = await apiGet<{ ok: boolean; anonymousUploadEnabled?: boolean }>(opts.endpoint, PATHS.health);
    if (opts.json) {
      output(data, true);
    } else {
      console.log(data.ok ? "OK" : "UNHEALTHY");
      if (data.anonymousUploadEnabled === false) {
        console.log("Anonymous upload: disabled (login required)");
      }
    }
  });

program.parse();
