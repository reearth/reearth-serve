# ADR-007: Webhooks and Event Log

- **Status:** Proposed
- **Date:** 2026-03-25
- **Deciders:** @rot1024

## To settle before building (2026-12-24)

Nothing in this ADR is built. The code has only the `manage_webhooks`
permission (workspace admin) and five `ADR-007` comments in
`core/site/usecase.ts` where site-host events would be written. The text below
this section is the design of 2026-03-25. Where the two differ, the
recommendations here replace it once they are accepted.

### 1. Event schema

| Question | Recommendation |
|---|---|
| How does a payload change over time? | Add `schemaVersion` to every event. New fields may be added within a version; removing or changing one needs a new version |
| Which actors exist? | `user`, `service` and `system`. Add `api_key` when ADR-014 adds keys. The list below leaves out `service`, which exists. Anonymous sessions need no kind, because they own demo assets only |
| Which events exist? | If ADR-015 is accepted, drop `asset.dirty`, `asset.edge.*` and the `dirty` status, and add `asset.derivation.ready`. Add `asset.access.changed` (ADR-014) and `site_host.*` (ADR-013) |
| What about demo assets? | They have no project, and `project_id` is required. Write no events for them |
| What does an event carry? | IDs, version number, size, content type and status. A receiver that needs more reads it through the API with its own permission |
| How is an event found by asset? | A plain `asset_id` column with an index, in place of an index on `json_extract` |

**Writing the event with the change.** An event must be written in the same
atomic batch as the change it records, or a crash loses it. The atomic writes
port (ADR-012) covers only asset create, version create, job status, the result of a hash
verification, asset delete and version delete today; expiry deletes an asset through it. Asset update,
access change and the site-host changes are not in it, so they have to move
there first. The event insert carries the same condition as the change, so a repeated delete
writes no second event.

**Sending after the write.** The queue message is sent after the commit and can
be lost. The Node queue also drops a message if the process dies while handling
it. The database must therefore be the record of what is owed:

- The delivery rows are written in the same batch as the event, one per
  matching endpoint, unique on event, endpoint and replay number (0 for the
  first delivery). The fan-out queue of §6 is not needed.
- The queue message only says "look now", and a retry sends a delayed one. A
  scheduled sweep picks up every row that is overdue. The sweep alone is too
  slow for the short retries, since the scheduled job runs every ten minutes.
- A sender claims the row before it sends, in one conditional update that also
  adds one to the attempt count and sets a lease that expires. Two senders
  cannot hold one row, and a crash after sending still uses up an attempt. The
  lease is longer than the request timeout, and the result is saved only while
  the sender still holds it.
- When the fifth attempt fails, or its lease runs out with no result, the row is
  `dead`, and nothing sends it again except a replay.
- One row covers all attempts. If a history of attempts is wanted, it is a
  second table. The schema below has one row per attempt and no final state.

### 2. Retention

**Events stay in the live database for 30 days. They are then exported to an
analytics warehouse, kept there for 5 years, and deleted.** An event is
therefore kept for 30 days plus 5 years, counted from its own timestamp, so a
late export does not extend it. Both lengths are settings with these defaults.
On D1 the live window should not be shorter than 30 days (see "After a restore").
Platform facts in this section were read in Cloudflare's documentation on
2026-12-24.

#### Which warehouse

[Basin](https://developers.cloudflare.com/basin/) is Cloudflare's closest match
to BigQuery. It was called Cloudflare Data Platform until October 2026. Basin
Catalog (formerly R2 Data Catalog) keeps Apache Iceberg tables in an R2 bucket,
Basin SQL (formerly R2 SQL) queries them, and Basin Pipelines loads streams into
them.

| Candidate | Maturity | Limits that matter here | Queries | Deleting rows | Price |
|---|---|---|---|---|---|
| **Basin Catalog with Basin SQL (chosen)** | [Generally available](https://developers.cloudflare.com/changelog/post/2026-10-01-basin-ga/) since 2026-10-01 | [No EU jurisdiction](https://developers.cloudflare.com/basin-catalog/platform/limits/); no row expiry setting is documented | [Joins, aggregates, window and JSON functions](https://developers.cloudflare.com/basin-sql/reference/limitations-best-practices/). Read only | [Through an Iceberg engine such as Spark](https://developers.cloudflare.com/basin-catalog/deleting-data/), not through Basin SQL | [$0.0025 per GB scanned, $9 per million catalog operations](https://developers.cloudflare.com/basin/platform/pricing/), plus R2 storage |
| Basin Pipelines, as the way in | Generally available since 2026-10-01 | [5 MB per request, 20 streams](https://developers.cloudflare.com/basin-pipelines/platform/limits/). Events that do not match the schema are [accepted, then dropped](https://developers.cloudflare.com/basin-pipelines/streams/writing-to-streams/#schema-validation) | None. It only loads | None | [$0.06 per GB written and $0.04 per GB transformed](https://developers.cloudflare.com/basin-pipelines/platform/pricing/), each after 50 GB a month |
| Workers Analytics Engine | Documented without a beta label | [Three months of retention](https://developers.cloudflare.com/analytics/analytics-engine/limits/), and [sampling](https://developers.cloudflare.com/analytics/analytics-engine/sampling/) at high volume | SQL over sampled data | None documented | [Per data point and per query](https://developers.cloudflare.com/analytics/analytics-engine/pricing/), not billed yet |
| Parquet files in R2 with no catalog | R2 is generally available | Serve would have to track files and rewrites itself | No Cloudflare engine. Basin SQL reads catalog tables | Rewrite the files by hand | R2 storage only |
| D1 for the whole period | Generally available | [10 GB per database, which cannot be raised](https://developers.cloudflare.com/d1/platform/limits/) | SQLite | `DELETE` | [$0.75 per GB-month](https://developers.cloudflare.com/d1/platform/pricing/) after 5 GB |

Analytics Engine is ruled out by its retention and sampling. Pipelines is not
used for the export. The documentation describes nothing that recognises a batch
sent twice, an event that fails the schema is lost without an error to the
sender, and an erasure cannot reach events still waiting in the stream. Deleting rows needs an Iceberg engine in any
case, so the same engine does the export.

#### How long each service holds an event

| Service | Default hold time | What we use |
|---|---|---|
| D1, the live store | None. Rows stay until something deletes them | **30 days**, set by Serve |
| D1 Time Travel, the backup of the live store | [30 days on the paid plan, always on](https://developers.cloudflare.com/d1/reference/time-travel/) | The same. It cannot be turned off |
| Queues | [4 days](https://developers.cloudflare.com/queues/configuration/configure-queues/), at most 14 | The default. Delivery messages carry IDs only, and the database is the record. The system queues of Decision §5 carry the event itself, so an erased event can stay in one for up to 14 days |
| Workers Logs | [At most 7 days](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) | Do not log event contents |
| Basin Catalog and R2 | None | 5 years, set by Serve |
| SQLite or another SQL database off Cloudflare | None | See "Without Cloudflare" below |

D1 has no default to follow, so the number is ours. 30 days is recommended
because it equals the only hold time D1 does define, its backup window, and it
is long enough for webhook replay, since retries end within three hours. For 30
days after a live row is deleted, Time Travel can still bring it back. That is a
last resort, because a restore overwrites the whole database in place, asset
metadata included.

#### Export

One scheduled job exports, expires and cleans up. It runs one task at a time,
under a lease in the database. The work runs in a container with Spark, because
Spark is the engine for which Cloudflare documents
[row deletion, snapshot expiry and orphan cleanup](https://developers.cloudflare.com/basin-catalog/deleting-data/).

The unit of export is one UTC day of events. A table `event_exports` has one row
per day with a state, an attempt count, a lease and the last error:

| State | Meaning | Next step |
|---|---|---|
| `pending` | The day ended at least 30 days ago and still has live rows | Write the day's rows to a staging file, then start the container |
| `running` | A container holds the lease | The container adds the rows, checks them and reports back. If the lease runs out, the day is `pending` again |
| `confirmed` | Every event ID in the staging file was found in the warehouse exactly once | Delete those IDs, and only those, from the live database. If the day still has live rows, or the staging file is gone, it is `pending` again |
| `done` | The day has no live rows | None |

- **No loss.** A live row is deleted only by an ID that was read back from the
  committed table. A row that the staging file missed stays live and goes into
  the next attempt. A row whose webhook delivery is still open also stays.
- **No duplicates.** The container adds rows with
  [`MERGE INTO`](https://iceberg.apache.org/docs/latest/spark-writes/#merge-into)
  on the event ID, limited to that day's `timestamp` range, and inserts only the
  IDs that are missing. Each merge is one atomic commit, so running a day again
  adds nothing. Two merges at the same time could both add a row, so every run
  uses the same container instance and stops itself before its lease ends. If
  the check still finds an ID twice, the job deletes that ID from the warehouse
  and merges again while the live row still exists.
- **Retry.** A failed or silent run is started again with a growing delay and no
  limit on attempts. Nobody has to repair state first.
- **Noticing a failure.** Each run of the scheduled task logs the age of the
  oldest live event, the age of the oldest unfinished erasure, and the last
  success of export, expiry and file cleanup. Alerts fire when the oldest event
  is 3 days past the live window, when an erasure or a cleanup is overdue, and
  when the log line itself is missing, which covers a task that never runs.
- **If export stays broken.** Nothing is deleted, so the live database grows. The
  event is written in the same batch as the change it records, so a D1 database
  at its 10 GB limit also refuses uploads and deletes. Another alert fires at
  5 GB.

Until the job exists, no event is deleted. The first export is due 30 days after
the first event, so the event log can ship before the job does.

**Storage.** The warehouse has its own R2 bucket with one table: the event
columns, partitioned by the month of `timestamp`. The staging files and the
erasure list below are in a second private bucket. The job runs in a Worker of
its own, which starts the container and holds the warehouse token. The Worker
that serves the public API has no access to either bucket, so a fault there
cannot read or erase the history. A lifecycle rule deletes staging files after
one day.

Automatic [compaction](https://developers.cloudflare.com/basin-catalog/table-maintenance/)
is on, and it is a second writer that the lease does not control. A commit that
collides with it is retried. Compaction does not change which rows exist.

#### Deletion after 5 years, and earlier

Basin Catalog has no setting that expires rows. The job deletes them.

- **After 5 years.** Every day the job deletes any month that is wholly older
  than 30 days plus 5 years. Whole partitions are deleted
  [without rewriting files](https://iceberg.apache.org/docs/latest/spark-writes/#delete-from).
  An event can stay up to a month longer than the period, plus the file cleanup
  below.
- **One person.** Events never hold a user's own ID. They hold a random actor ID,
  one per user and project, and a table in the live database, `event_actors`,
  says which user it belongs to. Erasing a person deletes that user's rows, and
  removes the user ID from the `created_by` columns of site hosts and compatibility
  credentials, which could otherwise be matched to an event. After that Serve
  has no record of whose events they were, in the live database or in the
  warehouse, and no file has to be rewritten. The project keeps its history. The
  project, time and type of an event remain, so someone who knows that a project
  had one member can still guess. If that is not acceptable, delete the events
  by actor ID, as for a project.
- **Unused actor IDs.** A row in `event_actors` is unique per user and project,
  is created in the same batch as the event, and records when it was last used.
  The job deletes it once its last event is past the full period.
- **One deleted project.** Deleting a project does not erase its events. On an
  operator's request the job deletes every event with that `project_id`, and its
  delivery rows, first in the live database and then in the warehouse.
- **When a warehouse row is really gone.** Queries stop seeing it at once, but a
  delete in Iceberg [only marks old files for cleanup](https://developers.cloudflare.com/basin-catalog/deleting-data/#what-happens-during-deletion).
  Once a week the job runs `expire_snapshots` for snapshots older than 7 days,
  keeping only the current one, and `remove_orphan_files` for files that a
  crashed run left behind. The files are gone about two weeks after the delete.
  This needs the table's delete, update and merge modes set to copy-on-write,
  so that a delete rewrites the file and does not only add a marker.
- **When a live row is really gone.** D1 Time Travel can restore it for 30 days,
  and this cannot be turned off. An erasure is complete after that.
- **After a restore.** A D1 restore brings back erased rows and forgets the
  request. The request is therefore first written to an erasure list outside the
  database, as one small file with the random actor ID or the project ID. The
  job applies the whole list every day, so erased data returns for at most a day
  after a restore. It removes an entry only after a run that reached both stores,
  found nothing left to change, and came at least 35 days after the last change.
  No restore point still holds the data then, and an erasure that keeps failing
  is never forgotten. With a live window under 30 days, a restore could also lose
  `event_actors` rows for events already exported, and with them who did it.

A payload already sent to a webhook receiver cannot be erased by Serve.

#### Who may query it

Data access in Basin stops at the bucket. Access can be limited to
[one table](https://developers.cloudflare.com/basin-catalog/platform/role-based-access-control/)
for catalog metadata, but the R2 permission needed to read the data covers the
whole bucket, and no permission per row is documented. Separate tables per
project would therefore not separate tenants. So:

- No tenant, and no code acting for a tenant, sends SQL to the warehouse.
- A project reads its own events through the query API (Decision, §2), which
  covers the live 30 days. For older events an operator runs the query for one
  `project_id` and hands over the result. If that is asked for often, add an API
  route that checks `manage_webhooks` and runs a fixed query with the project ID
  taken from the checked route, never from user SQL.
- There are three account tokens: read-only for named operators, read and write
  for the job, and one that Cloudflare stores for compaction. Each is created
  [through the API](https://developers.cloudflare.com/basin-catalog/manage-catalogs/#create-api-token-via-api)
  with a policy that names its buckets, because the Admin permissions offered in
  the dashboard are not described as limited to a bucket. Check that each one is
  refused on the asset bucket.
- The documentation disagrees with itself on the operator token.
  [One page](https://developers.cloudflare.com/basin-catalog/manage-catalogs/#authenticate-your-iceberg-engine)
  says read-only R2 access is enough for Basin SQL, and
  [another](https://developers.cloudflare.com/basin-sql/query-data/#authentication)
  asks for read and write. Test the read-only token first.

#### Without Cloudflare

Serve reaches the warehouse through one port, `EventArchive`, as ADR-012 asks.
The Node runtime has no implementation of it, and neither does a Cloudflare
deployment that has not set up Basin. There, events stay in the SQL database for
the whole period, 30 days plus 5 years, and the scheduled cleanup then deletes
them. The query API covers all of it, erasure runs in SQL only, and nothing else
in Serve changes. An operator may set a shorter period. The erasure list needs
durable file storage, which Node does not have yet (ADR-012). Until it does, an
operator who restores a backup repeats the erasures.

On D1 without a warehouse the 10 GB limit applies. At 1 million events a month
the database is full in about 20 months, so such a deployment needs the
warehouse or a shorter period.

#### Cost

These are assumptions, since no event has been written yet: 1 million events a
month, about 500 bytes each. 200,000 generated events, with IDs of 26 characters
and the fields of §1, took 470 bytes each as JSON and 496 bytes each in SQLite
with three indexes. The table is counted at the size of the JSON, without
compression, so storage is an upper estimate. Free allowances are ignored except
where noted. The container time is a guess until it is measured.

| Item, over 5 years | 1 million a month | 10 million a month |
|---|---|---|
| R2 storage, growing to 30 GB or 300 GB, at [$0.0185 per GB-month](https://developers.cloudflare.com/r2/pricing/) | $17 | $169 |
| Container on [`standard-2`](https://developers.cloudflare.com/containers/platform/pricing/), 5 minutes a day, or 5 to 50 at the higher volume | $20 | $20 to $196 |
| Basin SQL, ten full scans a month | $23 | $229 |
| Catalog and R2 operations, compaction, inside the free allowances | $0 | $0 |
| **Warehouse total** | **About $60, or $1 a month** | **About $420 to $590** |

The live store costs extra, and at the higher volume it costs more than the
warehouse. Writing an event once and deleting it once is about 10 D1 rows with
its indexes. At 1 million events a month that is 10 million rows, inside the 50
million included, or $10 a month if other use has taken the allowance. At 10
million events it is $50 to $100 a month, or $3,000 to $6,000 over 5 years. The
live rows then take at least 5 GB of the 10 GB that D1 allows. Delivery rows are
in neither figure. Events have to stay in the same database as the assets, so
this design stops fitting somewhat above 10 million events a month.

#### To test before building

- A Spark container on Cloudflare can write to Basin Catalog, a killed run
  leaves the table unchanged, and one day's export takes minutes.
- A delete that collides with automatic compaction fails cleanly and succeeds on
  retry.
- Each token reaches its own buckets only, and a read-only token can run Basin
  SQL.

#### Still to decide

| Question | Recommendation |
|---|---|
| Are delivery rows exported too? | No. They are deleted after 30 days. The Context below also asks for a record of what was notified, and this keeps that part for 30 days only. If an audit must show notifications for 5 years, export the delivery rows as a second table |
| Does erasing a person remove the events or only the link to the person? | Only the link, so the project keeps its history |
| Does deleting a project erase its events? | No. They stay for the full period, and an operator erases them on request |
| Is it acceptable that Cloudflare does not guarantee the country the warehouse is stored in? | Yes, with an Asia-Pacific [location hint](https://developers.cloudflare.com/basin-catalog/platform/data-location/), which is best effort. A customer who needs a guarantee needs another warehouse |

### 3. Personal data in the log

- Record the actor by a random ID that Serve creates for the event log. No
  email, name or IP address. The user ID itself is not used, because in the
  default sign-in setup it is the identity provider's `sub`
  (`adapters/sql/tenancy.ts`), whose format Serve does not control. The query API
  turns the random ID into a user for a caller who may read the log. A webhook
  receiver gets the random ID only.
- Do not copy filenames, descriptions, `userMeta` or old and new values into
  the event. `asset.updated` lists the names of the changed fields, not their
  values. This replaces the `{ asset }` and `{ asset, changes }` payloads below.
- Drop the `meta` column of the `events` table below. Nothing says what may go
  into it.
- An event about an access grant (ADR-014) carries the grant's ID, not the email
  or user it names.
- Reading the log needs the same permission as managing webhooks
  (`manage_webhooks`), because it shows who did what.
- A random actor ID points to a person only while its row in `event_actors`
  exists. §2 describes erasure.
- The warehouse holds the same fields as the live table and nothing more.

### 4. Webhook signing

Recommended: follow the [Standard Webhooks](https://www.standardwebhooks.com/)
specification in place of the `X-Reearth-Signature` header, so receivers can use
existing libraries.

- Headers `webhook-id`, `webhook-timestamp` and `webhook-signature`.
- HMAC-SHA256 over `{id}.{timestamp}.{raw body}`, sent as `v1,<base64>`.
- `webhook-id` is the delivery ID. It stays the same on every retry, so a
  receiver can drop duplicates. A replay is a new delivery with a new ID, or
  receivers would drop it too. The event ID is in the body.
- `webhook-timestamp` is the time of the attempt in seconds, and each retry is
  signed again. The last retry below comes more than two and a half hours after
  the first attempt, so a signature made once
  would fail the five-minute tolerance.
- One random secret of 24 to 64 bytes per endpoint, written as `whsec_` and
  base64, and shown once. The HMAC key is the decoded bytes. During rotation the header
  carries a signature from the old and the new secret, for a limited time.
- Secrets are encrypted in the database with a key kept outside it. The schema
  below stores them in plain text. HMAC needs the secret itself, so a hash is
  not enough.
- "5 attempts" and `max_retries = 5` below disagree: the second gives six.
  Recommended: five attempts in total, counted in the delivery row.
- The specification also advises a timeout of 15 to 30 seconds, retries over
  several days with some random delay, respect for `retry-after`, and an ISO
  8601 `timestamp` in the body. Recommended: follow all of it except the number
  of days, and keep five attempts for v1. Disable an endpoint that answers `410`.

### 5. Webhook URLs that point at internal addresses

Serve will send requests to a URL that a user typed. Without limits, that lets a
user reach systems only the server can reach. These rules are part of v1, not a
later hardening step.

- `https` only, default port, no user name or password in the URL, and a host
  name rather than an IP address.
- Refuse a host that resolves to a private, loopback, link-local, shared
  (CGNAT), multicast or otherwise reserved address, in IPv4, IPv6 and
  IPv4-mapped IPv6. One refused address refuses the host.
- Refuse the deployment's own hosts: the API, the site suffix, custom domains
  and compatibility hosts.
- Check at registration and again at every delivery, since DNS can change.
- On Node, connect to the address that was checked, not to a second lookup.
- On Workers, the connecting address cannot be pinned this way. Cloudflare
  [documents](https://developers.cloudflare.com/workers/runtime-apis/fetch/)
  which address ranges `fetch` refuses. The list is shorter than the one above,
  so the rest depends on Serve's own check, which a DNS change can race.
- On Workers, a `fetch` to a host in the deployment's own zone goes straight to
  the origin by default. Set the `global_fetch_strictly_public` compatibility
  flag, or refuse every host in the zone. Confirm both points with a test before
  webhooks are enabled there.
- Do not follow redirects (`redirect: "manual"`, since `fetch` follows them by
  default). A 3xx response is a failed delivery.
- Do not store or show the response body. Keep the status code, the duration
  and an error category. This replaces `response_body` below.
- A timeout (§4) and a limit on bytes read.
- Limit endpoints per project, and rate-limit the test and replay routes.

An operator who needs to reach an internal receiver sets an allow list in the
deployment's configuration. It lifts the address check for the named host and
nothing else. A project cannot set it.

### 6. Scope of the first version

Recommended for v1: event log, query API, endpoints, signed delivery, retries,
delivery log, test and replay. The export to the warehouse (§2) follows, and is
due 30 days after the first event. Until it runs, no event is deleted. Later:
`listen` and `trigger` in the CLI, and the `EVENT_QUEUE_*` system queues of §5, which work only on
Cloudflare while ADR-012 asks for one port on every platform.

**Order.** ADR-015 or ADR-006 is decided first, because it fixes the list of
events. The ADR-005 amendment on version 0 comes next, because events name a
version number.

## Context

ADR-006 introduced Derived Assets, Asset Edges, and dirty propagation. External systems (e.g., reearth-untiled for tile generation, CI/CD pipelines, monitoring dashboards) need to react to asset lifecycle events — new versions uploaded, dirty propagation, status transitions, etc.

Without a webhook system, external engines must poll for changes, which is wasteful and introduces latency. Additionally, government and municipal users (PLATEAU) require auditability — a durable record of what happened, when, and what was notified.

This ADR defines:
1. **Webhook subscriptions** — per-project registration of HTTP endpoints that receive event notifications
2. **Event log** — durable, queryable record of all events for auditability
3. **Scalable delivery** — Cloudflare-native architecture that handles bursty event fan-out
4. **Developer tooling** — Stripe CLI-inspired local development and testing features

### Scope

This ADR covers webhooks for internal/first-party use — the project owner registers endpoints for their own systems. Webhook "apps" (distributable integrations that other users can install, like Slack or GitHub Apps) are explicitly **out of scope** for now.

## Decision

### 1. Event Model

All state changes in the system produce **events**. Events are the source of truth; webhooks are a delivery mechanism for events.

```typescript
interface Event {
  id: string;                    // ULID
  type: string;                  // e.g., "asset.version.created"
  projectId: string;
  timestamp: number;             // Unix ms
  data: Record<string, unknown>; // event-specific payload
  actor?: {                      // who/what caused the event
    type: "user" | "system" | "api_key";
    id: string;
  };
}
```

#### Event Types

| Event | Trigger | Key Data |
|-------|---------|----------|
| `asset.created` | New asset created | `{ asset }` |
| `asset.updated` | Asset metadata/user_meta changed | `{ asset, changes }` |
| `asset.deleted` | Asset deleted | `{ assetId }` |
| `asset.dirty` | Asset marked dirty (with propagation list) | `{ assetId, propagated: [assetId...] }` |
| `asset.version.created` | New version uploaded | `{ assetId, version }` |
| `asset.version.status_changed` | Status transition (dirty→pending→ready/failed) | `{ assetId, versionId, from, to }` |
| `asset.version.deleted` | Version deleted | `{ assetId, versionId }` |
| `asset.edge.created` | Dependency edge added | `{ fromAssetId, toAssetId }` |
| `asset.edge.deleted` | Dependency edge removed | `{ fromAssetId, toAssetId }` |
| `asset.active_version.changed` | Active version set/unset | `{ assetId, versionId }` |

Event types use a dot-separated hierarchy. Subscribers can filter by exact type or prefix (e.g., `asset.version.*`).

### 2. Event Log (D1)

All events are persisted to D1 before any webhook delivery attempt. This guarantees auditability even if webhook delivery fails.

#### D1 Schema

```sql
CREATE TABLE events (
  id         TEXT PRIMARY KEY,
  type       TEXT NOT NULL,
  project_id TEXT NOT NULL,
  timestamp  INTEGER NOT NULL,
  data       TEXT NOT NULL,       -- JSON payload
  actor_type TEXT,
  actor_id   TEXT,
  meta       TEXT                 -- JSON: system metadata
);
CREATE INDEX idx_events_project_time ON events(project_id, timestamp);
CREATE INDEX idx_events_type ON events(type, timestamp);
CREATE INDEX idx_events_asset ON events(
  json_extract(data, '$.assetId'),
  timestamp
) WHERE json_extract(data, '$.assetId') IS NOT NULL;
```

#### Retention

Events stay in D1 for 30 days, are then exported to the warehouse, and are
deleted there after 5 years. The design is in
[§2 of "To settle before building"](#2-retention).

#### Query API

```
GET /api/v1/projects/:projectId/events
  ?type=asset.version.created        -- exact type or prefix with *
  ?assetId=abc123                    -- filter by related asset
  ?after=2026-03-01T00:00:00Z       -- time range
  ?before=2026-03-25T00:00:00Z
  ?limit=50
  ?cursor=...
```

Returns events newest-first with cursor-based pagination. It covers the events in the live database: the last 30 days, or the whole period on a deployment without a warehouse.

### 3. Webhook Subscriptions

#### D1 Schema

```sql
CREATE TABLE webhook_endpoints (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL,
  url         TEXT NOT NULL,
  secret      TEXT NOT NULL,         -- HMAC signing secret
  description TEXT,
  events      TEXT NOT NULL,         -- JSON array of event type filters, e.g., ["asset.*", "asset.version.created"]
  enabled     BOOLEAN NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  meta        TEXT                   -- JSON: system metadata (failure count, last delivery, etc.)
);
CREATE INDEX idx_webhooks_project ON webhook_endpoints(project_id);
```

#### API

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/v1/projects/:pid/webhooks` | Create webhook endpoint |
| `GET` | `/api/v1/projects/:pid/webhooks` | List webhook endpoints |
| `GET` | `/api/v1/projects/:pid/webhooks/:id` | Get webhook endpoint details |
| `PATCH` | `/api/v1/projects/:pid/webhooks/:id` | Update webhook (URL, events, enabled) |
| `DELETE` | `/api/v1/projects/:pid/webhooks/:id` | Delete webhook endpoint |
| `POST` | `/api/v1/projects/:pid/webhooks/:id/test` | Send a test event |

Creating a webhook:

```
POST /api/v1/projects/proj-1/webhooks
{
  "url": "https://my-service.example.com/hooks/reearth",
  "events": ["asset.version.created", "asset.dirty"],
  "description": "Trigger tile regeneration"
}
→ 201 {
  "id": "wh-abc",
  "url": "https://my-service.example.com/hooks/reearth",
  "secret": "whsec_a1b2c3...",    // generated, shown only on creation
  "events": ["asset.version.created", "asset.dirty"],
  "enabled": true,
  ...
}
```

The `secret` is returned only on creation. It can be rotated via `POST /api/v1/projects/:pid/webhooks/:id/rotate-secret`.

### 4. Webhook Delivery

#### Payload Format

```json
{
  "id": "evt_01HXYZ...",
  "type": "asset.version.created",
  "timestamp": 1710100000000,
  "projectId": "proj-1",
  "data": {
    "assetId": "asset-abc",
    "version": { "id": "ver-xyz", "version": 3, "status": "ready" }
  },
  "actor": { "type": "user", "id": "act-7Q2M..." }
}
```

#### Signing (HMAC-SHA256)

Every webhook request is signed to allow receivers to verify authenticity. Follows the Stripe model:

```
X-Reearth-Signature: t=1710100000,v1=sha256hex...
```

The signature is computed as:
```
HMAC-SHA256(secret, "${timestamp}.${rawBody}")
```

Receivers should:
1. Extract timestamp and signature from the header
2. Compute expected signature using their secret
3. Compare using constant-time comparison
4. Reject if timestamp is too old (recommended: 5-minute tolerance)

#### Delivery Guarantees

- **At-least-once delivery** — events may be delivered more than once. Receivers must be idempotent (use `event.id` for deduplication).
- **Ordering** — not guaranteed across events. Events within a single webhook delivery batch are ordered by timestamp, but concurrent deliveries may arrive out of order.
- **Timeout** — 10-second response timeout. Non-2xx responses are treated as failures.

#### Retry Policy

Failed deliveries are retried with exponential backoff:

| Attempt | Delay |
|---------|-------|
| 1 | Immediate |
| 2 | 1 minute |
| 3 | 5 minutes |
| 4 | 30 minutes |
| 5 | 2 hours |

After 5 failed attempts, the event is moved to the dead letter queue. If a webhook endpoint accumulates failures (e.g., 50 consecutive failures over 24 hours), the endpoint is automatically **disabled** and the project owner is notified (if notification channel is configured).

#### Delivery Log

Each delivery attempt is recorded:

```sql
CREATE TABLE webhook_deliveries (
  id            TEXT PRIMARY KEY,
  webhook_id    TEXT NOT NULL,
  event_id      TEXT NOT NULL,
  attempt       INTEGER NOT NULL,
  status        TEXT NOT NULL,       -- "success" | "failed" | "pending"
  http_status   INTEGER,
  response_body TEXT,                -- first 1KB of response (for debugging)
  duration_ms   INTEGER,
  created_at    INTEGER NOT NULL,
  error         TEXT,                -- error message on failure
  meta          TEXT
);
CREATE INDEX idx_deliveries_webhook ON webhook_deliveries(webhook_id, created_at);
CREATE INDEX idx_deliveries_event ON webhook_deliveries(event_id);
CREATE INDEX idx_deliveries_status ON webhook_deliveries(status) WHERE status = 'failed';
```

Delivery logs are queryable via API:

```
GET /api/v1/projects/:pid/webhooks/:id/deliveries
  ?status=failed
  ?limit=50
```

### 5. System Event Queue (Internal Pub/Sub)

In addition to user-facing webhooks, serve supports **system-level event publishing** via Cloudflare Queues. This provides a low-latency, reliable pub/sub channel for system-to-system integration (e.g., serve → untiled) without the overhead of HTTP webhook round-trips.

#### Design

System queues are configured via **environment variable bindings** in `wrangler.toml`. Serve publishes events to all bound system queues in addition to the webhook pipeline. The consumer (e.g., untiled) runs its own Worker that processes messages from the queue.

```toml
# wrangler.toml — serve side (producer)
[[queues.producers]]
queue = "reearth-serve-events"
binding = "EVENT_QUEUE"           # env var name in Worker code

# Optional: multiple system queues for different consumers
[[queues.producers]]
queue = "reearth-serve-events-analytics"
binding = "EVENT_QUEUE_ANALYTICS"
```

```toml
# wrangler.toml — untiled side (consumer)
[[queues.consumers]]
queue = "reearth-serve-events"
max_batch_size = 20
max_batch_timeout = 5
max_retries = 5
dead_letter_queue = "reearth-serve-events-dlq"
```

#### Event Flow

```
Event occurs
  ↓
Event written to D1 (events table)
  ↓
  ├── System queues: send to all bound EVENT_QUEUE_* bindings
  │     → Direct Cloudflare Queue message (no HTTP, no signing overhead)
  │     → Consumer (untiled) processes at its own pace
  │
  └── Webhook pipeline: send to WEBHOOK_FANOUT_QUEUE
        → Fan-out → Delivery → HTTP POST to registered endpoints
```

System queues and webhooks are **independent delivery paths** for the same events. Both receive all events (or a configured subset). The key differences:

| | System Queue | Webhook |
|---|---|---|
| **Transport** | Cloudflare Queue (intra-platform) | HTTP POST (internet) |
| **Latency** | Milliseconds (same Cloudflare network) | Seconds (HTTP round-trip + retry) |
| **Consumer** | Cloudflare Worker (co-deployed) | Any HTTP server (anywhere) |
| **Auth** | Implicit (Queue binding = trust) | HMAC-SHA256 signature |
| **Configuration** | `wrangler.toml` env bindings (deploy-time) | API/CLI (runtime, per-project) |
| **Use case** | System-to-system (serve↔untiled) | User integrations (CI/CD, monitoring) |
| **Delivery log** | Not recorded in webhook_deliveries | Recorded |

#### Message Format

System queue messages carry the same event payload as webhooks, without signing:

```json
{
  "id": "evt_01HXYZ...",
  "type": "asset.version.created",
  "timestamp": 1710100000000,
  "projectId": "proj-1",
  "data": { "assetId": "asset-abc", "version": { ... } },
  "actor": { "type": "user", "id": "act-7Q2M..." }
}
```

#### Event Filtering

Not all consumers need all events. Filtering can be applied at two levels:

1. **Producer-side (serve)**: A binding-level filter can be configured to only publish specific event types to a queue. This avoids sending unnecessary messages.

```typescript
// In serve's event publisher
const systemQueues: SystemQueueBinding[] = [
  { queue: env.EVENT_QUEUE, filter: ["asset.*"] },
  { queue: env.EVENT_QUEUE_ANALYTICS, filter: ["asset.version.created", "asset.deleted"] },
];
```

2. **Consumer-side**: The consumer can ignore irrelevant event types in its batch handler. Simple but wastes queue throughput if most messages are filtered out.

Producer-side filtering is preferred when the consumer only cares about a small subset of events.

#### Deployment Patterns

**Single consumer (typical)**:
- One system queue binding for serve → untiled communication.
- untiled's Worker consumes the queue.

**Multiple consumers**:
- Separate queue bindings per consumer (e.g., `EVENT_QUEUE_UNTILED`, `EVENT_QUEUE_BILLING`).
- Each consumer has its own queue, retry policy, and DLQ.
- Adding a new consumer requires adding a binding in serve's `wrangler.toml` and redeploying serve — this is acceptable for system-level integrations which change infrequently.

**No system consumers (serve-only deployment)**:
- If no `EVENT_QUEUE_*` bindings are configured, serve simply skips system queue publishing. Webhooks still work.

### 6. Cloudflare Architecture for Webhook Delivery

#### Pipeline Overview

```
Event occurs (upload, status change, dirty propagation, etc.)
  ↓
Event written to D1 (events table)
  ↓
  ├── System queues (Section 5): EVENT_QUEUE_* bindings
  │
  └── Message sent to WEBHOOK_FANOUT_QUEUE
        { eventId, projectId }
        ↓
      Fan-out Consumer (Worker)
        → Query webhook_endpoints for matching subscriptions
        → For each matching endpoint, send message to WEBHOOK_DELIVERY_QUEUE
          { eventId, webhookId, attempt: 1 }
        ↓
      Delivery Consumer (Worker, auto-scaling concurrency)
        → Read event from D1
        → Sign payload with endpoint secret
        → POST to endpoint URL (10s timeout)
        → Record result in webhook_deliveries
        → On failure: msg.retry() with delay (exponential backoff)
        ↓
      Dead Letter Queue (WEBHOOK_DLQ)
        → Failed after max_retries
        → Separate consumer logs to webhook_deliveries with status "dead"
```

#### Queue Configuration

```toml
# Fan-out: one event → multiple webhook deliveries
[[queues.producers]]
queue = "reearth-serve-webhook-fanout"

[[queues.consumers]]
queue = "reearth-serve-webhook-fanout"
max_batch_size = 50
max_batch_timeout = 5
max_retries = 3
dead_letter_queue = "reearth-serve-webhook-fanout-dlq"

# Delivery: one message per webhook endpoint
[[queues.producers]]
queue = "reearth-serve-webhook-delivery"

[[queues.consumers]]
queue = "reearth-serve-webhook-delivery"
max_batch_size = 10
max_batch_timeout = 2
max_retries = 5
dead_letter_queue = "reearth-serve-webhook-dlq"
# max_concurrency left unset for auto-scaling
```

#### Why Two Queues?

Separating fan-out from delivery provides:

- **Independent retry** — if one endpoint is down, retries for that endpoint don't block other endpoints or other events.
- **Independent scaling** — delivery workers auto-scale based on backlog. A burst of 100 dirty events × 5 subscribers = 500 delivery messages, handled by auto-scaling consumers.
- **Isolated failure** — a slow/failing endpoint accumulates retries in the delivery queue without affecting the fan-out queue.

#### Burst Handling

When dirty propagation marks 100 assets dirty at once:

1. Each dirty mark produces an `asset.dirty` event → 100 messages enter the fan-out queue.
2. Fan-out consumer batches 50 at a time, queries matching webhooks, and produces delivery messages.
3. Delivery consumer auto-scales concurrency (up to 250) to drain the backlog.
4. Backpressure is natural — if downstream endpoints are slow, messages accumulate in the queue rather than overwhelming endpoints.

### 7. Developer Tooling (CLI)

Inspired by Stripe CLI's webhook testing features.

#### Webhook Management

```bash
# Create a webhook
<cli> webhook create --project my-project \
  --url https://my-service.example.com/hooks \
  --events "asset.version.created,asset.dirty"

# List webhooks
<cli> webhook list --project my-project

# Update a webhook
<cli> webhook update wh-abc --events "asset.*"

# Delete a webhook
<cli> webhook delete wh-abc

# Rotate secret
<cli> webhook rotate-secret wh-abc

# Disable/enable
<cli> webhook disable wh-abc
<cli> webhook enable wh-abc
```

#### Local Forwarding (`listen`)

Forward webhook events to a local development server. Inspired by `stripe listen`.

```bash
# Forward all events to local endpoint
<cli> webhook listen --project my-project \
  --forward-to http://localhost:3000/webhook

# Filter to specific events
<cli> webhook listen --project my-project \
  --forward-to http://localhost:3000/webhook \
  --events "asset.version.created,asset.dirty"
```

Output:

```
Ready! Forwarding events to http://localhost:3000/webhook
Signing secret: whsec_test_a1b2c3...  (use this for local signature verification)

2026-03-25 14:30:01  asset.version.created  [evt_01HX...]  → 200 OK (45ms)
2026-03-25 14:30:02  asset.dirty            [evt_01HY...]  → 200 OK (12ms)
2026-03-25 14:30:05  asset.version.created  [evt_01HZ...]  → 500 ERR (102ms)
```

**Implementation**: The CLI opens a WebSocket connection to serve (or polls `/events` with a cursor). Events matching the filter are forwarded to the local endpoint via HTTP. A temporary signing secret is generated for the session.

#### Trigger Test Events (`trigger`)

Send synthetic test events to registered webhooks or the local listener.

```bash
# Trigger a test event (sent to all matching webhooks)
<cli> webhook trigger --project my-project asset.version.created

# Trigger with custom data
<cli> webhook trigger --project my-project asset.version.created \
  --data '{"assetId":"test-asset","version":{"id":"test-ver","version":1}}'

# Trigger to local listener only (no registered webhooks)
<cli> webhook trigger --project my-project asset.dirty --local-only
```

#### Replay Events

Re-deliver a past event to a webhook endpoint.

```bash
# Replay a specific event
<cli> webhook replay evt_01HX... --to wh-abc

# Replay all failed deliveries for a webhook
<cli> webhook replay --failed --to wh-abc
```

#### Delivery Log Inspection

```bash
# View recent deliveries for a webhook
<cli> webhook deliveries wh-abc

# Filter by status
<cli> webhook deliveries wh-abc --status failed

# View event log
<cli> event list --project my-project --type "asset.version.*" --limit 20
```

### 8. Event Replay API

For programmatic replay (useful for recovery and debugging). Only events still in the live database can be replayed:

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/v1/projects/:pid/webhooks/:id/replay` | Replay events to a webhook |

```
POST /api/v1/projects/proj-1/webhooks/wh-abc/replay
{
  "eventIds": ["evt_01HX...", "evt_01HY..."]
}
→ 200 { "replayed": 2, "deliveries": [...] }
```

```
POST /api/v1/projects/proj-1/webhooks/wh-abc/replay
{
  "filter": { "status": "failed", "after": "2026-03-24T00:00:00Z" }
}
→ 200 { "replayed": 5, "deliveries": [...] }
```

### 9. Responsibility Boundary

| Concern | Re:Earth Serve |
|---------|---------------|
| Event production | Emits events on every state change |
| Event persistence | Stores in the live database for 30 days, then in the warehouse for 5 years. Without a warehouse, in the database for the whole period |
| System queue publishing | Publishes to all bound `EVENT_QUEUE_*` Cloudflare Queues |
| Webhook registration | CRUD per project |
| Webhook delivery | Queue-based, at-least-once, signed |
| Delivery logging | Records every webhook delivery attempt |
| Local forwarding | CLI `listen` command |
| Test events | CLI `trigger` + API `test` endpoint |
| Event replay | CLI `replay` + API |

External systems integrate via two channels:
- **System queues** (Cloudflare Queue bindings) — for co-deployed systems like untiled. Low-latency, deploy-time configuration.
- **Webhooks** (HTTP POST) — for user-registered endpoints. Runtime configuration, works with any HTTP server.

## Alternatives Considered

### Use Webhooks for System Integration (No System Queue)

Have untiled register a webhook like any other consumer, instead of a dedicated queue channel.

Rejected because:
- HTTP round-trips add latency (seconds) compared to intra-platform queue delivery (milliseconds).
- Webhook delivery requires signing, delivery logging, and retry — unnecessary overhead for trusted system-to-system communication within the same Cloudflare account.
- Queue bindings provide implicit trust (only Workers in the same account can bind to a queue), eliminating the need for authentication.
- Queues provide natural backpressure and batching. Webhooks require the receiver to handle rate limiting itself.

### Single System Queue with Topic-Based Routing

Use one shared queue for all system consumers, with consumers filtering by event type.

Not adopted as the default because:
- A slow consumer blocks all consumers on the same queue (messages pile up behind the slow batch).
- DLQ configuration is per-queue — different consumers may need different retry/failure policies.
- Separate queues per consumer provide isolation at the cost of an extra binding in `wrangler.toml`, which is acceptable for the small number of system consumers expected.

However, a single shared queue is fine for simple deployments with one consumer. The architecture supports both patterns.

### Server-Sent Events (SSE) Instead of Webhooks

Push events via persistent SSE connections instead of HTTP POST callbacks.

Rejected because:
- SSE requires clients to maintain a persistent connection, which is fragile for server-to-server integration.
- Not suitable for Cloudflare Workers (no long-lived connections from worker to external server).
- Webhooks are the industry standard for server-to-server event notification.
- The CLI `listen` command provides a real-time streaming experience for development, covering the SSE use case.

### Cloudflare Durable Objects for Delivery State

Use a Durable Object per webhook endpoint to manage delivery state and retry scheduling via `alarm()`.

Deferred because:
- Queues with auto-scaling consumers and DLQ provide sufficient reliability.
- Durable Objects add cost and complexity (per-object billing, storage management).
- If delivery reliability requirements increase (e.g., guaranteed ordering per endpoint), Durable Objects can be layered in as the delivery backend.

### Cloudflare Workflows for Delivery

Use Cloudflare Workflows (durable execution engine) for webhook delivery with built-in retry and state persistence.

Deferred because:
- Workflows are a newer Cloudflare primitive — less battle-tested than Queues.
- Workflows are better suited for multi-step long-running processes. Webhook delivery is a simpler send-and-retry pattern that Queues handle well.
- Worth revisiting if delivery logic becomes more complex (e.g., conditional retry based on response body, chained deliveries).

### Event Storage in KV Instead of D1

Store events in KV with TTL for automatic expiration.

Rejected because:
- Events need to be queried by type, asset, time range — KV does not support indexed queries.
- D1 provides SQL filtering, pagination, and aggregation for the event log API.
- A KV entry expires at its TTL whether or not it was exported. A D1 row stays until the export is confirmed (§2 of "To settle before building").

### Keep Events in D1 for the Whole Period

Skip the warehouse and keep 5 years of events in the live database.

Rejected on Cloudflare because:
- A D1 database holds at most 10 GB, and the event table shares it with the asset metadata. At 1 million events a month, 5 years is about 30 GB.
- D1 storage costs $0.75 per GB-month, about 40 times the R2 price.

It is what a deployment without a warehouse does, since other SQL databases do not have this limit.

### Keep 30 Days Only

Delete events after the live window and keep no history.

Rejected because events have to be kept for 5 years.

### Keep Every Event Forever

Archive to files that are never deleted.

Rejected because the period is 5 years, and because the log says who did what. It should not outlive its purpose.

### Parquet or NDJSON Files Without a Catalog

Write one file per project and day to R2 and let users download them.

Rejected because:
- Erasing one project means finding and rewriting files by hand, with no atomic commit across them.
- Appending to a day means reading, merging and uploading the file again, and a crash between the upload and the delete has to be handled for each file.
- Basin SQL does not read files outside a catalog table.

### Load the Warehouse Through Basin Pipelines

Send each event, or each expired batch, to a Pipelines stream.

Rejected because nothing in the documentation removes duplicates when a batch is sent again after an unclear failure, events that fail the schema are dropped after they were accepted, and an erasure cannot reach events still in the stream. The exactly-once guarantee is given for the sink, not for the sender. Reconsider it if events ever have to be in the warehouse within minutes.

### No Event Log (Webhooks Only)

Skip persistent event storage; only deliver via webhooks.

Rejected because:
- Auditability requires a durable record independent of webhook delivery success.
- Event replay (re-deliver past events) requires stored events.
- Debugging webhook issues requires comparing "what happened" (event log) with "what was delivered" (delivery log).

## Consequences

- **Auditability**: Every state change is durably recorded in the event log with actor attribution — meets government/municipal accountability requirements.
- **Reactivity**: External systems receive near-real-time notifications instead of polling.
- **Scalability**: Two-queue architecture (fan-out + delivery) handles bursty events (e.g., dirty propagation across 100 assets) with auto-scaling consumers.
- **Developer experience**: Stripe CLI-inspired tooling (`listen`, `trigger`, `replay`) makes webhook integration fast to develop and debug.
- **Reliability**: At-least-once delivery with exponential backoff, DLQ for persistent failures, and automatic endpoint disabling prevent runaway retries.
- **Retention**: Events are kept for 30 days in the live database and 5 years in the warehouse, then deleted. At 1 million events a month the warehouse costs about $1 a month.
- **More to operate**: On Cloudflare the export adds two buckets, a second Worker, a container image with Spark, three tokens and several alerts. A deployment without them still works and keeps events in its database.
- **Older events need an operator**: Projects read the last 30 days through the API. A request for older events goes to an operator.
- **Latency**: The queue-based pipeline adds latency (seconds) compared to synchronous webhook dispatch, but provides reliability and backpressure.

## Open Questions

- WebSocket-based `listen` vs. long-polling — depends on Cloudflare Durable Objects availability for WebSocket relay.
- Event batching — should high-frequency events (e.g., extraction progress) be batched/debounced before webhook delivery?
- Per-project retention and a billing model. The periods in §2 are set per deployment.
- IP allowlisting for webhook delivery (some enterprise receivers require known source IPs).
