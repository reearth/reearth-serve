# ADR-021: Storing Results Made from Assets: Slots and `derivedFrom`

- **Status:** Proposed (2026-12-27)
- **Date:** 2026-12-27
- **Deciders:** @pyshx
- **Related:** ADR-004 (storage usage), ADR-005 (versions, version 0),
  ADR-007 (events), ADR-013 (site hosting), ADR-014 (access),
  ADR-015 (what belongs in Serve), ADR-016 (sign-in for programs),
  ADR-017 (integrity), ADR-018 (reading archives in place)

Nothing here is built. ADR-015 decides that slots and `derivedFrom` exist and
what they mean. This ADR decides how they work.

## Context

A program reads an upload, converts it, and wants to store the result where
people find it. ADR-015 gives it two ways:

| | Slot | Asset with `derivedFrom` |
|---|---|---|
| Made from | One version | One or more versions |
| Belongs to | That version, and is deleted with it | Itself |
| Access | Always that of the source asset | Its own. Starts restricted when a source is not public |
| Versions of its own | No | Yes |

Example: CityGML is uploaded. A program makes 3D Tiles from it and puts them in
the slot `3dtiles` of that version. Another program merges ten uploads into one
tileset and uploads it as an asset that names the ten.

## Decision in short

1. **One upload fills a slot.** The first result that is saved wins. The same
   result sent again gets the same answer. Another one gets 409.
2. **A result is one file, or one zip that is read in place.** At most 100 MB
   (100,000,000 bytes).
3. **Results have an address of their own,** `/derived/{id}/{name}/…`, and
   always the access of the asset.
4. **A result counts toward storage from the start of its upload until its record
   is removed.** One cleanup job removes what is left behind.
5. **`derivedFrom` is checked when the version is created,** and is fixed from
   then on.
6. **Two settings, `DERIVED_SLOTS` and `DERIVED_FROM`,** both off by default.

## Slots

### Names

A name is `role` or `role.variant`. Each part has 1 to 32 characters from `a-z`,
`0-9` and `-`, and starts with a letter or a digit.

| First part | Example | Who may fill it |
|---|---|---|
| Kept for Serve: `thumbs`, `archive`, `meta` | `thumbs` | Nobody. Refused with 400 |
| Known format: `3dtiles`, `pmtiles`, `mvt`, `cog`, `fgb`, `copc`, `terrain`, `parquet` | `3dtiles`, `3dtiles.lod2` | Any application |
| Anything else | `untiled.importance` | Any application, and only with a variant. The first part is the name of the application, by convention |

The lists are in the code. Names are checked when a slot is filled, not when it
is read, so a later change of the lists hides no result.

### API

All routes are under `/api/v1/assets/{assetId}/versions/{versionId}`, and need a
signed-in caller. The asset must belong to a project, and the version to the asset:
every lookup and every write uses both IDs. The right is checked before the body is
read. As everywhere under `/api/v1`, an unknown query parameter is refused with 400,
and so is `If-Match` or `Idempotency-Key` on a write.

| Request | Right | Answer |
|---|---|---|
| `PUT /slots/{name}`, the body is the result | `create_asset`, as for a new version | 201 with the result. 200 when the slot holds the same result already |
| `GET /slots` | `read_asset` | All finished results of the version. There are at most 100, so there are no pages |
| `DELETE /slots/{name}/{resultId}` | `delete_asset`, as for a version | 204. 404 when this slot of this version does not hold this result |

Headers of the `PUT`:

| Header | |
|---|---|
| `Content-Length`, `X-Content-SHA256` | Required. Serve checks both and stores nothing when one is wrong |
| `X-Filename`, `Content-Type` | Send the media type in `Content-Type` and the percent-encoded UTF-8 filename in `X-Filename`. Serve decodes the filename once before validation |
| `X-Slot-Primary` | Makes the body a folder: a zip, opened at this file, such as `tileset.json`. Percent-encoded and decoded once, like `X-Filename`. An empty value is refused |
| `X-Slot-Tool`, `X-Slot-Tool-Version` | Required. At most 100 printable ASCII characters each. Serve shows them and does not verify them |

A `Content-Encoding` is refused with 400. The body goes to storage as a stream, so
the 2 MiB limit of other API requests does not apply.

| `PUT` is refused with | When |
|---|---|
| 400 | The name, a header or the zip is not valid |
| 401 | The caller is not signed in |
| 404 | The version is not there, or the caller may not upload to the asset. A caller who can only read it gets 404 too, as for a new version |
| 409 | The slot holds another result; the answer names it. Or the version has 100 results and running uploads. Or the declared SHA-256 of the version is still being checked, so the version can still be rejected |
| 408 | The upload took longer than 15 minutes |
| 413 | The body is over 100 MB, or a storage quota is full |
| 422 | The bytes do not match the SHA-256 |

Every refusal is a problem document with a stable `code`, like all errors under
`/api/v1`. The three reasons for a 409 have a code each, so that a program can tell
a slot that is taken from a version that is still being checked.

**The same result** means the same SHA-256 and the same main file, or no main file
in both. The name of the tool does not count.

The `DELETE` names the result, so a late retry of it cannot delete a newer one.

```ts
interface VersionRef { assetId: string; versionId: string }

type SlotName = string & { readonly __brand: "SlotName" };
type ResultId = string & { readonly __brand: "ResultId" };

/** New kinds can be added, so the API document marks `kind` as open. */
type SlotContent =
  | { kind: "file"; filename: string; contentType: string }
  /** `contentType` is that of the main file. */
  | { kind: "folder"; primary: ArchivePath; contentType: string };

interface SlotResult {
  id: ResultId;
  assetId: string;
  versionId: string;
  name: SlotName;
  content: SlotContent;
  size: number;
  sha256: string;
  tool: { name: string; version: string };
  savedAt: number;
}

/** An upload that is running. It has no content yet, and no reader ever sees it. */
interface SlotAttempt {
  id: ResultId;
  assetId: string;
  versionId: string;
  name: SlotName;
  tool: { name: string; version: string };
  /** The declared size. It counts from now on. */
  size: number;
  projectId: string;
  workspaceId: string | null;
  /** Serve ends the upload at this time. */
  endsAt: number;
}

interface SlotStore {
  find(version: VersionRef, name: SlotName): Promise<SlotResult | null>;
  list(version: VersionRef): Promise<SlotResult[]>;
  /** Throws `QuotaExceeded`. */
  begin(attempt: SlotAttempt): Promise<"begun" | "version-gone" | "version-unverified" | "full">;
  /** Null when the attempt lost, or its version is gone. */
  save(id: ResultId, content: SlotContent, sha256: string, now: number): Promise<SlotResult | null>;
  /** Ends an attempt. Never touches a saved result. */
  cancel(id: ResultId, now: number): Promise<void>;
  /** False when this slot does not hold this result. */
  remove(version: VersionRef, name: SlotName, id: ResultId, now: number): Promise<boolean>;
}
```

### Filling a slot

1. **Look.** If the slot holds a result, Serve answers at once: 200 for the same
   result, 409 for another. It compares what the request declares and reads no
   body. This comes before every check of limits, so once a result is saved, a retry
   after a lost answer succeeds also while storage is full. A retry that comes
   before the save counts as a second upload, and can get 413.
2. **Begin.** One database write adds a row for the attempt, raises the storage
   counters by the declared size, and checks the quota. It does nothing when the
   version is gone or belongs to another asset, can still be rejected, or has 100
   rows. Bytes are stored only after it, so every stored byte has a row and is
   counted.
3. **Store.** The body goes to `derived/{assetId}/{versionId}/{resultId}/`. Each
   attempt has a place of its own, so two uploads never write the same key.
   After 15 minutes Serve ends the upload and the write to the store.
4. **Check a zip.** See [Folders](#folders).
5. **Save.** One database write records the event and then marks the row as the
   result. Both happen only if the row is still an attempt, its version exists,
   and the slot holds no result. The counters do not change. The row goes last,
   so the same write sent twice does nothing the second time.
6. **Lose.** An attempt that was not saved is cancelled. When step 3 or 4 failed,
   the answer says why. Otherwise Serve looks at the slot again, and answers 200
   for the same result, 409 for another, and 404 when the version is gone. If the
   slot is empty again, it answers 409 and the program repeats the upload.

**Cancel** is one database write that acts only on an attempt: it removes the row,
takes its size off the counters, and queues its files for deletion. Serve cancels
only after the write to the store has ended.

**When Serve does not know what happened,** in the store or in the database, it
reads the row by its ID. A saved row is a success. In every other case it changes
nothing and answers 500, because a write that was sent can still arrive. The
cleanup then cancels the attempt, a day after `endsAt` at the earliest. Until then
its size counts.

### Folders

Serve reads the directory of the zip and refuses the upload with 400 when

- the directory is larger than 32 MiB, or the zip has no files;
- an entry is encrypted, or uses a method that Serve cannot decode;
- an entry has a path that Serve does not serve, such as `../a` or `/a`, or two
  entries have the same path;
- the main file is missing, cannot be opened, or has a name that no request can
  ask for, such as one with a control character or a percent-encoded slash.

It looks at every record of the directory. The list of files that Serve makes for
uploads is not enough, because it leaves such records out.

Paths are exactly those of the zip, also when a result is read. Serve removes no
root folder, which it does for some uploads.

### Reading a result

`GET` and `HEAD /derived/{id}/{name}/…`. The `id` is a version ID, or an asset
ID, which selects the version that `/files/{id}/` serves.

| Address | One file | Folder |
|---|---|---|
| `/derived/{id}/{name}` and `/derived/{id}/{name}/` | The file | 302 to the main file, so that relative links in it work |
| `/derived/{id}/{name}/{path}` | The file when `path` is its filename, else 404 | That file of the zip, else 404 |

The redirect goes to a path on the same host, `/derived/{id}/{name}/{main file}`,
with each part of the main file percent-encoded, so that a name with `?`, `#`, `%` or
other special characters cannot lead anywhere else. It keeps `serve_token` when that
token allowed the request, and drops every other query. It has no `ETag`, ignores
`Range`, and is `no-store` for a protected asset. The next request is checked
again.

Links inside a result do not carry a token or a password. A client adds it to each
request, as for `/files/`.

- **Same rules as a file on the API host.** `Range`, `If-Range`, `ETag`,
  `nosniff`, and a download header for types that a browser would run. HTML in a
  result is never shown as a page on Serve's own hostname.
- **`ETag` contains the result ID.** A client that continues a download sends the
  `ETag` it has in `If-Range`, and gets the whole new file when the result was
  replaced. With `Range` alone it can put parts of two results together.
- **`Cache-Control: public, max-age=0, must-revalidate`,** also for a version ID,
  because a result can be replaced. A protected asset has `private` instead.
- **A folder can change under a reader.** Somebody who loads its files while it
  is replaced can get files of both results, and has to load it again.
- **A separate address.** Under `/files/{id}/` a slot could hide a file of the
  asset. On a site host `/derived/…` is a path of the site, as today.
- **Off means 404.** Both runtimes send `/derived` to the API, never to the UI. As
  for `/files`, the API's sign-in check and the anonymous session do not run there.
  The sign-in check would refuse a password. The rule covers `/derived` and
  `/derived/…` only, not `/derivedfoo`.

### Access

The access mode of the asset decides, at each request. A result has no access of
its own.

| Asset | Who can read its results |
|---|---|
| `public` | Everybody who knows the address |
| `restricted` | A signed-in caller who may read the asset, or a delivery token for the whole asset |
| `password` | A request with the password in `Authorization: Basic`. The limit on attempts is the one of the asset |

- A delivery token opens a result only when its `prefix` is empty. One for a
  folder does not, also when the folder has the name of the slot. A token for one
  version opens the results of that version only.
- There is no login page here, and the password cookie is ignored. A browser gets
  the same JSON answer as a program. So CORS answers never allow credentials,
  also not for refusals and `OPTIONS`.
- `Vary`, `no-referrer` for a token, and `no-store` for the errors of a restricted
  asset are as for `/files/`.
- Access is checked before the slot is looked up. Without it, a caller cannot
  learn which names exist.

```ts
/** What a delivery token has to cover. */
type TokenTarget = { kind: "path"; path: AssetPath } | { kind: "whole-asset" };
```

**What an application must not do.** It puts into a slot only what it made from
that version. A program that can read several assets could put data of a
restricted asset into a slot of a public one, and Serve cannot see that. Such a
result belongs in an asset with `derivedFrom`.

### Storage usage

- Every row counts with its size, whether it is a result or a running upload, from
  step 2 on. It counts for the project and the workspace that the asset had then,
  and holds both IDs. The quota check includes the room that unfinished uploads of
  assets hold already.
- Removing a result is one database write: its row goes, its size is taken off, and
  its files are queued for deletion. A repeated removal finds no row and changes
  nothing.
- The daily recount (ADR-004) adds the rows of a scope by the IDs they hold, not
  through the assets or projects of today. A project or a workspace keeps its
  counter while a row counts for it, also when it was deleted itself. Without this
  rule the recount would forget the bytes, and the later removal would take them
  off a second time.
- The number of assets in the counters does not change.

### Cleanup

Right after a version or an asset is deleted, Serve removes the results of up to 40
of its versions, so their storage comes back at once. A step of the scheduled job
does the same for what this misses, for example when an asset has more versions or
an older release deleted it. Results of assets that the scheduled job deletes itself,
because they expired, are left to that step too. It has its own share of the requests
that a run may make. All of this runs whether `DERIVED_SLOTS` is on or off.

| Ends | When |
|---|---|
| Results | Their version is gone |
| Attempts | A day after `endsAt` at the earliest, also when their version is gone. No request to a store lasts that long, so no file can arrive afterwards |

- **"Gone"** means that no version with this ID belongs to this asset. Version 0
  has no row in `asset_versions`. It exists while the row of its asset names it and
  does not say that the original was deleted (ADR-005).
- **One write for each version:** its results go, their sizes are taken off, and the
  one prefix `derived/{assetId}/{versionId}/` is queued for deletion. The write leaves
  attempts alone. The file of a running upload can still arrive, and only the row of
  the attempt leads to it. The upload cancels its attempt when it finds that the
  version is gone, or the cleanup does it later.
- **A run is limited.** It cancels up to 200 attempts of up to 40 versions, oldest
  first, with one write for each version. It looks at 5,000 results in the order of
  their IDs, and removes those of up to 40 versions. It saves its place in
  `maintenance_state` after the removals, and starts again at the end.
- **What the limits mean.** With a run every ten minutes, 240 attempts an hour can
  end when each belongs to another version, and up to 1,200 when versions have
  several. After a larger burst, the attempts of other projects count for longer than a
  day. Results that were not removed right after the delete count until the step
  reaches them. With 500,000 results in the database that takes up to 17 hours, and
  longer when more than 40 versions wait. All projects share one queue for the
  deletion of files, as today, so many deletions in one project can delay those of
  others. That does not delay the counters, which go down when the rows go.
- **Readers do not wait for it.** The version is looked up at each request, so a
  result answers 404 as soon as its version is deleted.
- **Taking version 0 back** (`ORIGINAL_VERSIONS=undo`) leaves out every version 0
  that has a row here or names sources itself. The query leaves them out before it
  takes a page, so that they cannot fill every page and stop the others. The write
  and its events check it again, because an upload can begin in between.
  A version 0 that is only named as a source is taken back, and the link to it then
  points to nothing.

### Events

| Event | Data |
|---|---|
| `asset.derivation.ready` | `assetId`, `versionId`, `version`, `resultId`, `format`, `size` |
| `asset.derivation.deleted` | `assetId`, `versionId`, `version`, `resultId` |

`format` is the first part of the name when it is a known format, else `null`. New
formats can be added. Events hold no text that a caller chose (ADR-007), so the full
name and the tool are in the list of slots only. When a version is deleted, its
results get no event of their own.

An endpoint that subscribes to `asset.*` gets the new events too.

## `derivedFrom`

### Rules

An upload can name the versions that it was made from.

| Upload | How it names them |
|---|---|
| Direct | Header `X-Derived-From: {assetId}:{versionId}, …` |
| Presigned, single or multipart | `"derivedFrom": [{ "assetId": "…", "versionId": "…" }]` when the upload starts |

- **1 to 50 different versions.** An empty list or the same version twice is refused
  with 400. So is an upload without a project.
- **Same project.** Every source must exist, belong to the project of the new
  version, and be readable for the caller. Each version must belong to the asset
  it is named with. If one fails, the upload is refused with 400, and the answer
  does not say which source or why. Its `errors` name the whole field and no
  position in the list.
- **A new asset starts restricted** when a source is not public. That is every mode
  except `public`, also one that Serve does not know. The answer of
  the upload shows the access mode that was stored.
- **A new version of an existing asset** is refused with 409 when a source is not
  public and the asset is not `restricted`.
- **Fixed.** The sources of a version never change. Later changes to a source
  change nothing here.

The write that creates the version checks all of this again except the caller's
role, because sources and access can change while the body arrives. For a new
asset, that write also sets the access mode, so there is no moment in which the
result is public. If a check fails, nothing is created.

A presigned upload keeps its sources in the upload session. The caller who
completes it can be another person than the one who started it, and needs the right
to upload and to read the sources. Sources in the completing request are refused with
400. After a 409 the session stays, so that an editor can restrict the asset and
complete the upload.

```ts
/** 1 to 50 different versions, checked when a request is parsed. */
type Sources = readonly VersionRef[] & { readonly __brand: "Sources" };

interface VersionWithSources {
  derivedFrom?: VersionRef[];
  /** At least one source is deleted, or the caller may not read it. */
  derivedFromIncomplete?: true;
}
```

The API shows the sources with a version, in the order they were given. It looks at
each request which of them the caller may read, and leaves the others out.

**What does not carry the field:** the storage-compatible APIs, imports, copies,
and events.

**While `DERIVED_FROM` is off,** an upload that names sources is refused with 400.
So is completing an upload that was started with sources. Serve never drops the
field in silence. Sources that are stored already stay visible.

### Publishing a result made from restricted data

An editor can make the result public later, like any asset, and the change is an
event. The rule prevents a mistake. It does not stop somebody who wants to
publish: the same editor can publish the source itself.

## Settings

| Setting | Values | Needs |
|---|---|---|
| `DERIVED_SLOTS` | `on`, `off` (default) | Nothing. A slot needs a version ID, and a first upload gets one only with `ORIGINAL_VERSIONS=on`. IDs that exist stay valid when that is turned off |
| `DERIVED_FROM` | `on`, `off` (default) | `ORIGINAL_VERSIONS=on`, so that every new asset has a version that can hold its sources |

Another value, or `DERIVED_FROM=on` without its need, is a configuration error,
as for `SERVICE_CLIENTS` (ADR-016 decision 11).

Turning on `ORIGINAL_VERSIONS` sends one `asset.version.created` for each asset
of a project that gets a version 0. An application must not start a conversion
for each of them unless somebody wants that.

## Tables

```sql
-- In a migration of its own, with the next free number
CREATE TABLE version_slots (
  id            TEXT PRIMARY KEY,    -- the result ID
  asset_id      TEXT NOT NULL,
  version_id    TEXT NOT NULL,
  name          TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('writing', 'ready')),  -- an attempt, or a result
  project_id    TEXT NOT NULL,       -- what it counts for
  workspace_id  TEXT,
  ends_at       INTEGER NOT NULL,
  size          INTEGER NOT NULL CHECK (size >= 0),
  tool          TEXT NOT NULL,
  tool_version  TEXT NOT NULL,
  -- Set when the result is saved:
  sha256        TEXT,
  filename      TEXT,                -- of one file
  content_type  TEXT,                -- of the file, or of the main file
  primary_path  TEXT,                -- of a folder
  saved_at      INTEGER
);
CREATE UNIQUE INDEX idx_version_slots_ready ON version_slots(version_id, name) WHERE state = 'ready';
CREATE INDEX idx_version_slots_version ON version_slots(asset_id, version_id);
CREATE INDEX idx_version_slots_writing ON version_slots(ends_at) WHERE state = 'writing';
CREATE INDEX idx_version_slots_results ON version_slots(id) WHERE state = 'ready';
CREATE INDEX idx_version_slots_project ON version_slots(project_id);
CREATE INDEX idx_version_slots_workspace ON version_slots(workspace_id) WHERE workspace_id IS NOT NULL;

-- In a migration of its own, with the next free number
CREATE TABLE version_sources (
  version_id         TEXT NOT NULL,
  position           INTEGER NOT NULL,
  asset_id           TEXT NOT NULL,
  source_asset_id    TEXT NOT NULL,
  source_version_id  TEXT NOT NULL,
  PRIMARY KEY (version_id, position)
);
```

Both are new tables, so existing rows do not change. The cleanup step also
removes the rows of `version_sources` whose `version_id` is gone, with a place of
its own. A row whose source is gone stays. Either table can be
built first.

## Going back

- **Unset a setting:** writing stops, and `/derived` answers 404. Cleanup and
  counting go on.
- **An older release** is safe until the first upload to a slot begins, or the first
  upload with sources starts. After that, the oldest safe release is the one that
  connected the setting. An older one counts storage without the results, takes
  version 0 back from versions that hold results, and completes an upload without
  its sources, so a result that should be restricted is public.
- **Turn a setting on only when no older release is running.**

## Security

| Entry point | Who can use it |
|---|---|
| `PUT` and `DELETE` of a slot | Editors of the project. A program is one when the operator lists it as an editor (ADR-016 decision 11). Not storage compatibility keys |
| `GET /slots` | Callers who may read the asset |
| `/derived/…` | As the asset |
| `derivedFrom` | Editors. It shows and accepts only sources that the caller may read |

- A program that is taken off the list, or an editor who loses the role, can finish an
  upload that was already running. Its body and the write to the store end within 15
  minutes. The save after them has no time limit, so in rare cases, such as a slow
  database, the result appears later. It cannot appear after its attempt was
  cancelled. Direct uploads check the role only at their start too.
- Known and accepted: an editor can start 100 slow uploads and so keep a version from
  taking results for 15 minutes at a time. Their declared sizes count meanwhile, so
  they can also fill the quota of the project or the workspace and stop other uploads
  there. Only editors of that project can do it.
- On S3 the server needs its rights on `derived/*` too. The README lists them.
- A zip comes from a caller. Serve reads it with the code that reads uploads
  today, writes no file from it to a path that the zip chose, and extracts
  nothing.
- Known and accepted: an editor who means harm can publish restricted data, with
  or without this ADR. So can a program that puts data of one asset into a slot
  of another.

## Alternatives considered

- **Under `/files/{id}/`.** Rejected. A name could hide a file of the asset, and
  the address would exist on site hosts, where HTML is shown as a page.
- **Under `assets/{assetId}/`.** Rejected. A first upload may have any filename,
  and deleting its objects by prefix could take results of later versions along.
- **A new result replaces the old one.** Rejected. Two programs, or one late
  retry, would then overwrite each other without an error. Deleting first costs a
  gap in which the slot answers 404. A result that must not have a gap is an
  asset with versions.
- **Reserving a slot before the work starts.** Not needed yet. Two programs can do
  the same work twice, and nothing else goes wrong.
- **Extracting a folder.** Rejected. Reading in place needs no container and no
  second copy (ADR-018).
- **Presigned uploads for slots.** Later, when results are larger than 100 MB. They
  need a step that completes the upload, and the row of an attempt fits that.
- **Removing results only in the write that deletes the version.** Not enough. Assets
  and versions are deleted in several places, and an older release does not know the
  table. So there is a scheduled step as well.
- **Sources as a field on the version row.** Rejected. An older release would
  neither show the field nor keep it.

## Consequences

**Good**

- A viewer can find the 3D Tiles of an upload without knowing which tool made
  them.
- A retry is always safe, for filling and for deleting.
- Restricted sources give restricted results without anybody thinking of it.

**Bad**

- A result over 100 MB cannot go into a slot.
- Replacing a result has a gap, and a reader of a folder can see a mixture.
- A result can double the storage of an asset, and the project pays for it. After a
  crash, a broken upload counts for at least a day, and can fill a quota meanwhile.
- A public asset takes no new version made from a source that is not public. An
  editor has to restrict the asset, upload, and publish it again.
- After a source is withdrawn, Serve cannot list what was made from it.

## What has to be true before it is accepted

- Fill a slot with a zip, read `tileset.json` with `Range`, get 409 for other
  bytes, delete it, get 404, and storage is back where it was. The same on a
  first upload and on a second version.
- A restricted source gives a restricted result from the first moment, and a
  public asset refuses a version made from it.
- A test that fails without its guard, for each of these: two uploads at once; a
  version deleted while its upload stores a file, which leaves neither the file nor its
  size behind; a late retry of a delete; a crash before and
  after the save; a save that arrives after its answer was lost; a retry after a
  lost answer while storage is full; an asset and its project deleted before the
  cleanup, and a recount in between; version 0 taken back during an upload; two
  uploads that fit the quota only alone; access changed during an upload with
  `derivedFrom`; an upload with sources completed after the setting was turned off; the
  ID of a version or a result together with the ID of another asset.
