# ADR-022: One Log Line per Request

- **Status:** Proposed
- **Date:** 2026-12-28
- **Related:** ADR-012 (portability), ADR-014 (asset access control), ADR-016 (external directory)

## Context

An operator cannot see how long each type of request takes, or what it waits for. The logs that a platform writes by itself hold the address of each request. An address of Serve names an asset, a file, a bucket or a site, and it can carry a delivery token. So it is of little use for counting by type, and it is a risk to keep.

`AUTHORIZATION_SLOW_LOG_MS` (ADR-016) shows the time of one kind of decision only.

## Decision

With `REQUEST_LOG` set to `"true"`, Serve writes one line of JSON for each request, on Cloudflare and on Node. Unset writes none. Any other value is a configuration error.

```json
{"event":"request","surface":"api","route":"/api/v1/assets/:id","method":"GET","status":"2xx","ms":212,"db":{"calls":3,"ms":180},"store":{"calls":0,"ms":0},"kv":{"calls":1,"ms":12},"queue":{"calls":0,"ms":0},"at":"SIN"}
```

| Field | Value |
|---|---|
| `surface` | `api`, `site`, `objects`, `gcs`, `s3`, or `none` when no app of Serve saw the request |
| `route` | The pattern that the code registered for the handler that answered, or `none` |
| `method` | One of the seven methods that Serve knows, or `other` |
| `status` | The class of the status, `1xx` to `5xx` |
| `ms` | The time until the response headers were ready |
| `db`, `store`, `kv`, `queue` | How many calls the request made to the database, the object store, the key-value store and the queues, and for how long at least one of them was open |
| `file` | Where the file that the request found is: `file` (an upload as it was stored), `archive-entry` (an archive read in place), `extracted-entry` (the extracted objects of an archive), `upstream` (a bucket's upstream store) or `thumbnail`. Not there when no file was found |
| `access` | On `/files` and on a site, who may read the asset (ADR-014): `public`, `password` or `restricted`. Also there when the request was refused |
| `directory` | With an external directory (ADR-016), the same two numbers for `me` (who the caller is), `list` (the caller's workspaces) and `check` (one decision). Only the calls that the request made are there |
| `dbRegion` | On Cloudflare, the region of the D1 database that answered: `WNAM`, `ENAM`, `WEUR`, `EEUR`, `APAC` or `OC` |
| `at` | On Cloudflare, the three-letter code of the location that took the request |

### 1. The line is closed

Every field is a number or a word from a fixed list. No field can hold a path, an ID, a name, a header, a host, an address, a user or the text of an error. A value outside its list becomes `other` or `none`, or is left out. A new field must keep this rule.

The route is the registered pattern, never the address with parts removed. Removing parts fails open: an address of a new shape would be logged as it is.

`runtime/request-log.test.ts` holds the rule. It puts one word into everything that a caller can choose, sends the types of request on both runtimes, and fails when a line holds that word or anything outside the lists.

### 2. Calls are counted at the ports

`adapters/measured.ts` wraps the ports of ADR-012, and each composition root applies it once. The stores above the ports do not know of it. When the setting is off, the ports are not wrapped.

A batch is one call. Calls that overlap count their common time once, so the time of a kind is never more than the time of the request. On Node the key-value store and the queues are tables. They still count as `kv` and `queue`, so a line means the same on both runtimes.

### 3. A request finds its own times through `AsyncLocalStorage`

Node shares its stores between requests, so a store cannot tell which request called it. Both runtimes have `AsyncLocalStorage`.

### 4. The times are not in a response header

They would tell a caller why a request was refused, such as whether an asset exists.

### 5. The directory is counted in its client

The directory is not a port of ADR-012. All its calls pass through one client, which counts them. The client names them itself, so no address of the directory gets into a line.

## Consequences

- A middleware that answers gives its own pattern. A bad token on the API has the route `/*`, and an unknown API path has `/api/v1/*`.
- A request to a site host that is answered, or fails, before the site app sees it has the surface `api` and the route `/*`. Examples are an unknown site, a disabled site and a lookup that fails. A request that a storage host refuses, or fails, before its app sees it has the surface of that host and the route `/*`.
- On Node, a body that is too large is refused before any app sees it, so its line has `none` for both.
- On Cloudflare, a request that fails because a setting is wrong has no line. The error log names the setting.
- The S3-compatible API has one route, `/*`. Its operations differ only by `method`.
- A Worker's clock moves only when it waits for I/O. `ms` there does not hold processor time.
- A `put` of an upload lasts as long as its body takes to arrive, so `store.ms` of an upload is mostly the client's connection.
- Not in the line: the time to send the body, the calls that a body makes while it is sent (a long file list reads its index then), work that goes on after the answer (a delete clears the stored files then; a call that began before the line was written still counts), requests to other services such as an identity provider or an upstream store, the web pages, which these apps do not serve, and on Node the object store calls that a container makes through Serve.
- `file` says what was found, not what was sent. A `304` and a `416` have it too. An archive entry that is there but cannot be read, such as an encrypted one, does not. The `404.html` of a site does not, and neither does an answer of the S3-compatible API that opens no file, such as a `304` and most `HEAD` requests. A copy has the kind of its source.
- The hosts for GCS, S3 and objects have no `access`. GCS and S3 decide by bucket and credential. On the objects host, a key that names no object can lead to the asset beside it, whose mode would be wrong for the answer.
- An object that comes from an upstream store has `"file":"upstream"` and the route of the lookup in Serve that came first. The time of the upstream is in `ms` only.
- A request that waits for something that another request is already reading, such as an archive index or the ID of the same caller in the directory, shows that wait in `ms` only.
- `me`, `list` and `check` follow one another in a request, so their times add up to the time that the directory took. In a request without a body, `list` starts before anything needs it. It can then overlap with `db`, `store` and `kv`, so do not add it to them. If the answer is ready first, `list.ms` ends there, and the request did not wait for the list. To see how fast the directory is, use the lines that also have `check`.
- On Node, a request to the public port from a container has no line. It is refused before Serve handles it.
- On Node, the scheduled run at `/internal/cron` has a line without the calls that empty the queues and sweep the key-value table.
- The line does not replace the logs of the platform. On Cloudflare the platform's own entry for a request, with its address, stays until an operator turns it off.
- `event`, `ms` and the names of the fields are what an operator's queries depend on. Changing one is a breaking change of the log.

## Alternatives

- **Timing in each store class.** About twenty places, and a new store would be missing from the line without anyone noticing.
- **The platform's own logs or traces.** They hold the address, and Node has none.
