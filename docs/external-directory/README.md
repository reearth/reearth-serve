# External directory contract

Serve can take workspaces, members, roles and decisions from another service, called the external directory. This page says what that service must do. Any service that follows it works with Serve, and Serve knows none of them by name.

- To configure Serve, see [`adapters/external-directory/README.md`](../../adapters/external-directory/README.md).
- For the design and its reasons, see [ADR-016](../adr/016-external-directory-authorization.md).
- To start writing a directory, copy [`e2e/mock-directory.ts`](../../e2e/mock-directory.ts), which implements this page in one file. It is a test tool: before a copy serves real users, delete its `/test` routes, faults, outages and request log, because the `/test` routes need no token.

## Calls

Serve makes three calls, all to the origin in `EXTERNAL_DIRECTORY_URL`. Each one carries the access token of the caller Serve is handling, as `Authorization: Bearer <token>`. Serve has no credential of its own for the directory, and it makes no call for an anonymous request, a background job or a service key.

| Call | Answer |
|---|---|
| `GET /api/users/me` | `200` with the token's user: [`examples/me.json`](./examples/me.json) |
| `GET /api/workspaces?user_id=<id>` | `200` with an array of the caller's workspaces, not paged: [`examples/workspaces.json`](./examples/workspaces.json). `<id>` is always the caller's own id, as `/api/users/me` returned it |
| `POST /api/permissions/check` | `200` with `{"allowed": true}` or `{"allowed": false}`. The body is below |

The body of a permission check:

```json
{
  "service": "serve",
  "resource": "project",
  "action": "create_asset",
  "workspace_alias": "mapping-team",
  "resource_id": "p_5n8r2k"
}
```

`resource` is `workspace` or `project`. `resource_id` is the id of the Serve project, and Serve sends it only for `project`. A directory that has no per-project roles ignores it. A directory that denies one project does not hide everything in it: Serve still lists the names and metadata of its assets to the workspace, and its public files stay public. Use a separate workspace to keep a project from other members.

Serve reads these fields and ignores all others:

| Answer | Fields |
|---|---|
| User | `id` (1 to 255 characters) |
| Workspace | `id` (1 to 255 characters), `name`, `alias` (not empty), `created_at` and `deleted_at` (null or an RFC 3339 time with an offset), `members` |
| Member | `user_id` (at most 255 characters), `role`. Serve drops a member without `user_id`. Leave the field out for such a member. |

An ID longer than 255 characters makes the whole answer invalid, as does a `null` ID.

## Policy

[`policy.json`](./policy.json) lists every resource and action Serve asks about, with the lowest role that may do it. Roles rank `reader`, `writer`, `maintainer`, `owner`, and each role may do everything a lower role may. `roles` maps each Serve role to the directory's name for it. A test in Serve keeps the file equal to the policy Serve runs.

Deny every service, resource or action you do not know. A missed update then breaks a feature and does not open access.

## What the directory must do

1. **Check the token.** Verify the signature, issuer, audience and expiry. Accept only the asymmetric algorithms your issuer uses, never `none` or HMAC. Answer `401` on all three calls when any of them is wrong, when no user matches the token, and when the user is disabled or deleted.
2. **Link identities safely.** Link a token's `sub` to a user only from a verified token with that `sub`, or through a provisioning path you trust. Never choose the user by email or another claim, unless the identity provider has verified that claim. Link it to one user at most. If you accept several issuers, link the pair of issuer and `sub`. Compare each `sub` and id exactly, byte by byte: some databases ignore case or accents by default. Whoever controls the link controls the account.
3. **Keep ids stable.** Workspace and user ids never change and are never used again, even after deletion. Serve stores them. An alias may change, and names one active workspace at a time.
4. **Show only what the caller may see.** Return the workspaces the token's user belongs to. Decide from the token, not from `user_id`. A platform-wide role shows no further workspaces. When `user_id` is not the token's user, answer `401` or the token's user's own workspaces, never `403`.
5. **Report assigned roles.** `members[].role` is the role assigned in that workspace. Never report a role that comes from a platform-wide or inherited grant. List each workspace and each member once, and leave out people who have not joined or are suspended. Serve refuses an answer that lists one twice.
6. **Mark deactivated workspaces.** Always send `deleted_at`, null or a time. A deactivated workspace has a time or is left out.
7. **Apply changes at once.** A changed membership, role or alias shows in the next call. After you move a `sub` to another user, Serve can use the old user for up to one hour.
8. **Decide for the token's user.** Answer a decision only as `200` with a boolean `allowed`.
9. **Accept new fields.** Ignore JSON fields you do not know. Serve may add some.
10. **Keep answers private.** Send `Cache-Control: no-store`, and let no proxy store an answer. `GET /api/users/me` has the same URL for every user.
11. **Limit by user, not by address.** Every call comes from Serve's addresses, so a limit for each address lets one user block all others.

## What Serve does

- It treats every answer other than a well-formed `200` as no decision. A `401` gives the caller `401`. Anything else, a redirect or no answer in 3 seconds gives `503`.
- It never logs a token or the body of an answer.
- It drops deactivated workspaces, roles it does not know, and workspaces that do not list the caller as a member.
- It stores the link between a token's issuer and `sub` and a user id for at most one hour. It stores no membership, role, alias or decision.
- It refuses an action that `policy.json` does not give to the caller's reported role, even when the directory allows it.

## What Serve trusts

**Serve trusts the directory completely** for who the caller is, which workspaces they belong to and which role they have in each. The last rule above limits a wrong decision. It does not limit a wrong role or a wrong user.

The directory receives the access token of every signed-in user. Other services that accept the same audience accept that token too. Point the setting only at a service run by the operator of the identity provider.

Service keys (ADR-019) and programs in `SERVICE_CLIENTS` ([ADR-016](../adr/016-external-directory-authorization.md) decision 11) do not use the directory. A key survives its creator leaving the workspace. Deactivating a workspace in the directory alone leaves keys and programs working. Follow [Deactivating a workspace](#deactivating-a-workspace) to stop them.

## Limiting Serve to named workspaces

Set `ADMITTED_WORKSPACES` to a comma-separated list of workspace ids from the external directory. Ids are case sensitive and may contain letters `A-Z` and `a-z`, digits, `_` and `-`. Serve ignores spaces around each id. A missing external directory, a blank list, an empty entry or an invalid character stops Node at startup. On Workers, the same error gives `500` on `/api/` and `/files`.

People see only their listed workspaces. Someone outside all of them can sign in, sees empty lists and gets `404` for individual resources, just like someone without a workspace. Projects without a workspace are unavailable even to their creators. Programs and GCS and S3 keys follow the same list. A `SERVICE_CLIENTS` entry can name an unlisted workspace but grants no access to it.

To add or remove a workspace without a release, update the whole list. On Workers, run `wrangler secret put ADMITTED_WORKSPACES` and enter the new list. Keep a readable copy because you cannot read the secret back. On Node, change the setting and restart. Check the workspace count in the log.

**Keep the last id in the list.** The list cannot be empty. To stop access to the last workspace, [deactivate it in the directory](#deactivating-a-workspace), revoke its keys and remove it from program entries. While its id stays in the list, queued imports can still finish. To stop them, clear the `upstream` of its buckets before you deactivate the workspace. Never unset the list for this. Unsetting it or rolling back to a release that ignores it admits every workspace again.

Removing a workspace blocks access on the next request under the new settings. It does not revoke keys or remove program entries. Published files and sites, webhooks and running jobs continue. Serve refuses queued imports after asking the source for the object. Issued delivery tokens still work for up to 7 days. An existing upload URL still accepts bytes, but the caller cannot complete the upload.

## Deactivating a workspace

1. Deactivate the workspace in the directory. Nobody can then issue or revoke its keys through the API. If you use `ADMITTED_WORKSPACES`, remove the id unless it is the last one. Keep the last id and follow the steps below for keys and programs. Never unset the list to remove the last workspace, because that admits every workspace.
2. List its service keys, those of the GCS API (`gcs`) and those of the S3 API (`s3`). This changes nothing:

   ```sh
   # Cloudflare: wrangler.prod.toml stands for a wrangler configuration that holds your database's id
   npm run keys:revoke -- --d1 reearth-serve --remote --config wrangler.prod.toml --workspace <workspace id>
   # Node
   npm run keys:revoke -- --sqlite <SQLITE_PATH> --workspace <workspace id>
   ```

3. Check the workspace and the projects in the list, then run the same command with `--revoke`. The next request with one of the keys is refused, and so are the access tokens and signed URLs of either API made with it. Running it again changes nothing. It fails when the id is not in the database, and when the database is older than the script and lacks a table of keys.

4. Take the workspace out of every entry of `SERVICE_CLIENTS` that names it, and deploy. Remove an entry that has no other workspace. This prevents access if you later admit the workspace again.

`--key <key id>` in place of `--workspace` selects one key. The script needs access to the database and prints ids, names and counts, never key material. A revoked key stays revoked when the workspace is restored; issue a new one then.

Service keys are the only credential Serve issues that can act for a workspace. It issues no personal tokens, and a user's own access token stops working for the workspace as soon as the directory drops it. The following continue after key revocation or removal from `ADMITTED_WORKSPACES`.

- **Delivery tokens that are already signed.** Each reads restricted files until it expires, at most 7 days after it was issued. The keys in `DELIVERY_TOKEN_KEYS` belong to the whole server: removing one ends every token it signed, those of other workspaces included.
- **Public and password-protected files, and sites.** They stay readable as before.
- **Upload URLs that are already issued.** A client can store bytes with one for up to 24 hours. An upload that is not completed is never served, and nobody can complete it without access to the project. Until it expires, a single `PUT` URL that was issued without a declared `sha256` can also replace the bytes of the file it uploaded (see [ADR-017](../adr/017-content-addressed-blobs-and-integrity.md)).
- **Webhooks.** An endpoint still receives the events of its project. Its secret signs what Serve sends and gives no access to Serve.
- **Running jobs.** Jobs that already started continue.

## Moving to another directory or issuer

Set `EXTERNAL_DIRECTORY_URL`, `OIDC_ISSUER_URL` and `OIDC_AUDIENCE` in one step. On Workers, `npx wrangler secret bulk` sets several secrets at once. Between separate changes, signed-in requests fail.

Stored projects hold workspace and user ids of the old directory. Start on fresh Serve data, or replace every stored id with its counterpart before the switch. An id that you leave in place makes its project unreachable, or gives it to the workspace that has the same id in the new directory. Public files stay public. Service keys keep working in admitted workspaces until you revoke them. Update the ids in `ADMITTED_WORKSPACES` and the workspace ids and subjects in `SERVICE_CLIENTS` in the same step.

## The contract suite

The suite calls a directory with Serve's own client and checks the rules above. Run it in the directory's CI:

```sh
E2E_DIRECTORY_FIXTURE=/path/to/fixture.json npm run test:directory-contract
```

Seed the directory first, then write the fixture file. The suite fails when the file is missing, when a field is missing, or when the directory does not answer. Every field is required:

| Field | Content |
|---|---|
| `origin` | Origin of the directory, on `localhost`, `127.0.0.1` or `[::1]` only |
| `workspace` | `id` and `alias` of an active workspace |
| `members` | `owner`, `admin`, `editor` and `viewer` of that workspace, each with `id` and `token` |
| `viewerWithPlatformRole` | A `reader` of the workspace who also holds a higher platform-wide role. If the directory has no such roles, use another plain `reader`. This user belongs to neither the deactivated workspace nor the outsider's |
| `memberOutsideContract` | A member whose role is not one of the four. If the directory has no other role, use a user who is not a member |
| `removedMember` | A user who was a member and was removed |
| `deactivated` | `workspaceId` of a deactivated workspace and its `member` |
| `outsider` | A user who is not a member, with the `workspaceId` of their own active workspace |
| `disabled`, `unknown` | `token` of a disabled or deleted user, and of a `sub` with no user. Both tokens are otherwise valid |
| `invalid` | Tokens of one of the `members`, each with one defect: `badSignature`, `wrongIssuer`, `wrongAudience`, `expired` (more than 10 minutes ago). Sign all but `badSignature` with the key the directory accepts. Otherwise the directory refuses them for the signature, and the suite cannot tell |

The suite does not check whether a platform-wide role changes a decision. Serve's role floor stops such a decision, but the directory's other clients have no such protection. The suite also does not check that you refuse HMAC tokens, that an alias names one active workspace, or that suspended people and people who have not joined are left out. It cannot see everything either. Test these in the directory itself: how a `sub` is linked to a user, that `sub` is compared exactly, that ids are never used again, that a change shows in the next call, that no proxy stores an answer, and how you limit requests.

In the directory's CI:

- Check out Serve at a full commit SHA. Use `persist-credentials: false` on every checkout, your own included, and give the job `contents: read` and no secrets. Use tokens from a test issuer that lives as long as the job.
- Add a second job on a schedule against Serve's `main` branch, so that a change in Serve shows up before you update the SHA. Give it the same limits. It runs code you have not pinned and can write to the Actions cache, so no job with secrets may restore a cache in that repository.

Serve runs the same suite against its mock directory in `npm run test:e2e:directory`. There it also plants at least one fault for each rule and checks that the suite reports it. That proves the suite. It says nothing about any other directory.
