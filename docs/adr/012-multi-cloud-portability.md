# ADR-012: Multi-Cloud Portability via Ports and Per-Cloud Composition Roots

- **Status:** Accepted (2026-12-26). It has not run on a real AWS or Google Cloud
  account yet. Temporary R2 credentials for containers (`R2_SCOPED_CREDENTIALS`) are
  off by default and not yet tried on R2. Adapters for managed queues are not built
- **Date:** 2026-09-09
- **Deciders:** @rot1024

## State of the code (2026-12-25)

All steps of the migration order (§5) are built. The Node runtime runs the API,
file delivery, archive extraction and thumbnails without Cloudflare, on one
machine with Docker, on AWS or on Google Cloud. The
[self-hosting guide](../self-hosting.md) says how. It has not run on AWS or Google
Cloud yet.

| Part | State |
|---|---|
| Ports, one composition root per runtime, provider code outside `core/` (§1) | Built. `tsc -p tsconfig.core.json` compiles `core/` without Workers types |
| `SqlClient` on D1, on `node:sqlite` and on a libSQL server (§3) | Built. The SQL suites run on all three |
| `JobQueue` on Cloudflare Queues and on a SQL table (§4) | Built |
| `KeyValue`, `Limits`, DNS and custom-hostname ports (§2) | Built |
| Node runtime with `POST /internal/cron` (§5, step 7) | Built for `/api/*` and `/files/*`. The UI is not served |
| S3 storage and presigned URLs off Cloudflare (§2) | Built, for any S3-compatible store set in `OBJECT_STORE_*`. Unset, files stay in memory and presigned uploads are off. An incomplete configuration stops startup |
| Container launcher off Cloudflare (§2, §6) | Built for Docker, ECS and Cloud Run. The Docker one is tested with real containers, the other two against the documented shapes of the clouds' APIs |
| Thumbnails on Node (§7) | Built. Small images in the server, large ones in a container |
| `R2_*` container variables (§5, step 2) | Gone. Containers get `OBJECT_STORE_*` only, and the thumbnail container on Cloudflare gets signed URLs instead |
| AWS and Google Cloud composition roots and Terraform (§5, step 8) | Built. They pass validation, a security scan and plans against a mock provider. Nobody has applied them yet |

### What accepting this ADR commits us to

1. **No provider code in `core/`.** A new feature reaches a cloud service
   through a port, with an implementation for Cloudflare and an answer for
   Node: a real one, or a clear "not available".
2. **SQLite is the only SQL dialect.** No Postgres. A customer who requires a
   managed Postgres would need a new decision.
3. **Hrana over HTTP is the off-Cloudflare database**, with self-hosted sqld
   first. One primary instance, run by the operator.
4. **Multi-row writes are one atomic `batch()`.** No interactive transactions.
5. **Off Cloudflare, queues are a table drained by a cron call.** Managed
   queues come later, behind the same port.
6. **The Node runtime stays working.** Its e2e suite runs in CI on every
   change.

It does not commit us to serving the UI from Node, or to operating a deployment
on AWS or Google Cloud ourselves.

**What these two runs do not test.** CI runs the e2e suite on the Node runtime and on
the local Cloudflare runtime (`npm run test:e2e:dev`). Neither run has
credentials for an object store, so presigned uploads and extraction in a real
container are not tested there. Site hosts are tested on the Node runtime only.

## Context

Re:Earth Serve is built on Cloudflare (Workers, R2, D1, KV, Queues, Containers). Some target customers, notably government and enterprise procurement, require deployment on AWS or Google Cloud. We want to support that without maintaining a second implementation.

Two things about the code at the time of writing (2026-09-09) shaped the decision. The paths are from before the move to `core/`:

1. **The domain layer is already provider-agnostic.** Use cases depend on interfaces (`MetadataStore`, `VersionStore`, `FileStorage`, `JobStore`, `ContainerLauncher`, ...) declared in each module's `repository.ts`. Cloudflare types (`R2Bucket`, `D1Database`, `KVNamespace`, `MessageBatch`, `Queue`) appear only in `worker/infra/*`, the composition root `worker/app.ts`, the entrypoint `worker/index.ts`, the queue/cron handlers (`extraction/handler.ts`, `thumbnail/handler.ts`, `cleanup/handler.ts`), and the JWKS cache in `auth/middleware.ts`.
2. **The D1 layer uses a very small API surface.** `infra/d1.ts` (about 1,100 lines of SQL) uses only `prepare().bind().first()/all()/run()`. No `batch()`, no D1-specific metadata. The SQL itself is plain SQLite (`INSERT OR REPLACE`, `ON CONFLICT`, `RETURNING`, `json_extract`).

The archive extractor and thumbnail containers already speak the S3 API through `aws-sdk-go-v2`, so they run against S3, GCS (HMAC interop) and R2 with an endpoint change.

What is *not* portable is Cloudflare's value proposition itself: zero-egress R2 and edge execution. The AWS/GCP variant is therefore positioned as a self-hosted deployment with the same API and CLI, not as a cost-equivalent one.

## Decision

### 1. One core, one set of ports, one composition root per cloud

```
core/                    domain models, use cases, port interfaces
adapters/
  cloudflare/            R2, D1, KV, Queues, Containers
  sql/                   repositories on every runtime; queue and KV off Cloudflare
  memory/                in-memory storage and local SQLite, for Node and tests
  s3/                    file storage and presigned URLs on an S3-compatible store
  doh/  webcrypto/       DNS-over-HTTPS, delivery-token signing, on every runtime
  libsql/                Hrana client, for sqld and compatible servers
  container/             what every launcher off Cloudflare shares (§6)
  object-gateway/        the store as one run may see it (§6)
  docker/                containers on a Docker host
  aws/                   ECS RunTask, keys of the task role
  gcp/                   Cloud Run Jobs, tokens of the service account
runtime/
  cloudflare/index.ts    fetch / scheduled / queue  → createApp(buildDeps(env))
  node/index.ts          @hono/node-server, POST /internal/cron, queue poller
  aws/  gcp/             the Node runtime with that cloud's `Platform`
deploy/
  docker/  terraform/    image, Compose files, one module per cloud
```

`createApp(deps: Deps)` takes its dependencies as one object (`core/types.ts`). Queue and cron handlers receive the same `Deps` instead of constructing adapters from `env`. Only `runtime/<cloud>/` and `adapters/<cloud>/` may import provider SDKs or provider types.

A cloud's composition root is the Node runtime plus a `Platform`
(`runtime/node/platform.ts`): the launchers it offers, where the store's keys come
from, and reasons not to start there. On AWS and Google Cloud the server refuses to
start without a remote database and a bucket, because the machine's disk is lost
when it stops. The clouds are called with plain signed requests. The few calls
needed do not justify an SDK in the server.

### 2. Ports and their implementations

| Port | Cloudflare | AWS / GCP | Notes |
|---|---|---|---|
| `FileStorage` | R2 binding | S3 / GCS via S3 API (`aws4fetch`) | `FixedLengthStream` stays inside the R2 adapter |
| `PresignedUrlGenerator` | SigV4 (`aws4fetch`) | same code, different endpoint | GCS via HMAC keys |
| `SqlClient` (new) | D1 | **Hrana over HTTP** (`@libsql/client`) | SQLite dialect fixed; see §3 |
| `KeyValue` (new, wraps `SessionStore`, `UploadSessionStore`, JWKS cache) | KV | SQL table with `expires_at` + cron sweep | Removes one managed service on non-CF |
| `JobQueue` (new) | Queues | SQL-backed outbox polled by cron | See §4 |
| `ContainerLauncher` | Durable Object + Containers | ECS Fargate `RunTask` / Cloud Run Jobs | Docker on one machine. See §6 |
| Scheduler | cron trigger | A small ECS service / Cloud Scheduler starting a Cloud Run job → `POST /internal/cron` | `handleScheduled(deps)` unchanged. See §8 |
| `DnsResolver` (new) | DNS-over-HTTPS (`adapters/doh/`) | the same adapter | One `fetch`, so one implementation runs everywhere; `node:dns` would have been Node-only (ADR-013 B5) |
| `CustomHostnameProvisioner` (new) | Cloudflare for SaaS custom hostnames | `NoopProvisioner`: the operator terminates TLS | Certificates for customers' own domains, the most platform-specific thing in ADR-013 (B5) |
| `Limits` (new) | `SubrequestBudget` = 1000 | effectively unbounded | Cloudflare-only constraint becomes configuration |
| HTTP runtime | Workers | Hono on Node (Cloud Run / ECS / Docker) | API and files only. The UI is not served on Node |

**Container credentials.** Both containers accept `OBJECT_STORE_*` keys. On Cloudflare:

- The thumbnail container gets no key. It touches one source and four known outputs, so the Worker signs a URL for each (ADR-009 §4).
- The archive extractor writes `files/<entry path>`, and it learns the entry paths only by reading the archive. It also reads, writes and deletes its checkpoint, entry list, manifest, container index, repacked copy and log under `_archive/`, and uses multipart uploads. Presigned URLs cannot name those objects in advance, so it gets a key.
- Hash verification (ADR-017 §2) runs in the extractor's image and gets a key too, although it only reads one object.

`R2_SCOPED_CREDENTIALS` decides which key. Unset or `"false"`, it is the Worker's own key for the whole bucket. With `"true"`, each run gets [temporary R2 credentials](https://developers.cloudflare.com/r2/api/s3/temporary-credentials/) that the Worker signs with its own key, without a call to Cloudflare:

| Run | Credential | Operations | Objects |
|---|---|---|---|
| Extraction | For its files | Get, head, put, delete, multipart | Keys under `files/` and `_archive/` of its asset or version |
| Extraction | For the archive | Get, head | The archive |
| Verification | One | Get, head | The object to hash |

- **Scope.** The prefixes come from the rule that the run grant is checked with (§6). An extraction has two credentials because R2 allows the same operations on every object that one names, and an archive stored by hash can belong to several assets. No run can list or copy.
- **Life.** Credentials end with the grant, 25 hours after the launch. A container is stopped after 24 hours, and the hour on top covers a slow start and that check. If a run lives longer, R2 refuses its requests and Serve refuses its reports. It ends without a result, the cron starts the job again as it does for a lost container, and the next run gets new credentials and continues from the last checkpoint.
- **No fallback.** If the setting has another value, or `R2_S3_ENDPOINT` is not R2's own address, no extraction or verification container starts. The Worker logs the reason at each try. After one to two days the job is out of retries and is marked as failed, so watch the log after a change.
- **Order.** The extractor's image must be live first. An older image ignores the session token, and R2 then refuses every request. A container that runs while the setting is turned on keeps the Worker's key until it ends.
- **What stays open.** Credentials are valid until they end, also after the job is over. Only revoking the Worker's key ends them earlier, and that ends all of them. Nothing limits how much a run stores.

**This was not yet tried on R2.** Tests compare the claims with the example in Cloudflare's documentation, and complete runs against a local store that checks signatures and enforces the documented rules for operations and keys. A trial extraction must show three things before the setting is turned on for good:

1. R2 refuses a request for a key under another prefix.
2. A multipart upload works.
3. A delete works.

For the first point, also try a key that leaves the prefix with `../`, plain and as `%2e%2e%2f`. The documentation does not say how R2 reads such a key. It must refuse it or keep it as a literal name.

Also verify the hash of an object over 32 MiB, because the Worker hashes smaller ones itself.

The first run also shows how R2 answers for an object that does not exist, because it looks for a checkpoint. The extractor needs a 404. The documentation does not say whether a credential that cannot list gets a 403 instead.

A gateway in the Worker, as Serve has off Cloudflare (§6), would end access with the job and could count bytes. But every extracted byte would pass through the Worker, so it is not built.

### 3. `SqlClient`: SQLite dialect, Hrana on the wire

```ts
export interface SqlClient {
  execute(sql: string, args?: SqlValue[]): Promise<{ rows: Row[]; rowsAffected: number }>;
  /** Executes all statements atomically. No interactive transaction: D1 offers only batch(). */
  batch(statements: { sql: string; args?: SqlValue[] }[]): Promise<{ rows: Row[]; rowsAffected: number }[]>;
}
```

- The SQL dialect is **SQLite, and only SQLite**. The existing SQL strings are not rewritten.
- On Cloudflare the implementation wraps D1.
- Off Cloudflare the implementation is `@libsql/client` speaking **Hrana over HTTP**. The initial server is self-hosted `libsql-server` (sqld, MIT); sqld has a single primary, so it runs as its own service with one instance. Any server that implements Hrana can replace it later without touching Serve, and the single-instance constraint belongs to sqld, not to the port. The migration path at every step (D1 → sqld → a later Hrana server) is a SQLite file: `wrangler d1 export` produces one, and sqld's database file is one. An export has no migration ledger (ADR-020), so `npm run db:adopt` compares its schema with the one the migrations make and records them. It refuses a copy that differs. Given the export itself, it first loads that into an empty database.
- The adapter uses only `execute` and `batch`. The client library sends `store_sql` inside each `batch`, so a server has to support that extension. It uses no cursors.
- Every sqld that this repository starts writes its log back on a timer (`SQLD_CHECKPOINT_INTERVAL_S=10`), because with the default, after commits, many parallel writes can stop all writes ([libsql#2286](https://github.com/tursodatabase/libsql/issues/2286)). The setting can go once the image has the upstream fix. The timer also rebuilds the database file after a large delete, so the Compose file and the cloud modules set `SQLITE_TMPDIR`, which puts the temporary copy on the data disk instead of the in-memory `/tmp`.
- A write whose answer is lost is reported as `WriteOutcomeUnknown` and never repeated. Reads, and writes known not to have run, are tried up to three times.
- The server requires a token unless the database is on loopback, and `https` unless `DATABASE_ALLOW_HTTP=true`.
- `batch` is part of the port from day one, and it is deliberately non-interactive: D1 has no `BEGIN`/`COMMIT` across requests, only an atomic `batch()`, and Hrana's `batch` matches it. Use cases already avoid read-then-write atomicity (version numbers are assigned inside the `INSERT`, storage usage is updated with `total_size + ?`), so a statement list is enough. Multi-statement writes (asset + version + storage usage on upload, job + version on completion) go through `batch`. On D1 this makes them atomic; on a Hrana server whose commit is a durable round trip, it turns N round trips into one.

### 4. `JobQueue`: outbox first, managed queues as an adapter slot

```ts
export interface JobQueue<T> {
  send(message: T, options?: { delaySeconds?: number }): Promise<void>;
}
export interface QueueMessage<T> {
  body: T; attempts: number;
  ack(): void; retry(options?: { delaySeconds?: number }): void;
}
```

Off Cloudflare the implementation is a `queue_messages` table drained by the cron endpoint (`adapters/sql/queue.ts`). A claim is a lease of 25 minutes, renewed while the work goes on: it counts an attempt and hides the row. The cron claims one message at a time and settles it at once. `ack` deletes the row and `retry` makes it due again, both only while the claim still holds. A renewal replaces only an end of that lease, and a retry never takes such an end as its time, which can move the retry by a few milliseconds. So a renewal that reaches the database late leaves the retry as it is, as long as the server's clock does not go back. A message whose process died comes back when the lease ends, so delivery is at least once, as on Cloudflare Queues, and consumers have to accept a message twice. After its last attempt (20 for extraction, 5 for thumbnails) a message is removed and its ID is logged.

Without an extractor configured, the consumer retries every extraction message after five minutes. Otherwise it reads the job again, even on a repeated delivery. It acknowledges the message without starting a run if the job is missing, is for another task, has completed, or has failed for good. Both the retry endpoint and the cron set the job to `pending` before sending a new message. If the asset is deleted between the check and the launch, one run may still start. The extractor stops on its own when it sees that the asset is gone.

The extraction and thumbnail queues carry only "launch a container / generate thumbnails, with retry and backoff". Webhook deliveries (ADR-007) keep a row of their own for what is still owed. SQS / Pub/Sub adapters fit the same port and are added when throughput demands it.

### 5. Migration order

1. `createApp(deps)`; queue and cron handlers take `deps`; the JWKS cache takes a cache interface instead of `env.KV`. No behavior change on Cloudflare.
2. Rename container env vars (`R2_*` → `OBJECT_STORE_*`); keep the old names as fallbacks for one release. Both sides have known the new names since then, so a Worker and a container image of different releases work together after the removal.
3. Introduce `JobQueue` and `QueueMessage`; wrap Cloudflare Queues.
4. Introduce `SqlClient`; wrap D1. Route multi-statement writes through `batch`. Add an in-memory SQLite implementation so the repository layer is unit-tested without D1.
5. Introduce `KeyValue` and `Limits`.
6. Move directories (`worker/` → `core/`, `adapters/cloudflare/`, `runtime/cloudflare/`) in one import-only change, after steps 1–5 so it does not conflict with them.
7. Add `adapters/memory/` and `runtime/node` (Hono on Node, `POST /internal/cron`, SQL-backed queue and key-value), and run the e2e suite against them. API and file delivery first; React Router SSR on Node follows.
8. Add `adapters/aws/`, `adapters/gcp/`, and Terraform per cloud.

All steps are done. The UI on Node (end of step 7) was dropped: it is out of scope.

### 6. Containers read untrusted files, so a run gets only what is its own

A container parses archives and images from strangers. We assume that one can be
taken over, and give it nothing that is worth more than its own run:

- **A grant per run.** Serve signs a short statement of what the run is: its kind,
  asset, version, job and end. The container uses it as the bearer of its callbacks,
  and as an S3 key pair. Serve checks it against the job's row at every callback.
  A grant cannot be used for another job, or to call the cron.
- **The store through Serve.** The key pair works only on the object gateway, an
  S3 endpoint in Serve (`/internal/object-store`). A run may read its source, and
  write under its own output prefix. It cannot list, delete or read others. No
  container off Cloudflare holds a key of the store. The gateway counts what
  all runs of a job store: twice what the extractor lets that archive expand to and
  16 GiB more, in at most 4 million writes, and 64 MiB in 16 writes for each
  thumbnail run. An extractor built with higher limits still meets these. Each server
  counts in its own memory, so a restart, or several servers, allow a multiple of that.
- **No way out.** Runs have no internet access, no root, no capabilities, no host
  mounts and a read-only file system where the platform offers one, with limits on
  memory, processor and time. Cloud Run does not offer a read-only file system.
- **A port for internal paths.** Containers and the cron use `INTERNAL_PORT`, which
  answers nothing else, whatever host a request names. The public port refuses those
  paths. Without this, a container could name the public host and invent the
  `X-Forwarded-For` entry of a proxy that it did not pass. On AWS, security groups
  keep jobs off the public port. Docker cannot limit ports, so the server asks for
  the addresses of the jobs' network at startup and refuses them there. Cloud Run
  gives a service one port. There, two services run from the same image, and
  `SERVE_SIDE` tells each whether it answers clients or internal paths. The internal
  one takes no traffic from outside, and jobs reach it through an internal load
  balancer at the only address open to them. A host name does not decide this,
  because a load balancer in front may pass on any name that a client sends. Google's
  shared addresses would have led to every Cloud Run service.
- **Reports are input too.** A status report has at most 64 KiB and a strict schema.
  The end that a run reports is final for that run, because a job that reopened
  itself would reopen its access to the files. The job records the start of its last
  run, which the grant holds. Once a later run has reported, an earlier one is refused.
  Only when Serve gave up on a silent run may that run still report its end. A state is
  written only over the state it was decided on, so of two reports at once one is
  judged again. The exception is the verdict on a hash, which is written over any
  state: it is right, or the upload is gone, whatever another run reported. An upload
  that is still open when its run ends is not stored. The cron stops a container that stays
  two minutes after its job ended. One that is silent for half an hour gets five more minutes, because a report from it shows that only Serve was away.

The Docker launcher needs the Docker socket, which is control of the machine. The
guide says to use a machine for Serve alone. On AWS, jobs have a cluster of their
own, so the server's right to stop tasks does not reach itself, and it can pass on
only the role that starts jobs. On Google Cloud, its role is limited to the jobs.

`CONTAINER_MAX_RUNNING` limits the runs of each kind. On AWS and Google Cloud the
cloud's own list of runs is the count, and all servers on one database share the
limit. They take turns: a server counts and starts under a lease of two minutes in the
`kv` table, one for each kind.

- Right before the start, the server takes the lease for another two minutes. It starts
  nothing when another server has held the lease since, or when too little of it is
  left once the answer is there. What is left has to cover fresh credentials and the
  start, with 30 seconds for each call, four seconds for the server's own work, six
  seconds until the cloud lists the run, and 30 seconds between the clocks of two
  servers. So the answer may take 20 seconds.
- It gives the lease back when the cloud lists the new run, or after about six seconds.
- A server that finds the lease taken asks again for about ten seconds. It then refuses,
  as it does when all places are taken, and the message is tried again while it has
  attempts left.
- Both waits can take longer, because a call that is under way is not cut short.
- If a server stops while it holds the lease, no run of that kind starts until the rest
  of that lease is over, about two minutes at most.

The limit is not a strict bound. It assumes that no more than 64 seconds pass from the
answer of the lease until the cloud has accepted the start, the server's own work
included. A server that stands still for longer can still start one run too many. More
runs are also possible when the cloud goes on with a call that got no answer in time,
when its list shows the next server a new run later than the wait or than the first
server saw it, or when clocks are further apart. ECS does not promise when its list
shows a new task. Docker lists a container as soon as it exists, so there the
server counts without a lease. That takes one server for each Docker host.

Left as they are, with the reason:

- The S3 gateway endpoint on AWS has no policy. The server may already use only the
  one bucket, and it has other ways out, so a policy would confine nothing.
- Access logs of load balancers and buckets are off. They cost money and hold the
  addresses of clients, so the operator decides.
- The cron on Google Cloud shares the network tag of the jobs. The tag only limits
  where they may connect to, which is the same for both, and nothing may connect to
  either.

Hashing for integrity checks (ADR-017) reads bytes without parsing them, so off
Cloudflare the server does it itself.

On Cloudflare, callbacks use the same grants. The containers there use R2 directly,
because a Worker would have to carry every byte of large archives. §2 says which key
they get.

### 7. Thumbnails on Node

The server makes thumbnails of images up to `THUMBNAIL_MAX_MEGAPIXELS` (16 by
default) with the same codecs as the Worker. Each image gets a thread of its own
with an empty environment and 120 seconds. The size in the file's header decides
whether it is tried, but a header can lie. So each codec's memory is limited to what
an image of the largest allowed size takes, and the decoded size is checked again.
It ends with the image, so an image that breaks a codec cannot affect the next or
the server. One image is handled at a time, so slow images of one uploader delay the others.
An image that runs out of time twice is given up. Larger ones, GIFs, and WebP other
than plain lossy go to a container when there is a launcher, by the same rules as on
Cloudflare (ADR-009). Without one they get no thumbnail, which the log says.

A launcher sees only how a container ended, so the container ends with status 65 for
an image that it would refuse again, and Serve does not start it for that image any
more. Serve then looks which sizes were stored. Cloud Run does not tell the status,
so there such an image is tried as often as any other failure.

### 8. The cron and the schedulers of the clouds

`bin/tick.mjs` calls the cron endpoint. With Docker and on AWS it runs all the time
and calls every minute. On Google Cloud, Cloud Scheduler starts it as a job.
EventBridge and Cloud Scheduler can both send a request themselves, but would need
the secret in their configuration, and Terraform would then keep it in its state.

A server cannot see whether something calls its cron, or whether its Worker has a
trigger. `CLEANUP_SCHEDULED=true` says so, next to each cron that this repository
ships. Without it, failed jobs answer `willRetry: false`.

### 9. Requests on one process

On Cloudflare the platform limits what one request can do to others. On Node one
process serves everyone. Only the routes that take files read a body as a stream.
Every other body is read up to 2 MiB before the app sees it, before sign-in too. It has 30 seconds to arrive, and all that arrive at once may hold 128 MiB.

## Alternatives Considered

### A. Provider-shaped shims (fake `R2Bucket` / `D1Database` / `Queue` for AWS)

Implement Cloudflare's binding types on top of S3, Postgres and SQS so that `createApp(env)` and the handlers stay untouched.

**Rejected.** It is the smallest diff, but it imports Cloudflare semantics into every cloud: KV's eventual consistency, D1's `prepare/bind` shape, the 1000-subrequest budget baked into `cleanup/handler.ts`, Queues' batch/ack model. Each shim is a partial emulation whose gaps surface as production bugs on the cloud we test least. The port-level cut is barely larger and gives each adapter its native semantics.

### B. Postgres as the non-Cloudflare database, via a dialect shim

Keep the SQL strings and translate at the driver (`?` → `$1`, `INSERT OR REPLACE` → `ON CONFLICT DO UPDATE`, JSON functions).

**Rejected.** Two dialects behind one string means silent divergence: `INSERT OR REPLACE` deletes-then-inserts in SQLite and fires delete triggers; `json_extract` and `->>` differ in return types; `RETURNING` and upsert edge cases differ. Every query would need a test on both engines, doubling the matrix for the layer with the most code. Fixing the dialect to SQLite and varying only the transport keeps one set of SQL semantics.

### C. Query builder / ORM (Kysely, Drizzle) with per-cloud dialects

Rewrite `infra/d1.ts` (now `adapters/sql/stores.ts`) against a builder that emits SQLite or Postgres.

**Rejected for now.** It is a rewrite of the largest file in the codebase to solve a problem §3 solves with a transport change, and builders still leak dialect differences for upserts and JSON. Revisit if a Postgres-only requirement appears (for example a customer mandating RDS). The `SqlClient` port does not preclude this; a builder would sit above it.

### D. DynamoDB / Firestore for metadata off Cloudflare

**Rejected.** ADR-003 moved metadata off a key-value store precisely because index lists raced, counters were not atomic and ad-hoc queries were impossible. Reintroducing a KV-shaped store on other clouds reintroduces those problems there.

### E. S3-API-only `FileStorage`, dropping the R2 binding

One adapter everywhere, since R2 speaks S3.

**Rejected.** The binding needs no credentials in the Worker, has no request signing overhead, and is the path exercised in production. The S3 adapter is written anyway for AWS/GCP and can target R2 as a fallback; keeping both costs nothing.

### F. Managed queues (SQS / Pub/Sub) as the first non-Cloudflare queue

**Deferred.** They add a service, per-cloud IAM and a second consumer runtime for a workload of a few messages per minute. The outbox reuses the cron and the recovery logic that already exists for stuck jobs. The port keeps the slot open.

### G. Hrana server as a sidecar of every app instance

Run the SQL server on `localhost` next to each Serve instance (the usual sidecar layout).

**Not chosen as the default; kept as an option.** Serve scales horizontally, so N app instances would mean N Hrana servers writing one database. Whether that is a problem depends on the server: sqld has one primary and cannot run this way at all, while a server that arbitrates writes through object storage (conditional creates with fencing) stays correct under multiple writers and only pays for the losers' retries and rebuilds. So the layout is a cost question for the target server, not a correctness one. The default is a separate service with a small instance count, because it works for every Hrana server and keeps the SQL server's scaling independent of Serve's; a sidecar can be adopted per deployment once the backend supports it and the churn is measured.

### H. Run the Worker on other clouds via `workerd`

**Rejected.** `workerd` provides the runtime, not the bindings. R2, D1, KV, Queues and Containers have no equivalents outside Cloudflare, so the adapter work is identical and `workerd` only adds an unusual runtime to operate.

### I. Separate repository or fork per cloud

**Rejected.** Every feature would be implemented three times and drift immediately. The whole point of the port layer is that features land once in `core/`.

## Consequences

**Positive**

- Provider code is confined to `adapters/<cloud>/` and `runtime/<cloud>/`; `core/` compiles without `@cloudflare/workers-types`.
- The e2e suite runs against `runtime/node` + `adapters/memory/` with no cloud credentials, in CI on every change. Presigned upload and container tests are skipped there. A separate CI job runs the S3 adapter, and the Node runtime on it, against an S3-compatible server. Another runs the SQL and blob suites (`npm run test:libsql`) and the e2e suite (`bash scripts/test-libsql.sh -- npm run test:e2e:node`) against sqld. `npm run test:docker`, with real containers, runs only by hand.
- SQL stays a single dialect. The off-Cloudflare database backend can change (any Hrana server) without a Serve release.
- Asset create, version create, job status, asset delete and version delete are atomic on every runtime, including D1 (`AtomicWrites`, `adapters/sql/writes.ts`). The expiry cleanup puts several of the same asset deletes in one atomic write.

**Negative**

- A directory move (`worker/` → `core/`, `adapters/`, `runtime/`) touches most imports once. It is mechanical but noisy in review.
- Off Cloudflare, every SQL write is a network round trip to a separate service rather than a binding call. Serve's write rate is low (asset creation, a job heartbeat every two minutes, storage-usage updates), so this is acceptable, but it is why `batch` is mandatory for multi-statement writes.
- The outbox queue has cron-tick latency (tens of seconds) instead of Queues' near-immediate dispatch. Acceptable for extraction and thumbnails; an adapter for a managed queue, which is not built, would be the escape hatch.
- Zero egress and edge execution are not reproduced. Documentation must state that the AWS/GCP deployment has different cost characteristics.

**Neutral**

- Cloudflare remains the primary deployment. CI runs the e2e suite on both runtimes. AWS/GCP adapters need their own periodic e2e runs against real infrastructure.
- Terraform per cloud is new operational surface. The modules create a complete deployment with nothing reachable from outside by default, and never handle a secret's value.
- sqld needs a disk with file locks, so in both clouds it runs on a machine of its own, not on the container service. That machine is a single point of failure. A restart takes Serve down for its duration.
- Presigned URLs made with the keys of an AWS role end with those keys, also when their own time is longer.
- Cloud Storage is used through its S3 interface with an HMAC key, the one long-lived key left in a cloud deployment.

## Follow-ups

- Per-tenant databases (one SQLite database per workspace) would map cleanly onto the existing scope clause in `adapters/sql/stores.ts` and onto Hrana's path-per-database addressing, but cross-workspace listing (`accessibleByUser`) and anonymous-session assets need a directory database. Decide in a separate ADR once the Hrana backend is in place.
- Webhook delivery (ADR-007) uses `JobQueue` to start work, with the delivery row as the record of what is still owed (§4).
