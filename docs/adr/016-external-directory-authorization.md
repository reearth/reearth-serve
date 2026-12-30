# ADR-016: Policy Table, External Directory and Service Identity

- **Status:** Accepted (revised 2026-12-24)
- **Date:** 2026-11-05
- **Deciders:** @pyshx

## Revision 2026-12-24: a directory contract that Serve owns

The first version named one product as the external directory. Serve now defines the contract itself ([docs/external-directory](../external-directory/README.md)), and any service that satisfies it can be the directory. Decision numbers are unchanged. What changed:

- Decision 3: the role floor is permanent. It stops a decision that exceeds the role the directory reports.
- Decision 5: the cached user id is keyed by issuer and directory origin as well as `sub`. An answer that lists a workspace or a member twice is refused.
- Decision 7: the setting is `EXTERNAL_DIRECTORY_URL`, and it also needs `OIDC_AUDIENCE`. The name it replaces is accepted for now. A later release refuses it when it is the only one set. A blank setting is a config error, where it used to mean the local directory. `REQUIRE_EXTERNAL_DIRECTORY` is new.
- Decision 8: Serve reads a directory answer only from a `200`, not from every 2xx.
- Decision 10: Serve publishes its policy and a contract test suite. Each directory runs the suite in its own CI and moves its own pin when a policy action is added. The follow-up on a read-only platform-wide view is dropped.
- Decision 11 was built later, on 2026-12-27, with the changes that its text now holds: an entry also names the exact `sub`, `admin` is not a role of a program, a listed client's token for a person is refused, and a program's token is not kept.
- Decision 12 is new. Serve calls the directory only with the token of the request it is handling.
- Decision 13 lets the operator limit Serve to named workspaces.

## Context

Serve keeps workspaces and members in its own D1 or SQLite directory, and `SimpleAuthorizer` or a Cerbos PDP decides each request ([ADR-002](002-auth-sessions-projects.md)). Some deployments already run an identity service that owns workspaces, memberships and decisions for several applications, and want Serve to use it. Other deployments need machine callers, such as import jobs, that have no end user. The local directory must stay the default, and nothing about a particular directory product may enter Serve.

Swapping three classes in the composition roots does not work:

1. An external directory answers only for a caller that presents a token, for the permission check and for the caller's own memberships. Serve verifies the token in `authMiddleware` and then drops it.
2. A directory keys members by its own user id. Serve keys `members.user_id`, `projects.owner_id` and every principal by `sub`.
3. The SQL asset and job list filter joins the local `members` table in `adapters/sql/stores.ts`, so `MemberStore` cannot be swapped while that query exists.
4. The authorizer sees neither the workspace nor a stable resource. `resource.id` is a workspace id for `project:create` and an asset or job id elsewhere, so a per-project role in the directory would never apply.

Two problems shape the design. First, `core/auth/roles.ts` has no `project:upload` and no `asset:update`, so the default authorizer answers 404 to every upload into a workspace project and every asset update, for every role. Second, a directory may merge a user's platform-wide roles into their workspace roles when it decides. A user who only reads in one workspace can then be allowed what a higher role allows. Serve cannot rely on the directory's answer alone.

## Decision

### Policy table

`POLICY` in `core/auth/permissions.ts` maps each resource kind and action to the lowest Serve role allowed. `ResourceKind`, `ActionOf<K>`, `allows()`, `policyEntries()`, `SimpleAuthorizer` and every contract test derive from it, and `core/auth/roles.ts` is deleted. Assets and jobs are not authorization resources. They inherit from their project.

| Kind | Action | Lowest role |
|---|---|---|
| `workspace` | `read` | viewer |
| `workspace` | `delete` | owner |
| `workspace` | `manage_members` | admin |
| `workspace` | `create_project` | admin |
| `project` | `read` | viewer |
| `project` | `delete` | owner |
| `project` | `read_asset`, `read_job` | viewer |
| `project` | `create_asset`, `update_asset`, `delete_asset`, `extract_asset`, `retry_job`, `manage_hosts` | editor |
| `project` | `manage_webhooks`, `manage_compat` | admin |

This table replaces the role and permission table of ADR-002. Project delete stays owner-only, as there. `workspace:update` is dropped, because no route uses it. `manage_webhooks` is for the webhook routes of a project and for reading its events ([ADR-007](007-webhooks-and-event-log.md)). `canManageRole` moves into the same file unchanged.

Any new action goes in through one procedure, the policy action change.

1. The Serve PR adds the action to `POLICY`.
2. The same PR updates the Cerbos example in `docs/examples/cerbos/`.
3. The same PR updates `docs/external-directory/policy.json`. A unit test keeps it equal to `POLICY`.
4. Each directory adds the action to its own policy and moves the Serve commit that its contract test is pinned to. Until then the directory denies the action, so the feature is unavailable and nothing is exposed.
5. Every count in a test or check derives from `policyEntries()`, never from a literal number.

### Core types

- `AuthzRequest` is a discriminated union on kind, so `{ kind: "project", action: "manage_members" }` does not compile. Every request carries `workspaceId` and `principal { id, role }`. A project request carries the project id as its resource.
- `CerbosAuthorizer` sends kind `workspace` or `project`, the workspace or project id as the resource id, `roles: [role]` and `attr: { workspaceId }`.
- `VerifiedCaller` is `user` or `service` (decision 11). Each directory takes a `user` only, so handing it a program does not compile. A `user` holds a `BearerCredential`, which keeps the token in a `#private` field and prints `[redacted]` from `toJSON`, `toString` and `util.inspect`. Handlers never see the token.
- `AuthUser` gains `id`. For a person it is the directory key: `sub` in the local directory and the directory's user id with an external directory. For a program it is `service:<clientId>`, and only then `clientId` is set. `GET /me` still returns `sub`.
- `TenantScope` is `{ workspaces, members, authorizer, admin }`, bound to one caller, with an optional `onDecision` that receives each decision for the log ([Decision latency](#decision-latency)). Read ports and write ports are separate, and `admin: null` means that this caller cannot change workspaces or members: an external directory owns them, or the caller is a program (decision 11). `members.listByUser(userId)` becomes `members.listForCaller()` with no row cap.
- `ListScope` is `session`, `project`, `workspace` or `visible`. `visible` carries the caller's workspace ids and owner id, so unscoped lists keep the caller's ownerless projects without a `members` join. SQL binds the ids as one JSON parameter through `json_each(?)`, so D1's 100-parameter limit never applies.
- `ProjectStore.list` takes a `workspace` or `created` scope, where `created` carries `ownerId` and `memberOf`, and SQL binds `memberOf` through `json_each(?)` as it does for `visible`.

### 1. A per-request tenancy port

`Tenancy.enter(caller)` in `core/tenancy/port.ts` turns a verified caller into a directory user and binds stores and an authorizer to that caller. `tenancyMiddleware` runs after the auth middleware and before the session middleware, which amends ADR-002's middleware order. It calls `enter(caller)` on `/api/v1/*`. On `/api/internal/*`, `/files`, health and the OpenAPI routes it sets `enter(null)`, so a token there costs no directory call. `LocalTenancy` returns the shared SQL stores with `id = sub`, so existing rows need no migration. `DirectoryTenancy` closes its stores over the caller's credential, so the token reaches exactly one adapter. The session middleware decides that a request is authenticated from the verified caller, so a route that skips tenancy never mints an anonymous session for a token holder.

On routes that bind a caller, Serve rejects unknown query parameters and unsupported write headers (`If-Match` and `Idempotency-Key`) after the session and body size checks and before resource access, except that webhook routes check project access first.

A public file read makes no directory call, and neither does a read that a delivery token authorizes (the delivery token section of [ADR-014](014-asset-access-control.md)). Only a restricted file read that carries an OIDC bearer binds tenancy, through `enterCaller(c, caller)`, which `core/tenancy/middleware.ts` exports and `tenancyMiddleware` itself uses.

### 2. One decision path

`core/auth/access.ts` is the only caller of `Authorizer.check`. `authorizeWorkspace`, `authorizeProject`, `authorizeAsset` and `authorizeJob` return `ok`, `not_found` or `forbidden`, and replace the inline `members.find` plus `check` chains in the handlers. `deniedResponse` maps the decision to a status. `not_found` is always 404. `forbidden` is 403 on `POST /api/v1/projects` with a `workspaceId`, `DELETE /api/v1/workspaces/:id`, and the three member writes (`POST /api/v1/workspaces/:workspaceId/members`, and `PATCH` and `DELETE` on `/api/v1/workspaces/:workspaceId/members/:userId`), as today, because those routes pass `forbiddenAs: 403`. The routes that manage buckets and credentials of the storage-compatible API ([ADR-019](019-storage-compatibility-layer.md)) do the same, and so do the webhook and event routes of a project. A route that names no `forbiddenAs` gets 404, so a caller who cannot act learns nothing about existence. Those routes are workspace and member reads, `GET` and `DELETE /api/v1/projects/:id`, asset, job and upload routes, and restricted `/files` reads. The ownerless-project shortcut and the anonymous session match stay as they are.

A list scoped by project checks the item action, so `GET /api/v1/assets?projectId=` checks `read_asset` and `GET /api/v1/jobs?projectId=` checks `read_job`, and listing an asset needs the same action as reading it. Trunk checked project `read` there. The `workspaceId` branches of the project, asset and job lists check `workspace:read`. Those branches and the unscoped asset and job lists are decided at workspace granularity, by `workspace:read` or the SQL visibility join, never per project. A policy that narrows one project does not hide that project's rows from those lists. The unscoped project list is also decided by membership, so a policy that denies one project does not hide its name from `GET /api/v1/projects`.

### 3. A role floor in every mode

`access.ts` allows a request only when `allows(memberRole, kind, action)` and `authorizer.check` both pass. It checks the floor first, so a floor denial makes no authorizer call. In the default mode the two checks agree. With an external directory, the floor stops a user whose platform-wide role would otherwise raise their workspace role. The floor is permanent. It does not protect against a directory that reports a false role: Serve trusts the directory completely for who the caller is, which workspaces they belong to and their role in each. A directory that ships per-project roles can use them to narrow access. Raising a role on one project needs a contract version in which the directory reports the effective role.

### 4. The permission check carries `resource_id`

`DirectoryAuthorizer` calls `POST /api/permissions/check` with `service: "serve"`, the kind, the action, the workspace alias and, on project checks only, `resource_id` set to the project id. The contract requires a directory to ignore request fields it does not know. A directory without per-project roles drops `resource_id`, and one that adds them can apply them with no Serve release. One exception: with `BLOB_STORAGE_ENABLED` on, a role that lets someone upload to one project without reading the whole workspace must wait until Serve closes the timing gap in [ADR-017 §4](./017-content-addressed-blobs-and-integrity.md). The field name is one constant, `RESOURCE_ID_FIELD`.

### 5. No cross-request cache of aliases, memberships or decisions

Aliases are mutable and reusable, so a cached alias could send a check to another tenant. A removal in the directory takes effect on the next request. Membership comes from one unpaginated `GET /api/workspaces?user_id=<self>`, memoized for the request. For a `GET` or `HEAD` it starts as soon as the caller's directory user id is known, beside the request's own database reads. An answer that does not need it neither waits for it nor depends on its result. A request with another method reads it when a decision first needs it, after its body has arrived. A client that sends its body slowly could otherwise be decided on an old membership, or on an alias that names another workspace by then. The adapter drops a workspace whose `members` does not include the caller or where the caller's own role does not map, such as `limited`, drops a workspace whose `deleted_at` is set, and drops members that are not users. It refuses an answer that lists one workspace or one user twice, because the role would be ambiguous. Only the mapping from `sub` to directory user id is cached, under a key that also holds the issuer and the directory origin, in memory (at most 10,000 entries per isolate) and then KV, for one hour from the fetch. Both entries carry that expiry, so a KV hit cannot extend it. A miss is never cached. Concurrent lookups for one `sub` in an isolate share one `GET /api/users/me`. A KV read failure is a miss, and a KV write failure is logged and ignored. A 401 from the membership read or the check drops the cached mapping from memory and KV.

A project-scoped request makes two directory calls, the membership read and the check. A restricted `/files` read with an OIDC bearer makes the same two. So does a request that is decided in one workspace: the workspace itself, its members, and a list narrowed with `workspaceId`. Every other `GET` under `/api/v1` with an OIDC bearer makes one, the membership read, also when it ends without a decision, such as a read of an asset that does not exist. The health check and the API documentation make none. A public file read, a delivery-token read, an anonymous request and a service caller make none.

### 6. An external directory is read-only in Serve

For a person, workspace create and delete and the member routes then answer `405` with the problem detail `Workspaces and members are managed by an external directory`. The directory owns those rules (owner transfer, the last owner, aliases). `POST /api/v1/projects` without `workspaceId` answers `400` with the problem detail `workspaceId is required`, so no new ownerless project is created with an external directory.

Local-directory data does not carry over. `owner_id` holds `sub`, so ownerless projects created before the switch become unreachable. A deployment starts using an external directory on fresh Serve data, and so does one that moves to a different directory or issuer, because rows hold the directory's ids.

### 7. One switch, and the external directory stays optional

`adapters/tenancy.ts` holds `parseTenancyConfig` and `buildTenancy`, and both composition roots call them. An operator sets at most one backend:

| Setting | Workspaces and members | Decisions |
|---|---|---|
| none (default) | D1 or SQLite | `SimpleAuthorizer` over `POLICY` |
| `CERBOS_ENDPOINT` | D1 or SQLite | the operator's Cerbos PDP |
| `EXTERNAL_DIRECTORY_URL` | the external directory, read-only in Serve | the external directory, service `serve` |

`SERVICE_CLIENTS` (decision 11) works with any backend. These are config errors: both backends set, `EXTERNAL_DIRECTORY_URL` without `OIDC_ISSUER_URL` or `OIDC_AUDIENCE`, and a directory setting that is present but blank. `REQUIRE_EXTERNAL_DIRECTORY=true` is optional and makes a missing directory setting a config error too. Any other value of it is a config error. `ADMITTED_WORKSPACES` (decision 13) is a config error without an external directory or with a non-string value, an empty id or an invalid character. At first use Serve logs the backend, the setting it came from and the directory origin.

`EXTERNAL_DIRECTORY_URL` replaces an older name, `ACCOUNTS_URL`. A deployment that sets only the older name keeps its external directory and logs a warning. Both names may be set to the same origin, and different origins are a config error. A later release refuses the older name when it is the only one. Serve never treats it as unset, because that would move workspaces, members and decisions to the local directory without a sign. A deployment keeps the older name until that release has settled, because an earlier release reads nothing else.

The adapter lives only in `adapters/external-directory/`, and `adapters/tenancy.ts` imports it with a dynamic `import()` on the first `enter`. A deployment without the setting never loads it. No shipped file names a directory product, apart from the older setting name above. The contract is documented in `docs/external-directory/README.md`.

### 8. Failure is closed

- A directory 401 becomes `UnknownAccountError`, which answers `401` with code `unknown_account` and the problem detail `No directory user is linked to this identity`.
- A directory timeout (3 s), any status other than `200` or `401`, a redirect or a parse failure, including a malformed field such as `created_at`, becomes `TenancyUnavailableError`. A Cerbos timeout or non-2xx does too. A refused Cerbos connection, a timeout while the response body is read and a malformed decision body also answer 503, and a `CERBOS_ENDPOINT` that is not an http or https URL is a config error. `app.onError` answers `503` with code `authorization_unavailable` and the problem detail `Authorization service unavailable` and `Retry-After: 5`.
- `DirectoryAuthorizer` denies without a call when `principal.id` differs from the session's directory user id.
- `EXTERNAL_DIRECTORY_URL` must be an http or https origin, with no userinfo, no path other than `/`, no query and no fragment. It must use https unless its host is `localhost`, `127.0.0.1` or `[::1]`. Serve refuses redirects and reads a body only from a `200` answer.
- A config error names the setting. Node exits non-zero at startup. On Workers, `buildDeps` reads config on every invocation, and the `fetch` handler in `runtime/cloudflare/index.ts` catches its error. The log names the setting. The REST API answers `500` with code `internal_error` and detail `Server misconfigured`. Other `/api/` and `/files` requests answer `500 {"error":"Server misconfigured"}`. A queue batch or cron tick logs the same error and throws, so queue messages retry. Every ADR that adds a setting reports its config errors this way.

### 9. Boundaries are enforced by a test

`scripts/boundaries.test.ts` runs in the unit project and fails `npm run check` in seven cases. It sits outside `core/`, so rule 3 never matches the test's own patterns.

1. A non-test file under `core/` or `shared/` imports from `adapters/` or `runtime/`. Files named `*.test.ts` are exempt from this rule only, because they test ports against `adapters/memory/`.
2. A file outside `adapters/external-directory/` imports past its `index.ts`.
3. A file under `core/` or `shared/` matches `\baccounts\b` or `re:?earth`, ignoring case, except the CLI name `reearth-serve` and the `@reearth/` npm scope.
4. A file other than `core/auth/access.ts` calls `Authorizer.check`, directly or through an alias of the authorizer.
5. A file outside `adapters/` calls `reveal()` on a credential. `core/auth/types.ts`, which defines `BearerCredential`, is exempt.
6. A file outside `adapters/external-directory/` and `e2e/` that is not a test statically imports or re-exports from `adapters/external-directory/`. Type-only imports are exempt.
7. A file outside `core/archive/` imports past its `index.ts`.

### 10. Serve publishes the policy and the contract test

Serve sends service `serve`, and its owner, admin, editor and viewer are `owner`, `maintainer`, `writer` and `reader` in the contract. Serve drops a member whose role is any other name. A directory that gains partial roles needs a contract change before Serve can use them.

`docs/external-directory/policy.json` lists every kind and action with its lowest role, and a unit test keeps it equal to `POLICY`. A directory writes its own rules from that file.

Two suites test the two sides:

- `e2e/directory.test.ts` runs in Serve's CI against `e2e/mock-directory.ts`. It proves how Serve behaves with a directory, including one that is down, malformed or too generous.
- `e2e/directory-contract.test.ts` runs in each directory's CI, at a full Serve commit SHA that the directory pins. The directory seeds itself and passes a fixture file with test tokens. The suite checks the routes, one refusal for each token defect, and one answer per role and action. Serve's client must also keep parsing the recorded answers in `docs/external-directory/examples/`. Changing one of those is a contract change.

A directory whose policy is behind Serve's denies the new action. A directory that grants too much is stopped by decision 3. Policy drift can break a feature. It does not open access while the reported roles are right. Serve's CI is not meant to run a real directory (see Implementation reconciliation for the one it still runs), so each directory also runs the suite on a schedule against Serve's main branch.

### 11. Service identity

A program signs in with a client-credentials token from the deployment's OIDC issuer. Anything that needs a program as its caller uses this decision and adds no credential of its own.

- **Setting.** `SERVICE_CLIENTS` is a JSON object from OIDC client id to the client's exact `sub`, its workspaces and its role: `{"svc-a":{"sub":"svc-a@clients","workspaces":["<workspaceId>"],"role":"editor"}}`. The role is `viewer` or `editor`. Unset, empty or `{}` means that no program can sign in as one, and needs no other setting. Ids and subjects are printable ASCII without spaces. An entry with another role, an empty `workspaces` list, a missing or an unknown field is a config error that names the client id (decision 8). So is any other value that is not a JSON object, and a listed client without `OIDC_ISSUER_URL` or `OIDC_AUDIENCE`, with an error that names the setting. When a client id is written twice, JSON keeps the last one.
- **Which token is a program's.** Serve verifies the token as it verifies a person's, on the API and on `/files`. It then reads the client id from `azp`, or from `client_id` when `azp` is absent. A listed client whose token has the listed `sub` is the program. A listed client's token with another `sub` is refused with 401, because it can belong to a person who signed in through that client. While the setting lists a client, Serve also refuses a token whose client id is not text, and one of a client that is not listed whose `sub` starts with `service:`. Every other token is a person's, as without the setting. Serve does not see how a token was obtained, so the `sub` must belong to the program alone. An issuer that names the client in another claim cannot be used for this.
- **Scope.** `withServiceClients` wraps every directory. A program gets the user id `service:<clientId>` and one membership for each workspace in its entry that the deployment admits (decision 13). It has no workspace or member record to read: those routes answer 404, and `GET /me` lists no workspace. Workspace and member writes answer 405. It creates no project, because that needs `admin`, and it owns none, whatever `projects.owner_id` says. A list of projects is empty without `?workspaceId`, because the plain list shows what the caller created.
- **Who decides.** The local and Cerbos modes use that mode's authorizer, so a Cerbos policy sees principal `service:<clientId>` with the listed role. With an external directory the built-in policy decides, because the directory's contract has no way to name a program. Serve makes no directory call for a program and does not keep its token.
- **Role floor.** Decision 3 applies to a program as to a person. Project delete, the event log, webhooks, storage compatibility keys and changes to compatibility buckets stay with people.
- **What a program leaves behind.** An event names it as `{"type":"service","id":"client:<clientId>"}`. The prefix keeps it apart from a storage compatibility credential, which is a `service` actor too. A delivery token that it mints may ask for an hour at most, and a longer `expiresIn` answers 400. Like every token it is accepted for 30 seconds more (ADR-014 §4).
- **Taking rights away.** A removed or lowered entry counts from the next request that runs with the new setting. After a removal, Serve treats a token that the client still holds like any token whose client is not listed: as a person's. It then has what somebody gave to that `sub` as a person, and what every signed-in person may do. In the local and Cerbos modes that includes creating a workspace and a project of its own. An external directory that does not know the `sub` refuses it. An operator therefore turns off the client at the provider first and never makes the `sub` of a program a member. Access ends when the last token has expired.
- **What outlives it.** Delivery tokens work until they expire. An upload URL works until its own expiry, but only somebody with access to the project can complete the upload. What the program changed as an editor stays: access modes, passwords and site names. The event log shows the changes and names the program.
- **Deactivated workspaces.** A deactivated workspace in an external directory does not stop a program, because Serve does not ask the directory about one. The operator also takes that workspace out of each entry, and removes an entry that has none left (see [the directory guide](../external-directory/README.md#deactivating-a-workspace)).

### 12. Every directory call carries the token of the request

Serve calls the directory only while it handles a request with a verified token, and it forwards that token. The token of a listed program is never forwarded (decision 11). A machine token from the same issuer whose client is not listed is, and the directory must refuse it when it names no user. It never names another subject, holds no client credential for the directory, and sends no header that asks the directory to act for someone.

- Queues, cron jobs and container callbacks work on rows that were authorized when the user made the request. They make no directory call.
- Anonymous requests, delivery tokens and keys that Serve issued ([ADR-019](019-storage-compatibility-layer.md)) are decided in Serve.
- A forwarded token carries the user's full rights wherever its audience is accepted. The directory must therefore be run by the same operator as the identity provider. If the two services stop sharing an audience, Serve exchanges the token (RFC 8693) instead of forwarding it, in a later revision.
- Work for a user who is not present needs its own decision. It must not be added by widening this one.

### 13. Admit named workspaces

With an external directory, the operator can limit Serve to a set of workspace ids. This can only narrow the rights a caller already has.

- **Setting.** `ADMITTED_WORKSPACES` lists case-sensitive ids separated by commas. Serve trims each id and requires `^[A-Za-z0-9_-]+$`. It logs the count once and never logs the ids. Unset, or on a release that ignores the setting, Serve admits every workspace.
- **Scope.** Serve filters memberships and workspaces after it binds the caller, so the list covers people and programs alike. For a person, Serve still uses the directory's member list. It treats an unlisted workspace as absent and never asks the directory for permission there. A creator still sees projects in admitted workspaces but cannot reach projects without a workspace.
- **Service keys.** Serve checks the key's role and the project's workspace on every bucket and object operation. Removing a workspace does not revoke its keys. A GCS key can still obtain a token, but that token grants no access to the removed workspace.
- **Removal.** The list controls new requests. It leaves published files and sites, delivery tokens, webhooks and running jobs in place. An issued upload URL still accepts bytes, but the caller cannot complete the upload. See [the directory guide](../external-directory/README.md#limiting-serve-to-named-workspaces).

## Alternatives Considered

- **The directory as the membership source only, with Serve deciding locally.** Fewer calls, but the directory could not narrow access, and per-project roles would become a Serve reimplementation.
- **A credential argument on every store and authorizer method.** It exposes the token to every handler and use case, which `Tenancy.enter` exists to prevent.
- **Write-through stores.** Membership would have two writers with different rules.
- **Assets and jobs as policy resources.** A directory would need a registration per asset, or project bindings would never apply.
- **Unknown directory roles mapped to `viewer`.** It is not fail-closed. Unmapped roles are dropped instead.
- **Per-product service credentials.** They put product names in Serve config. A client-credentials principal works with any OIDC issuer a deployment configures.
- **An adapter package outside this repository.** It would turn the tenancy port and the raw token into a public plugin API, and Workers cannot load code at run time, so each deployment would need its own build.
- **A new wire format designed from nothing.** It would need new endpoints in every directory, or a proxy that holds every user's token. A second contract version can do this when a second directory needs it.
- **Lazy tenancy binding inside every handler.** It touches every handler. Skipping the middleware on `/files`, health and the OpenAPI routes removes the same directory calls.

## Consequences

**Positive**

- One table defines every permission in Serve, the Cerbos example and the published policy, and tests fail when they drift.
- Editors can upload into workspace projects and update assets, which closes the 404 defect.
- A removal or role change in the directory takes effect on the next request.
- A self-hoster who does not set `EXTERNAL_DIRECTORY_URL` runs a plain DAM with no directory code loaded.
- Serve and a directory release and test on their own schedules.
- Programs work in every mode with a standard OIDC grant.

**Negative**

- A project-scoped request with an external directory makes two sequential round trips. For a `GET` the first one overlaps the reads of the asset and the project. A directory that limits lookups per user must leave room for one membership read per request.
- Workspace and member writes answer 405 with an external directory.
- The floor can be stricter than the directory. A platform-wide role grants nothing outside the caller's workspaces and nothing above the member's own role. A member with a role outside the contract is treated as a non-member.
- Each directory mirrors `POLICY` by hand, and Serve's CI does not fail when one falls behind, except for the one directory described under Implementation reconciliation.
- With an external directory a program or a storage compatibility key is authorized by Serve, not by the directory. A key keeps working after its creator leaves, until it is revoked or Serve stops admitting its workspace. While the workspace is deactivated, only an operator can revoke it, with `npm run keys:revoke` on the database (see [the directory guide](../external-directory/README.md#deactivating-a-workspace)). A request with a key carries no user token, so Serve cannot ask the directory whether the workspace is active.
- A project in a deactivated workspace answers 404 to every route, delete included, until the workspace is restored.

**Default-mode behaviour changes**

- Editors get 201 on upload into a workspace project and 200 on asset and version updates. Trunk answered 404 to every role.
- An admin who created a workspace project gets 404 on its delete. Trunk answered 204, because any creator could delete.
- A creator demoted to editor gets 404 on the delete. Trunk answered 204.
- A creator removed from the workspace gets 404 on `GET /api/v1/projects/:id`. Trunk answered 200.
- An unscoped `GET /api/v1/projects` lists the caller's created projects minus those in a workspace the caller no longer belongs to; trunk listed by `owner_id` alone, so a removed creator still saw the project's name and `workspaceId` while `GET /api/v1/projects/:id` answered 404.
- Deleting a workspace that still has projects answers `409` with the problem detail `Workspace still has projects`. Delete its projects first. The checks and the deletes of the workspace, its members and its usage are one atomic write. The caller must still have the role that the request was allowed with. Otherwise, while the workspace still exists, the answer is `409` to try again. A project is created only while its workspace exists, checked in the same statement as its row. With an external directory Serve has no workspace rows, so project create relies on the directory's answer alone. A project whose workspace and members are gone has nobody who can pass the authorizer, so it could never be deleted.
- The ownerless-project shortcut does not change, and the workspace owner still deletes workspace projects. Workspace read, member list and project read go through the authorizer with the same results for all four roles.
- `GET /me` and unscoped lists see every membership. Trunk capped `listByUser` at 200. Unscoped lists include the caller's ownerless projects, which per-item access already allowed.
- A Cerbos timeout or non-2xx answers 503 instead of 500.
- `createdAt` and `updatedAt` on `Workspace` and `Member` become optional in the public API, because an external directory may not keep them. With an external directory a workspace has `createdAt` and no `updatedAt`, and a member has neither.

**Cerbos upgrade break**

`CerbosAuthorizer` sends kinds `workspace` and `project` with actions such as `create_asset`. A policy written for the old kinds (`asset`, `job`) and actions (`create`, `read`) denies every check after the upgrade. `docs/examples/cerbos/` replaces it, and the README upgrade note names the change.

## Follow-ups

- Measure the two-call latency from Cloudflare Workers before adding any cache. The log and the steps are in [Decision latency](#decision-latency).
- Decide how a restricted key issued by a directory would reach Serve, if one is ever needed. Serve accepts only tokens from its OIDC issuer today.

## Decision latency

`AUTHORIZATION_SLOW_LOG_MS` makes the cost of decisions visible to an operator, on Cloudflare and on Node. When it is set, Serve writes one log line for each workspace or project decision that takes at least that many milliseconds. `0` logs every one of them. Unset logs none, and a value that is not a whole number is a config error.

```
{"event":"authorization_decision","kind":"project","action":"read","outcome":"allowed","ms":5}
```

`ms` covers the wait for the membership read and the check. For a `GET` the read started earlier (decision 5), so `ms` holds only what was left of it, and is less than the time the two calls took. `outcome` is `allowed`, `not_found`, `forbidden` or `error`. The line names no caller, workspace or project. The time is not in a response header, because it would tell a caller whether a refusal came from the membership read or from the check. Three things are not in `ms`: the lookup of the directory user id (cached for an hour, decision 5), the read of the project row, and the membership read of unscoped lists, which decide nothing per item. Two kinds of decision are not logged, because they make no directory call: those for storage-compatible credentials, and those on a project that has no workspace or does not exist.

Measured on 2026-12-25, before the membership read of a `GET` started early, with sequential `GET /api/v1/projects/:id` requests by a workspace owner. Serve ran on Node 26 with in-memory SQLite, against `e2e/mock-directory.ts` on the same machine (Apple M3 Pro):

| Directory | Decisions | Median decision | Median request |
|---|---|---|---|
| Local (SQLite) | 300 | under 1 ms | 5 ms |
| Mock directory | 300 | 4 ms | 7 ms |
| Mock directory, 25 ms added to each call | 150 | 65 ms | 73 ms |

The numbers show that a decision costs the two sequential round trips and little else. They say nothing about a real network or directory. The machine was busy with other work, so the slowest requests are not reported.

To measure on Workers, an operator:

1. sets `AUTHORIZATION_SLOW_LOG_MS` to `0` on a deployment that uses an external directory and has normal traffic;
2. collects the `authorization_decision` lines from Workers Logs for a day, and takes the median and the 95th percentile of `ms` for `outcome` `allowed`;
3. takes the setting out, or sets it to a limit above that 95th percentile, so that only slow decisions stay in the log.

A Worker's clock moves only when it waits for I/O. `ms` there is the time spent waiting for the directory.

## Implementation reconciliation

Code PRs that implement this ADR record each accepted deviation here.

- Decision 10: Serve's CI still runs one real directory at a pinned commit, next to the suites above. The job and its scripts go away once that directory runs the contract suite in its own CI. Until then a new action in `POLICY` also needs that pin to move, or the job fails.
