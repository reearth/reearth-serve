import { classifyCompatHost } from "./compat/hosts";
import { isApiRequest } from "./errors";
import { isSiteHost } from "./site/middleware";
import type { Deps } from "./types";

type Hosts = Pick<Deps, "baseUrl" | "siteHostSuffix" | "compatApiHost" | "compatObjectsHost"> & {
  compatS3: { host: string } | null;
};

export function requestSurface(request: Request, hosts: Hosts) {
  const host = request.headers.get("Host") ?? new URL(request.url).host;
  const { baseUrl, siteHostSuffix, compatApiHost, compatObjectsHost, compatS3 } = hosts;
  if (classifyCompatHost(host, { api: compatApiHost, objects: compatObjectsHost, s3: compatS3?.host })) return "storage";
  if (isSiteHost(host, { baseUrl, suffix: siteHostSuffix })) return "site";
  return isApiRequest(request) ? "api" : "other";
}
