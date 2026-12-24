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

/** Trying again helps only when the machine was busy, and holds up everyone else meanwhile. */
export class TookTooLong extends Error {
  readonly name = "TookTooLong";
}

export type LauncherParts = {
  environments: RunEnvironments;
  /** Read by hash verification, which starts no container. */
  storage: FileStorage;
  phaseOf(jobId: string): Promise<JobPhase>;
};

/** The parsed settings of a launcher, waiting for the rest of the server. */
export type LauncherSetup = {
  kind: string;
  /** The platform gives a server one port only, and keeps containers away from its public side itself. */
  onePort?: true;
  create(parts: LauncherParts): RunLauncher;
};
