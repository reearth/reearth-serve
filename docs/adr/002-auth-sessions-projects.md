# ADR-002: Authentication, Anonymous Sessions & Project Model

- **Status:** Accepted (Revised 2026-04-17; amended 2026-12-25)
- **Date:** 2026-03-12
- **Deciders:** @rot1024

## Amendment 2026-12-25: A session starts with an upload

The session middleware used to create a session, and wait for the KV write, for every API request that had no caller and no known session. A read, a refused upload and a health check each caused a paid write, which any plain request could trigger, and the write was most of the time such a request took.

A session exists to own what an anonymous caller uploads. It is now created by `POST /api/v1/assets` and `POST /api/v1/assets/uploads`, once anonymous uploads are allowed and the headers and body of the request are valid. It comes before the bytes are stored, because the place of a file stored by hash depends on it, so an upload that fails later, for example on its hash, has started a session too. The response carries the ID in `X-Session-Id`, also when it is an error, and the client sends it on later requests.

- A request without a session, or with an ID the server never issued, has none. Lists are empty and every other asset and job answers `404`, as before.
- An ID the server never issued is still not adopted. An upload that sends one gets a new ID.
- Uploading a new version, extracting and completing a direct upload act on something a session already owns, so they never start one.
- A client can no longer get an ID from a read. It takes the ID from its first upload. Several first uploads at once each start a session, as before.
- Response bodies about assets and versions leave the ID out. It is a credential, so a client reads it from the header of the answer that started the session.
- `GET /api/v1/health` runs before sign-in and sessions. It uses no store and ignores credentials.

## Amendment 2026-12-25: An email is carried with its verification

Only `sub` identifies a caller. No role, membership or grant is given by email address. `GET /api/v1/me` shows the address, and nothing else reads it. The `client_email` of a storage-compatible credential is an ID that Serve issues, checked against that credential's own key, and not an address.

An issuer can let people enter any address, so a later feature that admits people by email must accept verified ones only. The caller therefore holds `{ address, verified }`, never the bare address. `verified` is true only when the `email_verified` claim is the boolean `true`, the type OpenID Connect defines. Some issuers send the string `"true"`. It does not count, because a wrong refusal can be seen and fixed at the issuer, and a wrong admission cannot. An `email` or `name` claim that is not a string is dropped.

## Amendment 2026-12-25: What later decisions changed

The text below describes the first implementation. These parts no longer hold:

| Text below | Now |
|---|---|
| Projects, workspaces, members, assets and jobs live in KV, under the listed key patterns | They live in SQL tables: D1 on Cloudflare, SQLite on Node ([ADR-003](./003-kv-to-d1-migration.md)). The "D1 for project storage: deferred" alternative was taken. Only sessions, upload sessions and caches stay in the key-value store |
| A session lives as long as an asset, 3600 s | 7 days ([ADR-010](./010-large-archive-extraction-hardening.md)) |
| `WorkspaceStore` and `MemberStore` are stand-ins for an external account application | The local SQL directory is a full mode and the default. An external directory is the optional one ([ADR-016](./016-external-directory-authorization.md)) |
| `SimpleAuthorizer` is for local development and `CerbosAuthorizer` for production | `SimpleAuthorizer` over `POLICY` is the default everywhere. Cerbos is used only when `CERBOS_ENDPOINT` is set |
| Files under `worker/` | `core/`, `adapters/` and `runtime/` ([ADR-012](./012-multi-cloud-portability.md)). `SimpleAuthorizer` is in `core/auth/permissions.ts`, `CerbosAuthorizer` in `core/auth/authorizer.ts`, the file delivery note in `core/file/handler.ts` |
| Every object key starts with `assets/{assetId}/` | Derived files keep that prefix. An original can be a shared blob outside it ([ADR-017](./017-content-addressed-blobs-and-integrity.md)). No key holds a project ID, as decided here |
| File delivery has no request-time check | Still true for a `public` asset. An asset can also be `password` ([ADR-013](./013-static-site-hosting.md) B7) or `restricted` ([ADR-014](./014-asset-access-control.md)) |

## Amendment 2026-11-05: Policy table and tenancy middleware

[ADR-016](016-external-directory-authorization.md) replaces two parts of this ADR. The rest is unchanged.

- Its `POLICY` table replaces "Role Model & Permission Table" below, and the permission map that section places in `worker/auth/roles.ts` is now `POLICY` in `core/auth/permissions.ts`. `workspace:update` is dropped, because no route uses it.
- `tenancyMiddleware` runs between the auth middleware and the session middleware, so the order in "Middleware ordering" below becomes auth, tenancy, session, then dependency injection.

## Amendment 2026-11-05: No session on `/files`

The session middleware does not run on `/files` or `/files/*`. Anonymous ownership checks run only on `/api/v1/*`, so file delivery never reads or writes a session. Before this change every anonymous file read wrote a session to KV. A file response carries no `X-Session-Id`, and Serve ignores a request's `X-Session-Id` there, so a malformed value no longer turns a public read into `401`.

## Revision 2026-04-17 — Tenant scoping hardening

The original decision made `projectId` on assets/jobs optional for
authenticated callers. A security scan surfaced that this allowed any
authenticated user to enumerate every row via `GET /api/v1/assets` and
`GET /api/v1/jobs`, and that `canAccessAsset`/`canAccessJob` returned `true`
for any authenticated caller when the resource had no `projectId`.

The hardening makes project scope mandatory for the authenticated track:

- `POST /api/v1/assets`, `POST /api/v1/assets/uploads`, and
  `POST /api/v1/assets/uploads/:id/complete` require the `X-Project-Id`
  header when the caller is authenticated; the server verifies workspace
  membership before accepting the upload. Anonymous callers continue to
  upload with session-id binding.
- The access checks (then `canAccessAsset` / `canAccessJob`, now
  `authorizeAsset` / `authorizeJob` in `core/auth/access.ts`) no longer treat
  "authenticated + no projectId" as allowed: the resource must be project-scoped and the
  caller must be a member of the project's workspace.
- `GET /api/v1/assets` and `GET /api/v1/jobs` scope to the caller:
  anonymous requests to their own session, authenticated requests to the
  projects reachable via workspace membership. `?projectId=` and
  `?workspaceId=` narrow further, with membership re-verified on each
  call.

File delivery (`/files/:id/:path`) is unchanged by design — see the
banner in `worker/file/handler.ts`. The file layer is URL-as-capability;
confidentiality comes from unguessable IDs and from list endpoints being
scoped, not from per-request auth at the file edge.

Additionally, the session middleware no longer silently accepts any
client-asserted `X-Session-Id`. The header is now only honored when the
ID already exists in KV (i.e. the server issued it earlier). Unknown
well-formed IDs are ignored (since the amendment of 2026-12-25 only an upload
then starts a session), so a client cannot choose an ID of its own. An issued
ID works for whoever holds it until it expires: it is a secret of the client
that got it, to be kept out of logs and shared URLs.

Projects also enforce workspace membership on read: `GET /projects/:id`
and `GET /projects/?workspaceId=X` return 404 to non-members instead of
leaking project name / owner / timestamps to anyone holding a workspace
ID.

## Context

Re:Earth Serve's Phase 0 and Phase 1 provide ephemeral asset hosting with no user identity, no access control, and no project-based organization. All APIs are publicly accessible.

To support multi-tenant usage, the system needs:
- User authentication via external identity providers
- Anonymous session tracking for demo-mode users
- A project model for scoping assets and jobs
- Role-based access control (to be implemented in a subsequent step)

## Decision

### JWT Authentication Middleware (OIDC)

Authentication is handled by validating OIDC-compliant JWTs in a Hono middleware using the `jose` library. The system supports any OAuth2/OIDC-compliant IdaaS (Auth0, Okta, Keycloak, etc.) via environment variables.

**Flow:**
1. Check `Authorization: Bearer <token>` header
2. Token present → `jose.jwtVerify()` using the JWKS at the `jwks_uri` advertised by OIDC discovery (`{issuer}/.well-known/openid-configuration`), falling back to `{issuer}/.well-known/jwks.json` (with a warning naming the reason) when discovery fails or omits `jwks_uri`. The discovery document's `issuer` must equal `OIDC_ISSUER_URL` exactly, and an `http:` `jwks_uri` is only accepted for an `http:` issuer. Discovery and the key fetch share one 3s timeout, of which discovery may use half while keys are held
3. Valid → extract user identity (`sub`, `email`, `name`) into request context. The address is carried together with whether the issuer verified it (see the amendment of 2026-12-25)
4. No token → proceed as demo mode (`user = null`)
5. Invalid token → 401 Unauthorized

**Key design decisions:**
- **OIDC not required**: When `OIDC_ISSUER_URL` is not configured, all requests proceed as demo mode. This preserves backward compatibility and allows local development without an IdP.
- **JWKS caching**: keys are cached in memory and in the shared `KeyValue` cache (Cloudflare KV, or the SQL table on Node), together with the time the provider sent them and the URL they came from. The rules (`core/auth/jwks.ts`):
  - A cached set is used for `JWKS_CACHE_TTL_SECONDS` (default one hour) from that time, in every instance (the Node runtime always uses the default). While the provider answers, a withdrawn key therefore stops working within one TTL.
  - A token that names a key ID the set lacks refreshes the set, so a new key works before the TTL ends. An instance does this at most once a minute, and not at all when the shared cache holds a set less than a minute old. A key that comes into use right after a refresh can therefore be refused for about two minutes. On Workers a refresh runs under `waitUntil`, so it finishes when the request that started it is cancelled.
  - An expired set starts one refresh at a time in each instance. For the three seconds a refresh can take, other requests use the set they have, so a crowd of requests does not run into the provider's rate limit.
  - A response without a public key is never stored and counts as a failure. An empty key set is an answer: the provider stands behind no key, so sign-in ends when the TTL does.
  - When the provider cannot be read, the last good keys stay in use for up to 24 hours after they were fetched (or for the TTL, when that is longer), and the provider is asked again once a minute. A key withdrawn during an outage works until the provider answers or the 24 hours end. While keys are held and discovery fails, they are refreshed from the URL they came from, never from the conventional location instead, so a key change also takes effect when only discovery is down.
- **An expiry is required**: a token without `exp` is refused, because nothing else would end its use.
- **No session cookies**: The Worker is stateless. Authentication state is carried entirely in the JWT.

**Environment variables:**

| Variable | Required | Description |
|----------|----------|-------------|
| `OIDC_ISSUER_URL` | No | OIDC Issuer URL (e.g., `https://your-tenant.auth0.com/`) |
| `OIDC_AUDIENCE` | No | JWT audience claim for token validation |

### Anonymous Session Tracking

Demo-mode users (not logged in) receive a temporary session ID so they can track their own uploads and jobs.

**Flow:**
1. If `X-Session-Id` header is present → validate against KV
2. If absent or unknown → no session. An accepted anonymous upload then generates a session ID, stores it in KV, and returns it in the `X-Session-Id` response header (see the amendment of 2026-12-25)
3. Record `sessionId` in the stored asset. Response bodies about assets and versions leave it out
4. Authenticated users (`user != null`) skip session creation — `sessionId = null`

**KV key pattern:**
```
session:{id}  →  { id, createdAt, expiresAt }  TTL: 7 days
```

Sessions are ephemeral and auto-expire via KV TTL, consistent with the ephemeral asset model.

### Project Domain Model

Projects provide logical grouping of assets with per-project settings and access control.

**Model:**
```typescript
Project {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  ownerId: string;
  workspaceId?: string;  // optional — projects can belong to a workspace
}
```

**KV key patterns:**
```
project:{id}                  →  Project JSON
project_list:{ownerId}        →  [id, id, ...]  (JSON array of project IDs)
project_list_ws:{workspaceId} →  [id, id, ...]  (workspace's project IDs)
```

KV lacks range queries, so `project_list:{ownerId}` stores a JSON array of project IDs, updated atomically on project create/delete. This is acceptable for the expected cardinality (tens of projects per user, not thousands).

**Asset and Job scoping:**

Both `AssetMetadata` and `Job` schemas include an optional `projectId` field. When a user is authenticated and operating within a project, `projectId` is set. Demo-mode assets have no `projectId`.

**R2 key design decision:** R2 keys remain `assets/{assetId}/` — no project ID in R2 paths. R2 does not support object rename, so adding project ID to R2 keys would require copying all objects on project assignment changes. Only KV metadata carries `projectId`.

### Workspace Model

Workspaces provide multi-user collaboration. Projects belong to workspaces. Membership (and roles) are scoped to workspaces, not projects.

**Design rationale:** Workspace, member, and project management will eventually be handled by an external account/identity application. The current implementation uses interfaces (`WorkspaceStore`, `MemberStore`) with KV-backed stand-in implementations to enable local development and testing.

**Model:**
```typescript
Workspace {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
}
```

No `ownerId` on workspace — ownership is expressed through the Member model (role = "owner").

**KV key patterns:**
```
workspace:{id}                →  Workspace JSON
member:{workspaceId}:{userId} →  Member JSON
member_list:{workspaceId}     →  [userId, ...]
user_workspaces:{userId}      →  [wsId, ...]  (inverse index)
project_list_ws:{workspaceId} →  [projectId, ...]
```

### Member Model

```typescript
Member {
  workspaceId: string;
  userId: string;
  role: Role;
  createdAt: number;
  updatedAt: number;
}
```

A workspace is stored together with its creator as `owner`, both or neither. The last owner cannot be removed or demoted. Adding, removing and changing a member check the roles in the statement that writes. The caller must still have the role that the request was allowed with. For a removal or a role change, the member must still have the role that was read. When an owner is removed or loses the role, another owner must remain. When nothing was written, the answer describes the memberships at that moment: 409 to try again when they changed in between, 404 when the member is gone, 409 (`last_owner`) for the last owner, and 409 for a person who is a member already.

### Role Model & Permission Table

Four roles are defined with workspace-level scoping:

| Resource | Action | owner | admin | editor | viewer |
|----------|--------|:-----:|:-----:|:------:|:------:|
| **workspace** | read | ✓ | ✓ | ✓ | ✓ |
| **workspace** | update | ✓ | ✓ | - | - |
| **workspace** | delete | ✓ | - | - | - |
| **workspace** | manage-members | ✓ | ✓ | - | - |
| **project** | read | ✓ | ✓ | ✓ | ✓ |
| **project** | create | ✓ | ✓ | - | - |
| **project** | delete | ✓ | - | - | - |
| **asset** | read | ✓ | ✓ | ✓ | ✓ |
| **asset** | create | ✓ | ✓ | ✓ | - |
| **asset** | delete | ✓ | ✓ | ✓ | - |
| **job** | read | ✓ | ✓ | ✓ | ✓ |
| **job** | retry | ✓ | ✓ | ✓ | - |

Role definitions are in `shared/api.ts` (`roleSchema`). The permission map is in `worker/auth/roles.ts`. Authorization is enforced by `Authorizer` interface implementations:
- `SimpleAuthorizer` (`worker/infra/authorizer.ts`) — in-process, uses the permission map directly
- `CerbosAuthorizer` (`worker/auth/authorizer.ts`) — delegates to external Cerbos PDP

## Middleware ordering

Middleware is registered in the following order on the Hono app:

1. **Auth middleware** — extracts `user` from JWT (or sets `null`)
2. **Session middleware**: looks up the anonymous session (skipped if `user` is set)
3. **DI middleware** — injects repository instances into request context

This ordering ensures that the session middleware can inspect the `user` set by auth middleware.

## Alternatives considered

### Cookie-based sessions for anonymous tracking

Rejected because: Workers are stateless and the API is used by CLI clients, CI/CD pipelines, and AI agents where cookies are inconvenient. An explicit `X-Session-Id` header is more portable and transparent.

### Project ID in R2 keys

Rejected because: R2 does not support object rename/move. Changing an asset's project would require copying all R2 objects. Keeping R2 keys project-agnostic (`assets/{assetId}/`) avoids this problem entirely.

### D1 for project storage

Deferred. KV is sufficient for the current cardinality (tens of projects per user). D1 would be needed if projects require complex queries (filtering, sorting, pagination across all users), which is a future concern.

## Consequences

- Existing APIs continue to work without authentication (demo mode)
- Authenticated users are identified by their JWT `sub` claim
- Anonymous users can track their uploads via `X-Session-Id` header
- Assets and jobs carry optional `projectId` for future project-scoped queries
- Workspaces provide multi-user collaboration with role-based access control
- Workspace/member stores use interfaces — KV implementations are stand-ins for a future external account API
- The permission table is enforced via `Authorizer` interface (SimpleAuthorizer for local dev, CerbosAuthorizer for production)
- `/api/v1/me` returns user info + workspace list in a single request
- No data migration is needed — all new fields are optional and additive
