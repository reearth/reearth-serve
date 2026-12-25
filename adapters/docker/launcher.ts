import { BlockList } from "node:net";
import type {
  ArchiveExtractorParams,
  IntegrityVerifierOutcome,
  IntegrityVerifierParams,
  ThumbnailGeneratorParams,
} from "../../core/container/port";
import { ThumbnailTimeout } from "../../core/thumbnail/port";
import type { ThumbnailSize } from "../../core/thumbnail/sizes";
import { hashInProcess } from "../container/integrity";
import type { LauncherParts, LauncherSetup, RunLauncher } from "../container/launcher";
import type { RunEnvironment } from "../container/run-env";
import { requireReported, RunWatch } from "../container/run-watch";
import { thumbnailResult } from "../container/thumbnails";
import { parseDockerLauncherConfig, type DockerLauncherConfig, type RunLimits } from "./config";
import { DockerEngine, DockerError, DockerTimeout, type ContainerSummary, type Network } from "./engine";

const MIB = 1024 * 1024;
/** The `nonroot` user of distroless images. Any image runs as it. */
const USER = "65532:65532";
const MAX_PROCESSES = 256;
const EXTRACTION_LIMIT_SECONDS = 24 * 60 * 60;
/** Started right after it is created, unless the server stopped in between. */
const START_LIMIT_SECONDS = 10 * 60;
const LOG_LINES = 5;
const MAX_LOG_LENGTH = 1000;

const EXTRACTION_NAME = "serve-extract-";
const RUN_LABEL = "reearth-serve.run";
const NETWORK_LABEL = "reearth-serve.network";
/** Since Docker 28. Without it the host has an address on the network, internal or not. */
const GATEWAY_MODE = "com.docker.network.bridge.gateway_mode_ipv4";
const GATEWAY_MODE_IPV6 = "com.docker.network.bridge.gateway_mode_ipv6";
type RunKind = "extract" | "thumbnail";

export type DockerLauncherOptions = LauncherParts & {
  config: DockerLauncherConfig;
  engine: DockerEngine;
  now?: () => number;
};

/** Reads the settings of `CONTAINER_LAUNCHER=docker`. */
export function setUpDockerLauncher(env: Record<string, string | undefined>): LauncherSetup {
  const config = parseDockerLauncherConfig(env);
  return {
    kind: "docker",
    create: (parts) => new DockerContainerLauncher({ ...parts, config, engine: new DockerEngine(config.host) }),
  };
}

/** Runs each job in a container of its own on a Docker host. */
export class DockerContainerLauncher implements RunLauncher {
  readonly archiveExtractorAvailable = true;
  readonly integrityVerifierAvailable = true;
  readonly #config: DockerLauncherConfig;
  readonly #engine: DockerEngine;
  readonly #environments: LauncherParts["environments"];
  readonly #storage: LauncherParts["storage"];
  readonly #phaseOf: LauncherParts["phaseOf"];
  readonly #watch = new RunWatch();
  readonly #now: () => number;
  /** Counting the containers and starting one must not interleave. */
  #starting: Promise<unknown> = Promise.resolve();

  constructor({ config, engine, environments, storage, phaseOf, now = Date.now }: DockerLauncherOptions) {
    this.#config = config;
    this.#engine = engine;
    this.#environments = environments;
    this.#storage = storage;
    this.#phaseOf = phaseOf;
    this.#now = now;
  }

  get thumbnailGeneratorAvailable(): boolean {
    return this.#config.thumbnail !== null;
  }

  /** Returns once the job's container runs, also when it ran before the call. */
  async launchArchiveExtractor(params: ArchiveExtractorParams): Promise<void> {
    const { extractor } = this.#config;
    const env = await this.#environments.extraction(params, extractor);
    await this.#start("extract", `${EXTRACTION_NAME}${params.jobId}`, extractor, env);
  }

  async generateThumbnails(params: ThumbnailGeneratorParams): Promise<{ sizes: ThumbnailSize[] }> {
    const { thumbnail } = this.#config;
    if (!thumbnail) throw new Error("no thumbnail image is configured");
    const env = await this.#environments.thumbnail(params);
    const name = ["serve-thumbnail", params.assetId, params.versionId].filter(Boolean).join("-");
    const id = await this.#start("thumbnail", name, thumbnail, env);
    if (id === null) throw new Error("another run makes thumbnails of this image");
    try {
      const status = await this.#engine.wait(id, thumbnail.timeoutSeconds * 1000).catch((e: unknown) => {
        throw e instanceof DockerTimeout ? new ThumbnailTimeout(`the thumbnail run was not done after ${thumbnail.timeoutSeconds} seconds`) : e;
      });
      const log = status === 0 ? "" : await this.#engine.logTail(id, LOG_LINES).catch(() => "");
      return await thumbnailResult(this.#storage, params, { status, reason: withoutSecrets(log, env).trim().slice(-MAX_LOG_LENGTH) });
    } finally {
      await this.#engine.remove(id);
    }
  }

  async verifyIntegrity(params: IntegrityVerifierParams): Promise<IntegrityVerifierOutcome> {
    return hashInProcess(this.#storage, params);
  }

  async check(): Promise<void> {
    await this.#requireInternalNetwork();
  }

  async addressesOfJobs(): Promise<BlockList> {
    const { IPAM } = await this.#requireInternalNetwork();
    const subnets = (IPAM?.Config ?? []).map(({ Subnet }) => Subnet.split("/"));
    if (subnets.length === 0) throw new Error(`Docker does not say which addresses the network ${this.#config.network} has`);
    const list = new BlockList();
    for (const [address, prefix] of subnets) list.addSubnet(address, Number(prefix), address.includes(":") ? "ipv6" : "ipv4");
    return list;
  }

  /** Removes containers that ended, and stops those that ran for too long. */
  async sweep(): Promise<void> {
    const containers = await this.#list();
    this.#watch.keepOnly(containers.map(({ Id }) => Id));
    for (const container of containers) {
      try {
        const reason = this.#endOf(container) ?? (await this.#isLeftOver(container) ? "its job is over, or has heard nothing from it" : null);
        if (!reason) continue;
        console.log(`Removing container ${nameOf(container)}: ${reason}`);
        await this.#engine.remove(container.Id);
      } catch (e) {
        // The next sweep tries again.
        console.error(`Could not remove container ${nameOf(container)}:`, e);
      }
    }
  }

  /** A container that hangs, or was taken over, may stay after its job went on without it. */
  async #isLeftOver(container: ContainerSummary): Promise<boolean> {
    if (container.Labels[RUN_LABEL] !== "extract") return false;
    const phase = await this.#phaseOf(nameOf(container).slice(EXTRACTION_NAME.length));
    return this.#watch.shouldStop({ id: container.Id, createdAt: container.Created * 1000 }, phase, this.#now());
  }

  #endOf(container: ContainerSummary): string | null {
    const { State: state, Status: status, Created: created } = container;
    const age = this.#now() / 1000 - created;
    // A thumbnail run is removed by whoever waits for it, unless that server is gone.
    const thumbnail = container.Labels[RUN_LABEL] === "thumbnail";
    const limit = thumbnail ? (this.#config.thumbnail?.timeoutSeconds ?? 0) + START_LIMIT_SECONDS : EXTRACTION_LIMIT_SECONDS;
    if (age > limit) return `it is older than ${limit} seconds`;
    if (state === "created" && age > START_LIMIT_SECONDS) return "it never started";
    if (!thumbnail && hasEnded(container)) return status;
    return null;
  }

  /** The new container's ID, or null when one of this name runs already. */
  #start(kind: RunKind, name: string, limits: RunLimits, env: RunEnvironment): Promise<string | null> {
    const started = this.#starting.then(async () => {
      const containers = await this.#list();
      const existing = containers.find((container) => nameOf(container) === name);
      if (existing && !hasEnded(existing)) {
        if (existing.State === "created") await this.#engine.start(existing.Id);
        else if (kind === "extract") requireReported(await this.#phaseOf(name.slice(EXTRACTION_NAME.length)));
        return null;
      }
      if (existing) await this.#engine.remove(existing.Id);

      const running = containers.filter((container) => container.Labels[RUN_LABEL] === kind && !hasEnded(container)).length;
      if (running >= this.#config.maxRunning) throw new Error(`no capacity: ${running} containers are running`);
      await this.#requireInternalNetwork();

      try {
        const id = await this.#engine.create(name, this.#spec(kind, limits, env));
        if (id === null) return null;
        await this.#engine.start(id).catch(async (e: unknown) => {
          await this.#engine.remove(id).catch(() => {});
          throw e;
        });
        return id;
      } catch (e) {
        // Docker may quote a part of the request it refuses.
        if (e instanceof DockerError) e.message = withoutSecrets(e.message, env);
        throw e;
      }
    });
    this.#starting = started.catch(() => {});
    return started;
  }

  #list(): Promise<ContainerSummary[]> {
    return this.#engine.list([RUN_LABEL, `${NETWORK_LABEL}=${this.#config.network}`]);
  }

  /** On any other network, a container that was taken over reaches the internet or the host. */
  async #requireInternalNetwork(): Promise<Network> {
    const name = this.#config.network;
    const network = await this.#engine.network(name);
    if (network?.Name !== name) throw new Error(`the network ${name} does not exist; create it with: docker network create --internal --opt ${GATEWAY_MODE}=isolated ${name}`);
    if (!network.Internal) throw new Error(`the network ${name} is not internal; create it again with --internal`);
    for (const mode of network.EnableIPv6 ? [GATEWAY_MODE, GATEWAY_MODE_IPV6] : [GATEWAY_MODE]) {
      if (network.Options?.[mode] === "isolated") continue;
      throw new Error(`from the network ${name}, containers can reach ports that this Docker host opens on all addresses; create it again with --opt ${mode}=isolated (Docker 28 or later)`);
    }
    return network;
  }

  /** `/tmp` counts as memory. libvips keeps the pixels of a large image there. */
  #spec(kind: RunKind, { image, memoryMiB, cpus }: RunLimits, env: RunEnvironment): object {
    const { network } = this.#config;
    const memory = memoryMiB * MIB;
    return {
      Image: image,
      Env: Object.entries(env).map(([name, value]) => `${name}=${value}`),
      User: USER,
      Labels: { [RUN_LABEL]: kind, [NETWORK_LABEL]: network },
      HostConfig: {
        NetworkMode: network,
        ReadonlyRootfs: true,
        Tmpfs: { "/tmp": `rw,noexec,nosuid,nodev,size=${kind === "thumbnail" ? Math.floor(memoryMiB / 2) : 64}m` },
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges"],
        Privileged: false,
        IpcMode: "private",
        Memory: memory,
        // The same as Memory, so there is no swap.
        MemorySwap: memory,
        NanoCpus: Math.round(cpus * 1e9),
        PidsLimit: MAX_PROCESSES,
        LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "1" } },
        RestartPolicy: { Name: "no" },
      },
    };
  }
}

function nameOf(container: ContainerSummary): string {
  return (container.Names[0] ?? "").replace(/^\//, "");
}

function hasEnded({ State }: ContainerSummary): boolean {
  return State === "exited" || State === "dead" || State === "removing";
}

function withoutSecrets(text: string, env: RunEnvironment): string {
  return [env.INTERNAL_API_SECRET, env.OBJECT_STORE_SECRET_ACCESS_KEY, env.OBJECT_STORE_ACCESS_KEY_ID]
    .filter((secret) => secret !== undefined)
    .reduce((rest, secret) => rest.replaceAll(secret, "[redacted]"), text);
}
