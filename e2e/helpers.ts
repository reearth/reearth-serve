export const BASE = process.env.E2E_ENDPOINT ?? "http://localhost:8787";
export const MOCK_OIDC = process.env.E2E_MOCK_OIDC ?? "http://localhost:18999";

/**
 * Shared secret the server under test was started with. `/api/internal/*` is
 * fail-closed: without a configured secret it answers 503, and without a
 * matching `Authorization: Bearer` it answers 401 (see core/app.ts). Both
 * e2e launch scripts set the secret and export it here.
 */
export const INTERNAL_API_SECRET = process.env.E2E_INTERNAL_API_SECRET ?? "";

/** Headers authorizing a call to `/api/internal/*`. */
export function internalHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${INTERNAL_API_SECRET}`, ...extra };
}

/**
 * `fetch`, retried once when the connection itself fails.
 *
 * A test that shells out to the CLI leaves this process's keep-alive sockets
 * idle for seconds while a child talks to the same server. The next `fetch`
 * then races the server closing one of them and throws `ECONNRESET` before a
 * byte is on the wire — the request never reached the application. `Connection:
 * close` does not avoid it (undici pools regardless), so the retry is the fix.
 *
 * Only a *thrown* error is retried. Any response, including a `4xx` or `5xx`,
 * comes straight back, so a real failure still fails.
 */
export async function fetchRetrying(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    return fetch(url, init);
  }
}

export function rewriteUrl(url: string): string {
  const parsed = new URL(url);
  const base = new URL(BASE);
  parsed.protocol = base.protocol;
  parsed.host = base.host;
  return parsed.toString();
}

export async function uploadFile(
  content: Uint8Array,
  filename: string,
  contentType: string,
  sessionId?: string,
): Promise<{ status: number; body: any; sessionId: string | null }> {
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Content-Length": String(content.byteLength),
    "X-Filename": filename,
  };
  if (sessionId) headers["X-Session-Id"] = sessionId;
  const res = await fetch(`${BASE}/api/v1/assets`, {
    method: "POST",
    headers,
    body: content as BodyInit,
  });
  return {
    status: res.status,
    body: await res.json(),
    sessionId: res.headers.get("X-Session-Id"),
  };
}

/**
 * Sign a JWT via the mock OIDC server's test endpoint.
 */
export async function signToken(claims: {
  sub?: string;
  email?: string;
  name?: string;
  expiresIn?: string;
  audience?: string;
  tokenIssuer?: string;
  badSignature?: boolean;
} = {}): Promise<string> {
  const res = await fetch(`${MOCK_OIDC}/test/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(claims),
  });
  if (!res.ok) throw new Error(`Mock OIDC sign failed: ${res.status}`);
  const { token } = await res.json() as { token: string };
  return token;
}

/**
 * Upload a file with authentication.
 * `projectId` is required for authenticated uploads (see ADR-002 revision).
 */
export async function uploadFileWithAuth(
  content: Uint8Array,
  filename: string,
  contentType: string,
  token: string,
  projectId?: string,
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Content-Length": String(content.byteLength),
    "X-Filename": filename,
    "Authorization": `Bearer ${token}`,
  };
  if (projectId) headers["X-Project-Id"] = projectId;
  const res = await fetch(`${BASE}/api/v1/assets`, {
    method: "POST",
    headers,
    body: content as BodyInit,
  });
  return { status: res.status, body: await res.json() };
}

/**
 * Create a project via the API, returning its ID. Used by e2e tests that
 * need a project-scoped authenticated upload.
 */
export async function createProjectForAuth(token: string, name = "e2e-project"): Promise<string> {
  const res = await fetch(`${BASE}/api/v1/projects`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`,
    },
    body: JSON.stringify({ name }),
  });
  if (!res.ok) throw new Error(`Project create failed: ${res.status}`);
  const { project } = await res.json() as { project: { id: string } };
  return project.id;
}
