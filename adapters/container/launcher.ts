import type { BlockList } from "node:net";
import type { FileStorage } from "../../core/asset/repository";
import type { ContainerLauncher } from "../../core/container/port";
import type { JobPhase } from "../object-gateway/runs";
import type { RunEnvironments } from "./run-env";

/** A launcher whose containers reach files and report through this server. */
export interface RunLauncher extends ContainerLauncher {
  /** Ends runs that take too long, and removes what ended runs leave behind. */
  sweep(): Promise<void>;
  /** Throws when the settings name something that does not exist or may not be used. Starts nothing. */
  check(): Promise<void>;
  /** Where containers connect from, or null when the platform keeps them from the public port itself. */
  addressesOfJobs(): Promise<BlockList | null>;
}

export type LauncherParts = {
  environments: RunEnvironments;
  /** Read by hash verification, which starts no container, and to see which thumbnails a run wrote. */
  storage: FileStorage;
  phaseOf(jobId: string): Promise<JobPhase>;
};

/** Lets one of the servers that share a database do something at a time. `token` names the holder. */
export interface Leases {
  /** False while somebody else holds `key`. */
  takeLease(key: string, token: string, seconds: number): Promise<boolean>;
  /** Starts the lease anew. False when somebody else may have held `key` since. */
  extendLease(key: string, token: string, seconds: number): Promise<boolean>;
  releaseLease(key: string, token: string): Promise<void>;
}

/** The parsed settings of a launcher, waiting for the rest of the server. */
export type LauncherSetup = {
  kind: string;
  /** The platform gives a server one port only, so `SERVE_SIDE` takes the place of `INTERNAL_PORT`. */
  onePort?: true;
  create(parts: LauncherParts & { leases: Leases }): RunLauncher;
};
