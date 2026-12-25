import type { AtomicWrites, MetadataStore, VersionStore } from "../asset/repository";
import type { SiteHostStore } from "../site/repository";

/** The stores whose writes leave an event in the same batch (ADR-007). */
export type RecordingStores = {
  metadata: MetadataStore;
  versions: VersionStore;
  writes: AtomicWrites;
  siteHosts: SiteHostStore;
};
