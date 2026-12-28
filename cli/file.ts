import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Command } from "commander";
import { PATHS } from "../shared/paths";
import type { AssetMetadata } from "../shared/api";
import type { ThumbnailRequestResponse } from "../shared/openapi";
import {
  apiGet,
  apiPost,
  basicAuthHeader,
  CliError,
  collectFiles,
  DownloadFailed,
  downloadAuth,
  downloadFile,
  extraLocalFiles,
  formatBytes,
  output,
  parseSrc,
  resolveSitePassword,
  SITE_PASSWORD_ENV,
  streamNdjson,
  targetId,
  unservable,
  unservableSummary,
} from "./helpers";
import { requireNamesInside } from "./listed-names";
import { isUnchanged } from "./sync-compare";

/**
 * `--password` on the download commands (ADR-013 B7).
 *
 * A protected asset answers `401` to an unauthenticated fetch of its files;
 * the CLI sends `Authorization: Basic`, which is the proof a tool uses, and
 * without a password `cp` and `sync` send the login token instead. The
 * flag takes no value — it prompts — and `REEARTH_SERVE_SITE_PASSWORD` is the
 * non-interactive route.
 */
type PasswordOpt = { password?: boolean };

const PASSWORD_FLAG_HELP =
  `Prompt for the site password of a protected asset (or set ${SITE_PASSWORD_ENV})`;

function parseConcurrency(value: string): number {
  const count = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(count) || count < 1) {
    throw new Error("--concurrency takes a whole number of 1 or more");
  }
  return count;
}

export function registerFileCommands(program: Command, file: Command) {
  file
    .command("ls")
    .description("List files in an asset")
    .argument("<asset-id>", "Asset ID")
    .argument("[prefix]", "Filter by path prefix")
    .option("-l, --long", "Show detailed output")
    .option("--password", PASSWORD_FLAG_HELP)
    .action(async (assetId: string, prefix: string | undefined, cmdOpts: { long?: boolean } & PasswordOpt) => {
      const opts = program.opts<{ endpoint: string; json: boolean }>();
      // The listing itself is a management-API call and uses the caller's own
      // credentials; the header only matters where the endpoint is reached
      // without a login.
      const auth = basicAuthHeader(await resolveSitePassword(cmdOpts.password));
      let count = 0;

      if (opts.json) {
        for await (const entry of streamNdjson(opts.endpoint, PATHS.assetFiles(assetId, prefix), auth)) {
          console.log(JSON.stringify(entry));
          count++;
        }
      } else {
        if (cmdOpts.long) {
          const files = await collectFiles(opts.endpoint, PATHS.assetFiles(assetId, prefix), auth);
          if (files.length === 0) {
            console.log("No files (extraction may be in progress)");
            return;
          }
          const maxSize = Math.max(...files.map((f) => formatBytes(f.size).length));
          for (const f of files) {
            const size = formatBytes(f.size).padStart(maxSize);
            console.log(`${size}  ${f.contentType.padEnd(30)}  ${f.path}`);
          }
          const totalSize = files.reduce((s, f) => s + f.size, 0);
          console.log(`\n${files.length} file(s), ${formatBytes(totalSize)} total`);
          return;
        }
        for await (const entry of streamNdjson(opts.endpoint, PATHS.assetFiles(assetId, prefix), auth)) {
          console.log(entry.path);
          count++;
        }
        if (count === 0) {
          console.log("No files (extraction may be in progress)");
        }
      }
    });

  file
    .command("cp")
    .description("Download file(s) from an asset")
    .argument("<src>", "Source: <asset-id>:<path> or <asset-id>")
    .argument("<dest>", "Local destination path or directory (with -r)")
    .option("-r, --recursive", "Recursively download all files under the given prefix")
    .option("-f, --force", "Overwrite existing local files")
    .option("-c, --concurrency <n>", "Max concurrent downloads (with -r)", parseConcurrency, 4)
    .option("--password", PASSWORD_FLAG_HELP)
    .action(async (src: string, dest: string, cmdOpts: { recursive?: boolean; force?: boolean; concurrency: number } & PasswordOpt) => {
      const opts = program.opts<{ endpoint: string; json: boolean }>();
      const { assetId, filePath } = parseSrc(src);
      const force = !!cmdOpts.force;
      const auth = downloadAuth(await resolveSitePassword(cmdOpts.password));

      if (cmdOpts.recursive) {
        const prefix = filePath || undefined;
        const files = await collectFiles(opts.endpoint, PATHS.assetFiles(assetId, prefix), await auth());
        if (files.length === 0) {
          if (opts.json) {
            output({ ok: true, count: 0, skipped: 0 }, true);
          } else {
            console.log("No files to download");
          }
          return;
        }

        const localName = (path: string) =>
          prefix ? path.slice(prefix.length).replace(/^\//, "") || path.split("/").pop()! : path;
        requireNamesInside(dest, files, localName);

        let downloaded = 0;
        let skipped = 0;
        const refused = { unavailable: 0, undecodable: 0 };
        const queue = [...files];

        async function worker() {
          while (queue.length > 0) {
            const entry = queue.shift()!;
            const localPath = join(dest, localName(entry.path));
            const url = `${opts.endpoint}${PATHS.file(assetId, entry.path)}`;
            try {
              if (await downloadFile(url, localPath, force, await auth())) downloaded++;
              else skipped++;
            } catch (err) {
              const kind = unservable(err);
              if (!kind) throw err;
              refused[kind]++;
            }
            if (!opts.json) {
              process.stdout.write(`\r  ${downloaded + skipped + refused.unavailable + refused.undecodable}/${files.length}`);
            }
          }
        }

        const workers = Array.from({ length: Math.min(cmdOpts.concurrency, files.length) }, () => worker());
        await Promise.all(workers);

        if (opts.json) {
          output({ ok: true, count: downloaded, skipped, ...refused, dest }, true);
        } else {
          const notes = [...(skipped > 0 ? [`${skipped} skipped, use -f to overwrite`] : []), ...unservableSummary(refused)];
          console.log(`\nDone: ${downloaded} file(s) downloaded to ${dest}${notes.length > 0 ? ` (${notes.join(", ")})` : ""}`);
        }
        return;
      }

      // Single file download
      let downloadPath = filePath;
      if (!downloadPath) {
        const data = await apiGet<{ asset: AssetMetadata }>(opts.endpoint, PATHS.asset(assetId));
        downloadPath = (data.asset.currentVersion ?? data.asset).filename;
      }

      if (!force && existsSync(dest)) {
        throw new Error(`${dest} already exists (use -f to overwrite)`);
      }

      const url = `${opts.endpoint}${PATHS.file(assetId, downloadPath)}`;
      await downloadFile(url, dest, true, await auth());

      if (opts.json) {
        output({ ok: true, src, dest }, true);
      } else {
        console.log(`Downloaded: ${dest}`);
      }
    });

  file
    .command("thumb")
    .description("Fetch a thumbnail for an image asset, or generate its thumbnails again")
    .argument("<asset-id>", "Asset ID (or version ID)")
    .option("-s, --size <size>", "Thumbnail size: xs | sm | md | lg", "md")
    .option("-o, --output <path>", "Write to this local path (default: <id>_<size>.webp)")
    .option("-u, --url", "Print the thumbnail URL instead of downloading")
    .option("-f, --force", "Overwrite existing local file")
    .option("--regenerate", "Generate all sizes again instead of downloading one (asset ID only)")
    .option("--version-id <versionId>", "With --regenerate: this version instead of the active one")
    .action(async (assetId: string, cmdOpts: { size: string; output?: string; url?: boolean; force?: boolean; regenerate?: boolean; versionId?: string }) => {
      const opts = program.opts<{ endpoint: string; json: boolean }>();
      if (cmdOpts.regenerate) {
        const path = cmdOpts.versionId ? PATHS.assetVersionThumbnails(assetId, cmdOpts.versionId) : PATHS.assetThumbnails(assetId);
        const data = await apiPost<ThumbnailRequestResponse>(opts.endpoint, path);
        if (opts.json) output(data, true);
        else console.log(`Queued thumbnails for ${data.versionId ?? data.assetId}`);
        return;
      }
      if (cmdOpts.versionId) throw new Error("--version-id needs --regenerate; to download, pass the version ID as the argument");

      const validSizes = ["xs", "sm", "md", "lg"];
      if (!validSizes.includes(cmdOpts.size)) {
        throw new Error(`Invalid size: ${cmdOpts.size}. Use one of: ${validSizes.join(", ")}`);
      }

      const url = `${opts.endpoint}/files/${encodeURIComponent(assetId)}/_thumbs/${cmdOpts.size}.webp`;

      if (cmdOpts.url) {
        if (opts.json) output({ ok: true, url }, true);
        else console.log(url);
        return;
      }

      const dest = cmdOpts.output ?? `${assetId}_${cmdOpts.size}.webp`;
      if (!cmdOpts.force && existsSync(dest)) {
        throw new Error(`${dest} already exists (use -f to overwrite)`);
      }

      try {
        await downloadFile(url, dest, true);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        const status = e instanceof DownloadFailed ? e.status : undefined;
        const msg = status === 404
          ? `Thumbnail not available (generation may still be in progress, source may be smaller than ${cmdOpts.size}, or asset is not an image)`
          : message;
        throw new CliError(opts.json ? msg : `${msg}  ${url}`, { status, url });
      }

      if (opts.json) output({ ok: true, url, dest, size: cmdOpts.size }, true);
      else console.log(`Downloaded ${cmdOpts.size} thumbnail to ${dest}`);
    });

  file
    .command("sync")
    .description("Sync asset files to a local directory (SHA-256 / MD5 / CRC-32)")
    .argument("<asset-id>", "Asset ID")
    .argument("<dest-dir>", "Local destination directory")
    .option("--delete", "Remove extra local files, keeping symbolic links and hard links to listed files")
    .option("-c, --concurrency <n>", "Max concurrent downloads", parseConcurrency, 4)
    .option("--password", PASSWORD_FLAG_HELP)
    .action(async (assetId: string, destDir: string, cmdOpts: { delete?: boolean; concurrency: number } & PasswordOpt) => {
      const destination = join(destDir);
      if (cmdOpts.delete && destDir !== destination && targetId(destDir) !== targetId(destination)) {
        throw new Error(`Ambiguous destination ${JSON.stringify(destDir)}. For --delete, give the folder directly.`);
      }
      const opts = program.opts<{ endpoint: string; json: boolean }>();
      const auth = downloadAuth(await resolveSitePassword(cmdOpts.password));

      const remoteFiles = await collectFiles(opts.endpoint, PATHS.assetFiles(assetId), await auth());
      if (remoteFiles.length === 0) {
        if (opts.json) {
          output({ ok: true, downloaded: 0, skipped: 0, deleted: 0 }, true);
        } else {
          console.log("No files to sync (extraction may be in progress)");
        }
        return;
      }

      requireNamesInside(destination, remoteFiles);

      const totalSize = remoteFiles.reduce((s, f) => s + f.size, 0);
      if (!opts.json) {
        console.log(`Syncing ${remoteFiles.length} file(s) (${formatBytes(totalSize)}) ...`);
      }

      const remotePaths = new Set<string>();
      const toDownload: typeof remoteFiles = [];
      let skipped = 0;

      for (const entry of remoteFiles) {
        remotePaths.add(entry.path);
        const localPath = join(destination, entry.path);

        if (await isUnchanged(entry, localPath)) {
          skipped++;
          continue;
        }

        toDownload.push(entry);
      }

      let downloaded = 0;
      const refused = { unavailable: 0, undecodable: 0 };
      const queue = [...toDownload];

      async function worker() {
        while (queue.length > 0) {
          const entry = queue.shift()!;
          const localPath = join(destination, entry.path);
          const url = `${opts.endpoint}${PATHS.file(assetId, entry.path)}`;
          try {
            await downloadFile(url, localPath, true, await auth());
            downloaded++;
          } catch (err) {
            const kind = unservable(err);
            if (!kind) throw err;
            refused[kind]++;
          }
          if (!opts.json) {
            process.stdout.write(`\r  ${downloaded + refused.unavailable + refused.undecodable + skipped}/${remoteFiles.length}`);
          }
        }
      }

      if (toDownload.length > 0) {
        const workers = Array.from({ length: Math.min(cmdOpts.concurrency, toDownload.length) }, () => worker());
        await Promise.all(workers);
      }

      let deleted = 0;
      if (cmdOpts.delete) {
        for (const file of extraLocalFiles(destination, remotePaths)) {
          rmSync(file);
          deleted++;
        }
      }

      if (opts.json) {
        output({ ok: true, downloaded, skipped, deleted, ...refused, totalSize, dest: destDir }, true);
      } else {
        const parts: string[] = [];
        if (downloaded > 0) parts.push(`${downloaded} downloaded`);
        if (skipped > 0) parts.push(`${skipped} unchanged`);
        if (deleted > 0) parts.push(`${deleted} deleted`);
        parts.push(...unservableSummary(refused));
        console.log(`\nDone: ${parts.join(", ")}`);
      }
    });
}
