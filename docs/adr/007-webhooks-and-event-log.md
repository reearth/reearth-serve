# ADR-007: Webhooks and Event Log

- **Status:** Accepted (2026-12-26). Webhooks are off until `WEBHOOK_SECRET_KEYS`
  is set, and erasure requests until `EVENT_ERASURE_SECRET` is. The warehouse
  exporter is built, but not deployed and not yet tried on Cloudflare. Not built: the
  event `asset.derivation.ready`, and the erasure list (§3) without the exporter
- **Date:** 2026-03-25, rewritten 2026-12-24
- **Deciders:** @rot1024
- **Related:** ADR-005 (versions), ADR-012 (portability), ADR-013 (site hosts),
  ADR-014 (access control), ADR-015 (derived assets, proposed to replace ADR-006)

## Context

External systems, such as tile generators, CI pipelines and dashboards, need to
react when an asset changes: a new version, a status change, a new active
version. Without events they have to poll. Some operators also have to show, years later,
what happened to an asset, when, and who did it.

This ADR defines:

1. an **event log**, a durable record of every state change that can be queried;
2. **webhooks**, HTTP endpoints of a project that are told about events;
3. **delivery** that survives crashes, slow receivers and hostile URLs;
4. **retention**, **export** to a warehouse, and **erasure**;
5. **CLI commands** to develop against all of it.

Webhooks here are for a project's own systems. Integrations that other users
can install, as with Slack or GitHub apps, are out of scope.

### What is built, and what is off

| Part | State |
|---|---|
| Event log, query API, `event list` | Built, always on |
| Webhooks, delivery, `webhook` commands | Built. Off, and answering 501, until `WEBHOOK_SECRET_KEYS` is set. `webhook listen` and `webhook trigger --forward-to` send from the CLI and work without it |
| Deletion after the whole period | Built, always on |
| Erasure in the live database | Built. Off, and answering 503, until `EVENT_ERASURE_SECRET` is set |
| Export to Basin | Built as a separate Worker that no deploy script deploys. Not yet run on Cloudflare (see "Not yet tested on Cloudflare") |
| `asset.derivation.ready` | Not built. It comes with ADR-015, which adds the slots it reports on |
| System queues (`EVENT_QUEUE_*`) | Not built. See "Alternatives considered" |

## Decision

### 1. Events

An event is a fact about a change that was committed.

```json
{
  "id": "evt_5f0c…",
  "type": "asset.version.created",
  "schemaVersion": 1,
  "timestamp": "2026-12-24T09:30:00.000Z",
  "projectId": "…",
  "actor": { "type": "user", "id": "act_91be…" },
  "data": { "assetId": "…", "versionId": "…", "version": 3, "size": 1024, "contentType": "application/zip", "status": "pending" }
}
```

| Type | Data |
|---|---|
| `asset.created` | `assetId`, `size`, `contentType`, `status` |
| `asset.updated` | `assetId`, `fields` |
| `asset.deleted` | `assetId` |
| `asset.status_changed` | `assetId`, `from`, `to` |
| `asset.access_changed` | `assetId`, `from`, `to` |
| `asset.active_version_changed` | `assetId`, `from`, `to` (version IDs, or null) |
| `asset.version.created` | `assetId`, `versionId`, `version`, `size`, `contentType`, `status` |
| `asset.version.updated` | `assetId`, `versionId`, `version`, `fields` |
| `asset.version.status_changed` | `assetId`, `versionId`, `version`, `from`, `to` |
| `asset.version.deleted` | `assetId`, `versionId`, `version` |
| `site_host.claimed`, `.verified`, `.disabled`, `.enabled`, `.released` | `assetId`, `kind` |
| `site_host.previews_changed` | `assetId`, `kind`, `previews` |
| `webhook.created`, `webhook.deleted` | `endpointId` |
| `webhook.updated` | `endpointId`, `fields` |
| `webhook.disabled` | `endpointId`, `reason` (`failures` or `gone`) |

- **No content.** An event holds IDs, numbers, types and statuses. It never
  holds a name, a filename, a hostname, an email address, an IP address or a
  value a caller typed. A `contentType` that is not a common media type is recorded as
  null. `fields` lists the names of the fields that changed, never values. The
  log outlives what it describes, and part of it cannot be edited. A receiver
  that needs more reads it through the API with its own permission.
- **Schema version.** Fields may be added within a version. Removing or changing
  one needs a new version.
- **No event for derived-asset edges or dirty marks.** ADR-006
  describes them and is not built, and ADR-015 proposes to replace it.
- **An original upload that has a version 0** (ADR-005) leaves the version events
  with `version` 0. Its status is the asset's, so a change of it is only
  `asset.status_changed`.
- **Deleting an asset is one event.** Its versions go with it, without an
  `asset.version.deleted` for each.
- **Not recorded yet:** the checksum and integrity result that Serve adds to a stored
  file, the certificate status of a site host, compatibility credentials that are issued or revoked, a
  bucket's default access, members, and projects and buckets that are created or deleted.
- **A name that goes to another project.** A custom domain that was never verified
  yields to a project that proves it holds the domain (ADR-013 B5). The project
  that held the name gets `site_host.released` with the actor `system`, so its log
  does not say who took the name.
- **Demo assets write no events.** They have no project, and nobody could read
  the log.
- **A filter** is an exact type, a prefix such as `asset.version.*`, or `*`.

#### Renaming asset events

Migration 0024 renames `asset.access.changed` to `asset.access_changed` and
`asset.active_version.changed` to `asset.active_version_changed`. Exported files
keep their original names.

1. Before deployment, count affected events, deliveries (including tests)
   and subscriptions. Save the cursors of readers following the event list.
   Prepare receivers for both spellings, even on retries of one delivery ID.
   Upgrade the CLI wherever `webhook listen` runs. Old listeners filter locally
   and can skip renamed events. Recover missed events from the log.
2. Deploy. Until all old writers and senders have stopped, keep the old names
   in subscriptions. An old writer creates no delivery for a subscription with
   only the new name. Later updates cannot recover it. Send no test events of
   either type during this window. Old senders omit the data for new names.
3. Once all writers and senders have upgraded, run the three statements below
   in order and count again. The third keeps only the first occurrence of each
   name it converts, even if the target already appeared several times.
   Other values keep their order and repeats.
4. Resume readers from the saved cursors and deduplicate by event ID. Old
   filtered lists can skip renamed rows, even with `asset.*`. Use only the new
   names for the test route and `webhook trigger`. Subscriptions accept both.
5. If you skip the statements, the new release still matches old filters and
   shows the new names. Old spellings can remain in all three tables. Run the
   statements before support for the old names ends.
6. To roll back, pause writers and senders, restore dotted names in all three
   tables and start the old release. Run the statements after the next upgrade
   because migration 0024 runs only once.

```sql
UPDATE events
SET type = CASE type
  WHEN 'asset.access.changed' THEN 'asset.access_changed'
  WHEN 'asset.active_version.changed' THEN 'asset.active_version_changed'
END
WHERE type IN ('asset.access.changed', 'asset.active_version.changed');

UPDATE webhook_deliveries
SET event_type = CASE event_type
  WHEN 'asset.access.changed' THEN 'asset.access_changed'
  WHEN 'asset.active_version.changed' THEN 'asset.active_version_changed'
END
WHERE event_type IN ('asset.access.changed', 'asset.active_version.changed');

UPDATE webhook_endpoints
SET events = (
  WITH mapped AS (
    SELECT key, value, CASE
      WHEN value IN ('asset.access.changed', 'asset.access.*') THEN 'asset.access_changed'
      WHEN value IN ('asset.active_version.changed', 'asset.active_version.*') THEN 'asset.active_version_changed'
      ELSE value END AS name
    FROM json_each(webhook_endpoints.events)
  ), positions AS (
    SELECT key, name, min(key) OVER same_name AS first_key,
           max(name <> value) OVER same_name AS renamed
    FROM mapped WINDOW same_name AS (PARTITION BY name)
  )
  SELECT json_group_array(name) FROM (
    SELECT name FROM positions WHERE NOT renamed OR key = first_key ORDER BY key
  )
)
WHERE EXISTS (
  SELECT 1 FROM json_each(webhook_endpoints.events)
  WHERE value IN ('asset.access.changed', 'asset.active_version.changed', 'asset.access.*', 'asset.active_version.*')
);
```

#### Actors

An actor is a `user`, a `service` or the `system`. A `service` is a compatibility
credential, by its ID, or a program that `SERVICE_CLIENTS` lists
([ADR-016](016-external-directory-authorization.md) decision 11), as
`client:<clientId>`. A user
is recorded by a random ID that Serve creates for each user and project, because
the user's own ID can be the identity provider's `sub`, whose format Serve does
not control. The table `event_actors` says who is behind the ID. The query API
resolves it for a caller who may read the log. A webhook receiver gets the random
ID only. `api_key` is added when ADR-014 adds keys.

**Written with the change.** The event is inserted in the same database batch as
the change it records, so a crash loses both or neither. The SQL stores do this
themselves: a write names the event that describes its row, and the event is
inserted from that row with `INSERT … SELECT`. A write that changed nothing
therefore leaves no event, and use cases do not have to remember to emit one.
`seq` is an auto-incremented key, so it gives the order of commits, which a
timestamp does not.

### 2. Reading the log

```
GET /api/v1/projects/:id/events
  ?type=asset.version.*              an exact type, or a prefix ending in .*
  ?assetId=…
  ?after=2026-12-01T00:00:00Z        inclusive
  ?before=2026-12-24T00:00:00Z       exclusive
  ?order=desc                        desc (default) reads back, asc follows forward
  ?limit=50                          1 to 200
  ?cursor=…                          from the page before; `latest` starts at the end of the log
```

It needs `manage_webhooks`, since it shows who did what. With `order=asc` the
answer always has a cursor, also on an empty page, so a client can follow the
log without a gap. `webhook listen` works this way. After the database is restored
to an earlier state, a cursor from beyond it answers 400 until the log has passed
it. A client that asks again only after that gets no error and misses what was
written in between, so after a restore every client starts again with `latest`.

It covers the live database: the last 30 days, or the whole period on a
deployment without a warehouse.

### 3. Retention, export and erasure

**Events stay in the live database for 30 days. They are then exported to an
analytics warehouse, kept there for 5 years, and deleted.** An event is
therefore kept for 30 days plus 5 years, counted from its own timestamp, so a
late export does not extend it. Both lengths are settings with these defaults.
On D1 the live window cannot be shorter than 30 days (see "After a restore").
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
| Queues | [4 days](https://developers.cloudflare.com/queues/configuration/configure-queues/), at most 14 | The default. A message says "look now" and carries nothing of an event |
| Workers Logs | [At most 7 days](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) | Do not log event contents |
| Basin Catalog and R2 | None | 5 years, set by Serve |
| SQLite or another SQL database off Cloudflare | None | See "Without Cloudflare" below |

D1 has no default to follow, so the number is ours. 30 days is recommended
because it equals the only hold time D1 does define, its backup window, and it
is long enough for webhook replay, since retries end within about a day. For 30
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
| `pending` | The day ended at least 30 days ago and still has live rows | Claim the day, write its rows to staging files and a manifest with a checksum of each, then start the container |
| `running` | A run holds the lease, from before staging on | The container checks the files against the manifest, adds the rows and compares every column with what was staged. A later run of the job asks it how that ended. If the lease runs out, the day is `pending` again |
| `confirmed` | Every staged event was found in the warehouse exactly once | Delete those IDs, and only those, from the live database. If the day still has live rows, or a staging file is gone, it is `pending` again |
| `done` | The day has no live rows | None |

- **No loss.** A live row is deleted only by an ID that was read back from the
  committed table. A row that was not staged stays live and goes into
  the next attempt. A row whose webhook delivery is still open also stays.
- **No duplicates.** The container adds rows with
  [`MERGE INTO`](https://iceberg.apache.org/docs/latest/spark-writes/#merge-into)
  on the event ID, limited to that day's `timestamp` range, and inserts only the
  IDs that are missing. Each merge is one atomic commit, so running a day again
  adds nothing. Iceberg does not notice two such merges at the same time, and both
  could add a row. So every run uses the same Durable Object, which starts one
  container at most. The container runs one task at a time and stops itself before
  its lease ends. If the check still finds an ID twice, the job deletes that ID from the warehouse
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

Until the exporter is deployed, events stay in the live database for the whole
period. The first export is due 30 days after the first event.

**Storage.** The warehouse has its own R2 bucket with one table: the event
columns, partitioned by the month of `timestamp`. The staging files and the
erasure list below are in a second private bucket. The job runs in a Worker of
its own, which starts the container and holds the warehouse token. The Worker
that serves the public API has no access to either bucket, so a fault there
cannot read or erase the history. A lifecycle rule deletes staging files after
one day.

**The container.** It uses the
[`durable_object` scheduling policy](https://developers.cloudflare.com/containers/configuration/scheduling-policy/),
which is in public beta. The `default` policy is deprecated, and an application
cannot change its policy later. With this policy the code picks the image and the
size when it starts the container, and an idle container stops after 25 minutes. The
image runs its process as a user without root rights, but on Cloudflare
[that restricts nothing](https://developers.cloudflare.com/containers/api/durable-object-container/#exec)
under this policy. The limits on the container are its token, which reaches the
warehouse bucket only, and that it holds nothing else.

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
  removes the user ID from the `created_by` columns of site hosts (null) and
  compatibility credentials and S3 access keys (`erased`, as that column cannot be null), which could otherwise be matched to an event. After that Serve
  has no record of whose events they were, in the live database or in the
  warehouse, and no file has to be rewritten. The project keeps its history. The
  project, time and type of an event remain, so someone who knows that a project
  had one member can still guess. The account itself, `projects.owner_id` and
  `members.user_id`, is not part of this. Remove it first, or the person's next
  write makes a new actor ID.
- **Unused actor IDs.** A row in `event_actors` is unique per user and project,
  is created in the same batch as the event, and records when it was last used.
  The job deletes it once its last event is past the full period.
- **One deleted project.** Deleting a project does not erase its events. On an
  operator's request every event with that `project_id` up to the time of the
  request, its delivery rows and its actor IDs are deleted, first in the live
  database and then in the warehouse.
- **When a warehouse row is really gone.** Queries stop seeing it at once, but a
  delete in Iceberg [only marks old files for cleanup](https://developers.cloudflare.com/basin-catalog/deleting-data/#what-happens-during-deletion).
  Once a week one cleanup task runs `expire_snapshots` for snapshots older than 7 days,
  keeping only the current one, and `remove_orphan_files` for files that a
  crashed run left behind. The files are gone about two weeks after the delete.
  This needs the table's delete, update and merge modes set to copy-on-write,
  so that a delete rewrites the file and does not only add a marker.
- **When a live row is really gone.** D1 Time Travel can restore it for 30 days,
  and this cannot be turned off. An erasure is complete after that.
- **After a restore.** A D1 restore brings back erased rows and forgets the
  request. The request is therefore first written to an erasure list outside the
  database, as one small file with the project ID, or for a person the random actor IDs, the
  hostnames with their claim times, and the credential IDs that named them. It never
  holds the user ID. The job applies the whole list every day, so erased data returns for at most a day
  after a restore. It removes an entry only after a run that reached
  every store the entry concerns (for a person only the live one), found nothing
  left to change, and came at least 35 days after the last change.
  No restore point still holds the data then, and an erasure that keeps failing
  is never forgotten. With a live window under 30 days, a restore could also lose
  `event_actors` rows for events already exported, and with them who did it. An
  operator who restores to a point before the event log existed repeats the recent
  erasures. After any restore, let the exporter run once before you ask for an
  erasure: until then the API Worker may not know that there is a warehouse.

**Asking for an erasure.** An operator sends `{"userId": "…"}` or
`{"projectId": "…"}` to `POST /api/internal/events/erasures`, with
`EVENT_ERASURE_SECRET` as the bearer token. `userId` is the user's ID in the
external directory (ADR-016), or without one the subject of their token. Site hosts
claimed by an older release with an external directory hold the subject instead, so
there send a second request with the subject. The route takes no other credential, and
answers 503 while that secret is not set, is shorter than 32 characters, or is the
same as `INTERNAL_API_SECRET`. Where an exporter works on the database, the route
answers 409 and the request goes to the exporter's own `POST /erasures`, which also
writes the list. When
the answer has `"complete": false`, send the request again. Without an exporter, send
it once more after a minute in any case: a write that was under way during the first
one can add an event to it.

#### Who may query it

Data access in Basin stops at the bucket. Access can be limited to
[one table](https://developers.cloudflare.com/basin-catalog/platform/role-based-access-control/)
for catalog metadata, but the R2 permission needed to read the data covers the
whole bucket, and no permission per row is documented. Separate tables per
project would therefore not separate tenants. So:

- No tenant, and no code acting for a tenant, sends SQL to the warehouse.
- A project reads its own events through the query API (§2), which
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
in Serve changes. An operator may set a shorter period. The erasure list is
not built without the exporter, so an operator who restores a backup repeats the
erasures.

On D1 without a warehouse the 10 GB limit applies. At 1 million events a month
the database is full in about 20 months, so such a deployment needs the
warehouse or a shorter period.

#### Cost

These are assumptions, made before any event was written: 1 million events a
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

#### Not yet tested on Cloudflare

The job was tested with Spark on a local Iceberg catalog: a killed run leaves the
table unchanged, a second run adds nothing, whole months are dropped without
rewriting files, and an erasure rewrites the files it touches. Before the exporter is relied
on, check against a throwaway Basin catalog that:

- a container on Cloudflare can write to it, and one day's export takes minutes;
- the container keeps running between two scheduled runs, and stops when it is idle;
- a delete that collides with automatic compaction fails cleanly and succeeds on
  retry. The job retries five times, but no test has produced such a collision yet,
  not even a local one;
- each token reaches its own buckets only, and a read-only token can run Basin
  SQL.

#### Decided

| Question | Decision |
|---|---|
| Are delivery rows exported too? | No. They are deleted after 30 days |
| Does erasing a person remove the events or only the link to the person? | Only the link, so the project keeps its history |
| Does deleting a project erase its events? | No. They stay for the full period, and an operator erases them on request |
| Is it acceptable that Cloudflare does not guarantee the country the warehouse is stored in? | Yes. Asia-Pacific is preferred, with a [location hint](https://developers.cloudflare.com/basin-catalog/platform/data-location/), which is best effort. A customer who needs a guarantee needs another warehouse |

### 4. Webhooks

| Method | Path under `/api/v1/projects/:id/webhooks` | |
|---|---|---|
| `GET`, `POST` | `/` | List, create. Create answers `{ webhook, secret }` |
| `GET`, `PATCH`, `DELETE` | `/:webhookId` | Read, change (`url`, `events`, `description`, `enabled`), delete with its deliveries |
| `POST` | `/:webhookId/rotate-secret` | Answers `{ webhook, secret }` |
| `POST` | `/:webhookId/test` | Queues a made-up event of the given `type` |
| `GET` | `/:webhookId/deliveries` | The delivery log, by `status`: `pending`, `succeeded` or `failed` |
| `POST` | `/:webhookId/replay` | Queues past events again, by `eventIds` or the ones that failed |

All of them need `manage_webhooks`, which a workspace admin has. A project has at
most 20 webhooks.

- **The secret** is shown when it is created or rotated, and never again. After a
  rotation the secret it replaced also signs for 24 hours. A second rotation within that
  time drops the older one at once.
- **A test event** carries `"test": true` and never enters the log. It takes no
  data from the caller: a signed message with content that somebody typed would
  look like a real event.
- **A replay** covers events that are still in the live database, at most 100 in
  a call. It is a new delivery with a new `webhook-id`, or a receiver that drops
  duplicates would drop it.
- **Limit.** A project may make 100 test and replay deliveries a minute.

**Signing** follows [Standard Webhooks](https://www.standardwebhooks.com/), so
receivers can use existing libraries.

- Headers `webhook-id`, `webhook-timestamp` and `webhook-signature`.
- HMAC-SHA256 over `{id}.{timestamp}.{raw body}`, sent as `v1,<base64>`, with one
  signature for each valid secret, separated by a space.
- `webhook-id` is the delivery ID. It stays the same on every retry. The event ID
  is in the body.
- `webhook-timestamp` is the time of the attempt in seconds. Every retry is signed
  again, or it would fail the receiver's tolerance, usually five minutes.
- The secret is 32 random bytes, written as `whsec_` and base64. The HMAC key is
  the decoded bytes.

**Secrets at rest.** HMAC needs the secret itself, so a hash is not enough.
Secrets are encrypted with AES-256-GCM under a key from `WEBHOOK_SECRET_KEYS`,
which is never in the database. The project and endpoint IDs are bound into the
ciphertext, so a secret copied to another row does not open. To change the key, add
the new one, make it active and keep the old one. The scheduled job seals every
secret again and logs how many it did. When it reports none left, drop the old key.

### 5. Delivery

**One row for each delivery is the record of what is owed.** It is inserted in
the same batch as the event, for every enabled webhook whose filter matches. A
queue message only says "look now". A lost message costs time, not a delivery,
because a scheduled run every ten minutes, on a trigger of its own, also sends
what is due. On Cloudflare one such run makes at most 200 attempts, so without the
queue a deployment sends at most 1,200 an hour, and more than that piles up. The queue is
needed for anything but a trial. On Node the process wakes itself, and the schedule
only picks up what a restart left.

- **Claiming.** A sender claims a row in one conditional update that adds one to
  its attempts and sets a lease of 60 seconds. Two senders cannot hold one row.
  A crash after sending still uses up an attempt. A result is saved only while
  the sender holds the lease. Every sender frees rows whose lease has ended before
  it claims, so what a crash leaves does not block its project.
- **At least once.** A receiver can get a delivery twice and drops the second by
  `webhook-id`. Order is not guaranteed.
- **Fairness.** At most two deliveries of a webhook and four of a project are in
  flight. The project with the fewest goes first, then the webhook served longest
  ago, so receivers that never answer do not hold back other projects.
- **Slow webhooks.** An attempt of 2 seconds or more, address lookup included, makes
  its webhook slow for an hour, even if later attempts are quick or its URL changes. A fault of
  Serve's own DNS resolver can do this too. Its webhooks then share the slow places. Slow webhooks get at most three of the four
  places of their project and three quarters of the places of a sender, so no number
  of them stops the others. Slow and quick webhooks of a project take turns
  separately, so neither uses up the turn of the others. A webhook counts as quick until its first slow attempt,
  so somebody who keeps making new projects and webhooks can still delay others, but
  a new webhook waits behind those that have waited longer. Serve does not limit how many projects a user creates.
- **Success** is a 2xx whose headers and body arrive within 15 seconds, address
  lookup and connection included. Reading stops at 16 KiB. Everything else is a
  failure, a 3xx too.
- **Retries.** Five attempts in all: at once, then after 1 minute, 5 minutes, 30
  minutes and 2 hours, each with up to 20 percent added at random. A longer
  `Retry-After` is respected, up to 6 hours. After the fifth failure the delivery
  is `failed` and only a replay sends the event again. So is one that is still owed
  after 7 days, because an event cannot be exported or deleted while a delivery of
  it is open. This also holds after webhooks are switched off.
- **Switching off.** A webhook is disabled after 50 failures in a row over at least
  24 hours, or when it answers `410`. Its open deliveries end, as below. A `webhook.disabled`
  event says so. Nobody is notified in another way. A failure on Serve's side does
  not count: a missing key, or a DNS lookup that fails. A new URL starts at zero, and
  an answer from the old one does not touch it.
- **Ending what is owed.** Deleting or disabling a webhook changes only the row of the
  webhook, so it takes about a millisecond however much is owed. From then on nothing
  owed is sent, also if a sender had already claimed it, and also if the webhook is
  enabled again. Only a request already on its way still arrives. The delivery log
  shows what was owed as `failed` with `endpoint_disabled`. The schedule then ends or
  deletes the rows, 500 at a time and at most 50,000 of each kind in one run, so other
  queries get their turn. What is still owed goes first, so the long log of one deleted
  webhook does not hold up others. An event whose delivery is not ended yet waits for
  that before it is exported or deleted. If a webhook is enabled again and the clock of
  the server then goes back, deliveries made in that time end as `endpoint_disabled` too,
  until the schedule has run. Once webhooks are on, do not go back to a release before
  #132 (`cb5a3175`), because it sends deliveries that were ended.
- **Limit for each project.** A project can be owed 10,000 deliveries. Above that a
  change is recorded as an event as always, but no delivery is written for it. The
  delivery log of each webhook then has one `failed` entry for each hour, with the
  error `project_limit`, the number of deliveries left out and the first event. The
  event log has the others, and they can be replayed by ID. The limit is looked at once
  for each event, so a project can go over it by the deliveries of one event. A replay
  is made above the limit too, and is held only to its own limit of 100 a minute. What a
  deleted or disabled webhook was owed counts until the schedule has cleared it.
- **Delivery log.** One row for each delivery with the last status code, a fixed
  error word and the duration. It is kept for 30 days and not exported. There is no
  history of single attempts.

### 6. Webhook URLs that point at internal addresses

Serve sends requests to a URL that a user typed. Without limits that lets a user
reach systems only the server can reach.

- `https` only, on the default port, with no user name or password, and a host name
  rather than an IP address in any notation. Names that never belong to a public
  host, such as `localhost`, `.local` and `.internal`, are refused.
- Serve's own hosts are refused: the API, the site suffix, verified custom domains
  and the compatibility hosts.
- The host is resolved, and it is refused if any of its addresses is not public:
  private, loopback, link-local, shared (CGNAT), multicast, reserved,
  documentation, or an IPv6 form that carries an IPv4 address. The metadata
  addresses of the large clouds are covered.
- All of this is checked when a URL is set and again at every attempt.
- Redirects are not followed.
- The response body is neither stored nor shown. A status code, a duration and an
  error word are.
- A host with no address gets the same answer as one with an internal address, so
  nobody can find out which names a private DNS server knows.

An operator who has to reach an internal receiver names its host in
`WEBHOOK_ALLOWED_INTERNAL_HOSTS`. That lifts the address check for that exact name
and nothing else. So the receiver still needs `https`, a valid certificate and an
ordinary name, such as `hooks.corp.example.com`. `receiver.internal` stays refused.
A project cannot set this.

**What the Cloudflare runtime cannot check.** On Node, Serve connects to the
address it checked, so none of the following applies there. On Workers:

- Serve resolves the host over DNS over HTTPS and checks the answer. `fetch` then
  resolves it again. It cannot be told which address to use, and does not say which
  one it used. A DNS answer that changes in between, or differs by location, gets
  past Serve's check.
- What is left then is the platform's own refusal.
  [Cloudflare lists](https://developers.cloudflare.com/workers/runtime-apis/fetch/)
  `0/8`, `10/8`, `127/8`, `169.254/16`, `172.16/12`, `192.168/16`,
  `255.255.255.255`, `::1`, `fc00::/7`, `fe80::/10` and internal Cloudflare ranges
  (read 2026-12-24). It does not mention CGNAT, multicast or IPv4-mapped addresses.
- A `fetch` to a host in the deployment's own zone goes straight to that host's
  origin, past the zone's own protection. Serve refuses the hosts it knows. It does not know
  other hosts in the zone. The
  [`global_fetch_strictly_public`](https://developers.cloudflare.com/workers/configuration/compatibility-flags/)
  flag changes this routing for every `fetch` of the Worker. It does not block any
  address, and it is not set. **Do not enable webhooks on a deployment whose zone also
  holds origins that rely on the zone for protection.**
- `fetch` does not tell a DNS, TLS or connection failure apart, so all three are
  reported as `connection`.

### 7. Command line

```bash
reearth-serve event list --project <id> --type "asset.version.*"

reearth-serve webhook create --project <id> --url https://hooks.example.com/serve --events "asset.version.*"
reearth-serve webhook list|get|update|delete|enable|disable|rotate-secret
reearth-serve webhook deliveries <webhook> --project <id> --status failed

# Follow the log and forward each event to this machine, signed with a secret made for the session
reearth-serve webhook listen --project <id> --forward-to http://localhost:3000/hook --events "asset.*"

# A made-up event, to a webhook or to this machine
reearth-serve webhook trigger asset.version.created --project <id> --to <webhook>
reearth-serve webhook trigger asset.version.created --forward-to http://localhost:3000/hook

reearth-serve webhook replay <event>... --project <id> --to <webhook>
reearth-serve webhook replay --failed --project <id> --to <webhook>
```

`listen` polls the query API with a cursor and needs no open connection to Serve,
so it works the same on every platform. The secret it signs with is new for each
session, unless `REEARTH_SERVE_WEBHOOK_SECRET` holds one.

### 8. Personal data

- The rules of §1 keep content out of the log, and the warehouse holds the same
  fields as the live table and nothing more.
- A random actor ID points to a person only while its row in `event_actors` exists.
  §3 describes erasure.
- A payload that a webhook receiver already has cannot be erased by Serve.

### 9. Settings

| Name | Default | |
|---|---|---|
| `WEBHOOK_SECRET_KEYS` | unset | Secret. `{"active":"<kid>","keys":{"<kid>":"<base64 of 32 bytes>"}}`, at most two keys. Unset, webhooks are off |
| `WEBHOOK_ALLOWED_INTERNAL_HOSTS` | none | Host names, separated by commas (§6) |
| `EVENT_ERASURE_SECRET` | unset | Secret, 32 characters or more, for erasure requests (§3). Unset, that route answers 503 |
| `EVENT_LIVE_DAYS` | 30 | At least 30 on D1, 7 elsewhere |
| `EVENT_ARCHIVE_DAYS` | 1825 | At least 30 |

A webhook setting that cannot be used leaves webhooks off, as if it were not set, and
logs an error that names the setting and the reason but never the value. Files are
delivered as before. While webhooks are off, changes are recorded but no delivery is
written for them, so look for `Webhooks are off` in the log after a change to these
settings. To send what was missed, list the project's events of that time and replay
them by ID.

A period that cannot be taken at its word stops the process, because a wrong one
deletes the log early. On Cloudflare, set the two periods in `wrangler.toml` only. A
deploy drops a value set in the dashboard, and the default may be shorter. The two periods must be the same on the API Worker and the
exporter, whose other settings are described in `runtime/event-exporter/wrangler.toml`.

### 10. Setting it up on Cloudflare

Webhooks. Do all of this before the last step, which turns them on:

1. Set an alert on the size of the D1 database at 5 GB, half of what D1 allows. Every
   change to an asset adds an event, and every webhook adds a delivery, so a busy
   client can fill the database. At the limit uploads and deletes fail for everyone.
   Nothing in this repository creates the alert.
2. Check that the Cloudflare zone of the API Worker holds no origin that relies on the
   zone for protection, such as Access or firewall rules. A request from Serve to a
   host in its own zone goes past those (§6). If there is one, protect the origin
   itself first, or leave webhooks off.
3. Create the queue `reearth-serve-webhooks` first. Then remove the comment signs from its
   block in `wrangler.toml` and deploy. A deploy fails while the queue is bound but
   does not exist, which is why the block is commented out. Without the queue,
   only the schedule sends, slowly (§5).
4. Set the secret `WEBHOOK_SECRET_KEYS`. Then check that
   `GET /api/v1/projects/:id/webhooks` answers 200. A 501 means that webhooks are
   off, and the log says why.

Erasure:

1. Make a random value of 32 characters or more, for example with
   `openssl rand -base64 32`, and keep it with the operator's own credentials. Do not
   reuse `INTERNAL_API_SECRET`.
2. Set it on the API Worker with `wrangler secret put EVENT_ERASURE_SECRET`, or as an
   environment variable on Node. Until then erasure requests answer 503.
   With an exporter, requests go to the exporter instead, with its `OPERATOR_SECRET`.

The second cron trigger in `wrangler.toml` runs the deliveries and the deletion of
old events. It needs no setup.

Export:

1. Create two private R2 buckets, warehouse and staging. Give staging a lifecycle
   rule that deletes `staging/` after one day, and none for `erasures/`.
2. Enable the catalog on the warehouse bucket, with an Asia-Pacific location hint,
   and turn on compaction.
3. Create the job's token with a policy that names only the warehouse bucket. Check
   that it is refused on the asset bucket and the staging bucket.
4. Run the tests in "Not yet tested on Cloudflare" against a throwaway catalog.
5. Fill in `runtime/event-exporter/wrangler.toml`, set `CATALOG_TOKEN` and
   `OPERATOR_SECRET`, and deploy it by hand after migration 0015. From its first run
   on, erasure requests go to it.
6. Set the alerts of §3 on its `event_log_status` log line.

The exporter starts its container again when the catalog settings, the token or the
image have changed and no task is running, so a new token is used from the next run
that has a task. A container that does not answer a call within two minutes, or its
health check within six, is stopped, and the next run starts a new one.

To stop using the warehouse, remove the exporter and empty `event_tasks` by hand.
The API Worker recognises an exporter by its rows in that table. A setting that
somebody forgot would let an erasure answer "complete" while the warehouse still
held the data.

## Alternatives considered

### System queues for co-deployed systems

An earlier version of this ADR sent every event to Cloudflare Queues bound as
`EVENT_QUEUE_*`, for systems in the same account.

Not built. It works only on Cloudflare, while ADR-012 asks for one port on every
platform. The message would carry the event itself, so an erased event could stay
in a queue for up to 14 days. ADR-015 has engines learn of work from webhooks and
the API. Reconsider it if a consumer needs less delay than a webhook has.

### A fan-out queue and a dead letter queue

Not needed. The delivery rows are written with the event, so there is nothing to fan
out, and a delivery that has used its attempts is a row that can be seen and
replayed.

### Server-sent events instead of webhooks

Rejected. A connection held open between servers is fragile, and webhooks are what
receivers expect. `webhook listen` covers local development.

### A Durable Object per webhook, or Workflows

Rejected. Both work only on Cloudflare, and rows with leases already give retries,
state and visibility. A Durable Object could be added if a strict order per webhook
is ever needed.

### Events in KV

Rejected. KV cannot be queried by type, asset or time, and an entry expires whether
or not it was exported.

### Keep events in D1 for the whole period

Rejected on Cloudflare. A D1 database holds at most 10 GB, shared with the asset
metadata, and 5 years at 1 million events a month is about 30 GB. D1 storage costs about
40 times the R2 price. It is what a deployment without a warehouse does, since other SQL
databases do not have this limit.

### Keep 30 days only, or keep everything

Rejected. Events have to be kept for 5 years. The log says who did what, so it
should not outlive its purpose either.

### Parquet or NDJSON files without a catalog

Rejected. Erasing a project means finding and rewriting files by hand, with no
atomic commit across them, and a crash between upload and delete has to be handled for each
file. Basin SQL does not read files outside a catalog table.

### Load the warehouse through Basin Pipelines

Rejected. Nothing documented removes duplicates when a batch is sent again after an
unclear failure, events that fail the schema are dropped after they were accepted, and
an erasure cannot reach events still in the stream. Reconsider it if events ever have
to be in the warehouse within minutes.

### PyIceberg instead of Spark

Rejected for now. It needs far less memory, but it does not remove orphan files, and
Spark is the engine for which Cloudflare documents the deletes this design depends on.

### Webhooks without an event log

Rejected. The record must not depend on a delivery, and replay needs stored events.

## Consequences

- The changes to assets, versions, site hosts and webhooks that §1 lists are recorded
  with who caused them, in the same transaction as the change. §1 also lists what is
  not recorded.
- Every write costs a few more database rows. A failure to write the event fails the
  change.
- Receivers hear of a change within seconds on Node, and on Cloudflare where the
  queue is set up. Without it they wait for the schedule.
- On Cloudflare a small gap remains in the address check (§6).
- The export adds two buckets, a second Worker, a container image with Spark, three
  tokens and several alerts. A deployment without them keeps events in its database.
- Projects read the last 30 days through the API. Older events need an operator.

## Open questions

- Retention periods per project, and who pays. The periods are set per deployment.
- Fixed source addresses for deliveries. Some receivers require them.
- Other ways to notify somebody when a webhook is disabled.
