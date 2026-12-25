import type { FileStorage } from "../../core/asset/repository";
import type { ContainerLauncher } from "../../core/container/port";
import type { RunEnvironments } from "./run-env";

/** A launcher whose containers reach files and report through this server. */
export interface RunLauncher extends ContainerLauncher {
  /** Ends runs that take too long, and removes what ended runs leave behind. */
  sweep(): Promise<void>;
  /** Throws when the settings name something that does not exist or may not be used. Starts nothing. */
  check(): Promise<void>;
}

export type LauncherParts = {
  environments: RunEnvironments;
  /** Read by hash verification, which starts no container, and to see which thumbnails a run wrote. */
  storage: FileStorage;
};

/** The parsed settings of a launcher, waiting for the rest of the server. */
export type LauncherSetup = { kind: string; create(parts: LauncherParts): RunLauncher };
