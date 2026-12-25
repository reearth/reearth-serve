import type { ArchiveFormat } from "./model";

/** What a deployment turns on beyond the limits ADR-018 accepts. Each is off unless its variable is "true". */
export interface ArchiveSettings {
  /** `SERVE_ALL_ARCHIVES_ON_ARRIVAL`: serve every archive format before extraction, not only zip. */
  allOnArrival: boolean;
  /** `SERVE_MISSED_ENTRIES_FROM_ORIGINAL`: after extraction, read an entry it left out from the original. */
  missedFromOriginal: boolean;
  /** `ACCEPT_MORE_ARCHIVE_FORMATS`: treat .7z, .tar.xz and .tar.zst uploads as archives, not as single files. */
  moreFormats: boolean;
}

export const NO_ARCHIVE_SETTINGS: ArchiveSettings = { allOnArrival: false, missedFromOriginal: false, moreFormats: false };

export function parseArchiveSettings(env: {
  SERVE_ALL_ARCHIVES_ON_ARRIVAL?: string;
  SERVE_MISSED_ENTRIES_FROM_ORIGINAL?: string;
  ACCEPT_MORE_ARCHIVE_FORMATS?: string;
}): ArchiveSettings {
  return {
    allOnArrival: env.SERVE_ALL_ARCHIVES_ON_ARRIVAL === "true",
    missedFromOriginal: env.SERVE_MISSED_ENTRIES_FROM_ORIGINAL === "true",
    moreFormats: env.ACCEPT_MORE_ARCHIVE_FORMATS === "true",
  };
}

export function servedOnArrival(format: ArchiveFormat | string | undefined, settings: ArchiveSettings): boolean {
  return format === "zip" || (format !== undefined && settings.allOnArrival);
}

/** Reading an archive in place needs an index of it, whichever setting asks for that. */
export function needsArchiveIndex(settings: ArchiveSettings): boolean {
  return settings.allOnArrival || settings.missedFromOriginal;
}
