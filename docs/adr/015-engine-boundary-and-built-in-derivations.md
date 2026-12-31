# ADR-015: Serve as an Engine — the Built-in Derivation Set and the Application Boundary

- **Status:** Accepted (2026-12-27). Replaces ADR-006
- **Date:** 2026-09-15
- **Deciders:** @rot1024
- **Related:** ADR-005 (versioning), ADR-006 (derived assets and edges, replaced),
  ADR-007 (events, webhooks), ADR-009 (thumbnails), ADR-011 (transmux),
  ADR-012 (portability), ADR-013 (site hosting), ADR-014 (access control),
  ADR-016 (sign-in for programs), ADR-018 (reading archives in place)

## State of the code (2026-12-27)

| Part | State |
|---|---|
| Archive extraction and image thumbnails (§4) | Built. They came before this ADR and keep their own storage, addresses and rules |
| Events that tell an application about new work (ADR-007) | Built. An application gets them as webhooks, which an admin of the workspace sets up once the operator has turned webhooks on. The event log is for admins too |
| Sign-in for programs | ADR-016 decision 11. Off until `SERVICE_CLIENTS` is set. A program is a viewer or an editor, never an admin |
| Slots (§3) and `derivedFrom` (§3a) | Not built. A separate ADR sets their API and storage before any code. Both need version IDs for first uploads (ADR-005), which are off until `ORIGINAL_VERSIONS=on` |
| Header metadata and the other candidates (§4) | Not built and not planned. Each needs its own ADR |

**What accepting this ADR commits us to**

1. The admission rule (§2) decides which conversions Serve runs itself.
2. Serve records where a result came from. It never marks a result as out of
   date and never makes one again. A slot shares the fate of its version: it is
   deleted with it and has the access mode of its asset. An asset with
   `derivedFrom` is independent: a later change to a source does not touch it.
3. Slots and `derivedFrom` get their own ADR before any code.

**What Serve gives up with ADR-006**

| In ADR-006 | Now |
|---|---|
| Dependents become `dirty` when a source changes, or on request, and the request returns a list of them | The application gets a webhook and decides. If it misses one, nothing in Serve says that a result is out of date |
| Progress, errors and retry of a conversion, its job, and events about them | The application keeps them. Serve shows only results that are finished |
| One worker at a time | Not enforced. Two workers can do the same work, and the first result saved in a slot wins. Two results that are assets of their own both stay |
| Waiting until all sources are ready | The application waits |
| Listing what an asset depends on and what depends on it, through several levels | Serve shows the direct sources of a result. The application keeps the rest |
| Asset types (`derived`, `composite`), filtering by type, and a derived asset without content | None. A result exists once it is uploaded |
| Changing the parents of an asset, or following the latest version of one | The sources are versions, and are fixed when the result is written |
| The last good result stays while a new one is built | A new version starts without results and is live once it is uploaded, so the slot address by asset ID answers 404 until the slot is filled. To avoid that, somebody sets the active version **before** the upload, and activates the new version after its slots are filled. An event comes too late for the first step |
| Versions of a converted result | A slot has none. An application that needs them makes the result an asset of its own |
| Data of its own on each dependency | `userMeta` on the result |
| Assets that mirror an external source, with a lifetime and a license | Dropped until someone needs them. They then get their own ADR |

If two applications build the same graph, that is the sign to reconsider whether
Serve should own it.

## Context

Re:Earth Serve can be read two ways, and the codebase currently supports
both readings at once.

**Serve as an engine.** ROADMAP.md draws the line at "storage, versioning,
and delivery": Serve owns assets, versions, files and access; it does not
convert formats, render tiles or run GDAL. Everything that understands what
a file *means* lives in a separate system (reearth-untiled) that subscribes
to Serve's events and writes results back. In this reading Serve's contract
is thin — bytes in, bytes out, `Range` on every byte, an immutable version
behind every URL — and that thinness is the point: a new format needs no
change in Serve, and every existing reader (GDAL, QGIS, MapLibre, deck.gl,
CesiumJS) already knows how to consume what Serve stores.

**Serve as an application.** The earlier prototype
[reearth-serve-mvp](https://github.com/eukarya-inc/reearth-serve-mvp)
showed what a GIS-shaped product on the same foundation looks like: assets
know their format, publishing a PMTiles asset auto-creates an MVT tile
service and a TileJSON endpoint, bounds and CRS are read from file headers
at commit time and exposed as a STAC Item, and the asset detail page hands
the user copy-paste snippets for MapLibre, QGIS, `gdalinfo`, Potree and
rioxarray. Users liked that shape. It is also exactly the shape that, if it
were folded into the engine, would make every future format a change to
Serve.

Serve already transforms some uploads. Most images get up to four WebP
thumbnails (ADR-009). Archive extraction transmuxes deflate entries into gzip
objects (ADR-011). The CLI can gzip compressible files before upload. Each is a transformation, each was
justified on its own, and each is indispensable in practice: a hosting
service without thumbnails is not usable from an asset picker, and archive
delivery without `Range`-friendly storage is not usable from a viewer.

So the question is not "does Serve transform?" — it does, and must — but
**which transformations belong inside the engine, by what rule, so that the
set stays small and the line stays defensible** when the next request
arrives (and the next request will be "just render COG tiles" or "just
extract the text").

Two rules follow. The criterion: a derivation belongs in the
engine when **its output is determined by the input format alone and
involves no interpretation**. The shape: Serve is **an asset store, plus
one generation of derived slots per version, plus event notification**,
nothing more.

## Decision

### 1. Serve is the engine

Serve's contract with everything above it is three things:

1. **Bytes.** Serve stores what was uploaded, unchanged. The original is the
   source of truth and is never rewritten in place (ADR-005: versions are
   immutable). A file stored as gzip can be decoded on the way out.
2. **`Range`.** Originals, extracted files and slots are served with `Range`
   and an `ETag`. This is the property that lets
   cloud-optimized formats work without Serve understanding them. A file that is
   stored as gzip can answer with the whole file instead. Thumbnails
   are small and have an `ETag` only.
3. **Fixed content.** A version ID names one upload. ADR-005 (Version
   Resolution, and rule 11 of the original upload) lists the few cases where an
   address under it can still answer differently. What is derived from a version is not
   part of it: a slot can be filled later, and replaced.

To this the engine adds two mechanisms, and only two:

- **Derived slots**: named, one-generation artifacts that belong to a
  version, filled by an application that transformed the version (§3).
- **Events**: notification that a version was created, that a derived
  slot became ready, that an asset was deleted (ADR-007). The event for a
  slot, `asset.derivation.ready`, comes with slots.

Serve does not know what a file is *for*. It does not carry a `format`
field that changes routing, does not create per-format service endpoints,
does not have a publish/draft state separate from versions, and does not
search or catalogue. Those are application concerns (§5).

### 2. The built-in derivation set and its admission rule

Serve ships a **built-in set** of derivations. It queues them itself for each
upload that they fit. An uploader can opt out of archive extraction, not of
thumbnails. A derivation is admitted to the set only if it meets
all four of the following conditions.

| # | Condition | What it rules out |
|---|-----------|-------------------|
| 1 | **Format-determined.** Given the input bytes and the input format, there is one correct output. The user chooses nothing. | Anything with a model, a style, a colour map, a resampling choice the user would want to make, a language, a threshold. |
| 2 | **Deterministic and bounded.** Same input, same output; runtime is bounded by input size; the work cannot fail in a way that needs a human. | Best-effort ML, network-dependent enrichment, anything that retries forever. |
| 3 | **One generation.** The derivation reads one version, and its output belongs to that version. It never reads another derivation's output, and nothing derives from it. | Pipelines. Composites. Multi-source outputs. |
| 4 | **Structural, not interpretive.** The output is a re-encoding, re-ordering or indexing of what is already in the input, or an extraction of metadata the format declares. | OCR, transcription, embeddings, object detection, AI search, "what is in this photo". |

"No interpretation" is about the *user*, not about Serve. Serve makes fixed
implementation choices inside a derivation, such as the thumbnail sizes, WebP,
a resampling kernel or a COG block size, and those choices are legitimate. The
ADR of each derivation says what happens to old output when such a choice
changes. What is not legitimate is a choice that varies per asset or per
caller: the moment a derivation needs a parameter from the user, it is an
application.

Each derivation admitted to the set gets its own ADR (as ADR-009 did for
thumbnails) covering storage layout, sizes, runtime and delivery. This ADR
fixes the gate, not the contents.

### 3. Derived artifacts are slots, not assets

The lesson behind this section is Re:Earth CMS and PLATEAU CMS: when a
CityGML upload and the 3D Tiles that FME or Re:Earth Flow produced from it
are two unrelated rows in a flat list, nobody can later say which came
from which. Lineage must be recorded by the engine at the moment the
result is written back, or it is lost.

A **slot** is a named, one-generation artifact attached to one version of
one asset. It is the engine's record that "this is the same asset in
another form".

- **What it belongs to.** One version. The first upload of an asset can have
  slots once it has a version 0 (ADR-005). A slot is deleted with its
  version, always has the asset's access mode (ADR-014), counts toward the
  storage of the asset's project, and has no versions of its own. It is stored
  outside the files of the asset, so that no file name can collide with it.
- **What it holds.** One file, or one zip for a result with many files, such as
  a 3D Tiles tileset. Serve reads the files inside the zip in place (ADR-018)
  and does not extract it.
- **Who fills it.** An **application** that read the version and transformed it.
  It makes one upload: *asset X, version V, role R, here are the bytes*. It
  needs the same permission as for uploading a version to the asset, and signs
  in as ADR-016 decision 11 describes. There is no internal API and no shared
  secret for this. Thumbnails and extracted files are not slots.
- **Role names.** A role is a short lowercase identifier, the key a
  consumer looks a slot up by. A key in the `assets` map of a STAC Item has the
  same function. It is **not** a media type: 3D Tiles, FlatGeobuf
  and PMTiles have no registered one, and "what this is for" and "what
  bytes these are" are different questions. Each slot separately records
  which entry is primary and its media type (`tileset.json` →
  `application/json`), so that the address of a slot opens that entry as
  `/files/:id/` opens `index.html`. Names are
  reserved in three tiers, in a list in the engine. A new name needs no ADR:

  | Tier | Examples | Filled by | Why reserved |
  |------|----------|-----------|--------------|
  | Engine-owned | `thumbs`, `archive`, `meta` | nobody today | kept for the built-in set; applications may not write them |
  | Well-known formats | `3dtiles`, `pmtiles`, `mvt`, `cog`, `fgb`, `copc`, `terrain`, `parquet` | applications | the same key whichever tool produced it, so a consumer asks "is there a `3dtiles` slot?" and never "was this FME or Flow?" |
  | Application namespace | `untiled.importance`, `flow.<name>` | that application, by convention; Serve does not check it | anything else; the `<app>.` prefix keeps it from colliding |

  Names for the second tier follow GDAL driver short names and file
  extensions where those exist. A variant of a well-known format
  (`3dtiles.lod2`) is `role.variant` and a slot of its own. A consumer that asks
  for `3dtiles` does not get it. If Serve later makes one of the well-known
  formats itself, the ADR for that says what happens to the slots that
  applications filled.
- **What Serve knows about its origin.** The upload names the tool, its version
  and the SHA-256 of the bytes. Serve checks the SHA-256. It stores the name and
  version of the tool as a claim and does not verify them. It keeps no hash of the
  processor or its settings.
- **One result per role.** The first result that Serve has saved wins. The same
  bytes sent again get the same answer, so a retry is safe. Other bytes are
  refused with 409. To replace a result, an application deletes it first.
- **No reservation.** Serve does not know that somebody is working on a slot, so
  two applications can do the same work twice. A later ADR can add a claim that
  expires, when that really costs something.
- **The original is always servable.** A derivation never gates delivery
  of its source. A slot without a result answers 404, and requests for the
  original are unaffected. A built-in derivation that could make an upload
  unreadable does not meet condition 2.
- **A new version has empty slots.** When a version is created, no slot
  from the previous version carries over. An application learns of the new
  version from an event (§6) and decides for
  itself whether to run again; the absent slot *is* the signal. There is no
  `dirty` state and nothing propagates.

A slot is read at `/derived/:id/<role>/…`, where `:id` is an asset ID or a version
ID, as at `/files/`. The address is not immutable in either form, because a
result can be replaced.

### 3a. Loose lineage: `derivedFrom`

Not every result fits a slot. A tileset bundled from ten uploads has no
single parent version to belong to. A result an application wants to
own, with its own access mode, version history and lifetime, must be an asset.

For those, the engine offers one **official field** on an asset version:
`derivedFrom`, a list of `{ assetId, versionId }` pairs. It is a **loose link**:

- **Who may name a source.** The caller must be able to read each source, each
  version must belong to the asset it is named with, and all of them must be in
  the project of the result. A source that does not exist and one that the
  caller may not read are refused with the same answer. Serve checks this when
  the result is written, and never again.
- **Access of the result.** If any source is not public when the result is
  written, a new asset starts as `restricted`, in the same write. A new version
  is then accepted only on an asset that is `restricted`.
- **Publishing it later.** An editor can change the access of the result like
  that of any asset, and the change is an event. The rule above prevents
  mistakes, not intent: an editor of the project can also publish the restricted
  source itself.
- **Who sees the sources.** A caller sees a source only when the caller may read
  it, because the result can be public while a source is not.
- **Nothing propagates.** A later change to the access of a source does not
  touch the result. Deleting a source does not either. Serve keeps the link, but
  shows it like one that the caller may not read: it leaves the source out and
  says that sources are left out.
- **No traversal.** The engine never walks the links. There is no "list
  everything derived from X" query in the engine; an application that needs one
  keeps its own index.
- **What it is for.** People and the UI, as a "derived from" label, and auditors
  who need to reconstruct provenance.

The rule for choosing between the two: **use a slot when a result belongs to one
version. Make it an asset with `derivedFrom` when it has several sources, or
needs access, versions or a lifetime of its own.**

### 4. Initial contents of the set

| Derivation | Input | Output | Status |
|------------|-------|--------|--------|
| Archive extraction with transmux (ADR-001, ADR-011) | the archive formats of ADR-018 | individual objects, deflate→gzip | built |
| Image thumbnails (ADR-009) | JPEG / PNG / WebP / GIF | up to 4 WebP files of fixed sizes | built |
| Header metadata extraction | GeoTIFF / COG, PMTiles, GeoJSON, 3D Tiles `tileset.json`, EXIF | bounds, CRS, dimensions, zoom range — as system `meta`, exposable as a STAC Item | candidate — validated in reearth-serve-mvp |
| GeoTIFF → COG | GeoTIFF | COG (overviews, internal tiling) | candidate |
| GeoJSON → FlatGeobuf | GeoJSON | FGB with spatial index | candidate |
| MP4 faststart | MP4 | `moov`-first MP4 | candidate |
| WASM AOT | `.wasm` | `.cwasm` for the target runtime | candidate — depends on the WASM host, which is not designed here |

Candidates are listed to show the shape of the set, not to admit them. No work
on them is planned. Each enters through its own ADR against the four conditions. Some will
fail: GeoJSON → FGB is format-determined, but whether the output should
instead be GeoParquet for attribute queries is a *use* question, and a
derivation that depends on how the result is used belongs in an application.

Metadata extraction is the candidate that fits the rule best, for formats that
declare the metadata in a bounded header. GeoJSON has no fixed header, and
computing its bounds can mean reading the whole file. It is pure extraction (condition 4),
and the MVP demonstrated the user value of a STAC-shaped manifest per
asset. The MVP's `format` field, however, is *not* admitted: extraction
sniffs the format from the bytes and records what it found in `meta`;
nothing in routing or delivery branches on it.

### 5. What lives above the engine

The following are **applications** on Serve. They use the engine through
its public surface (§6) and own any asset they create. None of them is
governed by this ADR.

- **Tile services and rendering.** COG → `z/x/y` tiles (a resampling and
  colour choice), MVT extraction from PMTiles at request time, MapLibre
  style rendering, terrain composition. Request-time work is by definition
  not an upload-time derivation. This is reearth-untiled's domain (ROADMAP).
- **Spatial bundling and reverse indexes.** Combining many assets into one
  cloud-optimized file, and answering "which assets touch this tile".
  Multi-source (condition 3) and GIS-specific.
- **Interpretive derivations.** OCR, transcription, embeddings, detection,
  AI search. Condition 4.
- **Format-aware asset models and publish workflows.** The MVP's
  auto-created service endpoints, draft/published state, and per-format
  "How to Use" panels. Valuable product surface; belongs to whoever builds
  the product.
- **Catalogues and search.** STAC Collections and `/search`, static or
  served. Serve exposes one Item per asset (once extraction is admitted);
  an application combines Items.
- **Dependency graphs.** ADR-006's asset edges, dirty propagation and
  `dirty → pending → ready` state machine track relationships *between*
  assets and act on them. Under §1 and §3 the engine records lineage
  (slots, `derivedFrom`) but never acts on it: no propagation, no
  invalidation, no traversal. This ADR replaces ADR-006: its
  edge table, state machine and propagation are application scope unless
  re-admitted by a later ADR. Its internal write-back API (§9 there) is dropped.
  Results come in through the public API (§6).

An application may ship under the Re:Earth Serve name, as a bundled
product, or as a separate service; that is a product decision made against
business requirements and is outside this ADR. Whatever the packaging,
the engine's admission rule (§2) does not bend for it: a capability that
fails the four conditions is built as an application, however it is
branded.

### 6. The application interface

The surface an application builds on is the engine's public API, plus slots
and `derivedFrom`. The decision is that this list is *complete*: an application
that needs more asks for a change of Serve. §2 decides when that is a conversion,
and anything else needs its own ADR.

| Need | Surface |
|------|---------|
| Read source bytes | `/files/:id/…` with `Range` and `ETag`. A version ID selects that version, an asset ID the active or the latest one. ADR-013 A2 says how long each may be cached |
| Know when there is new work | `asset.created` and `asset.version.created`, sent as webhooks (ADR-007). They say that there is something to look at. The application then lists the versions of the asset and handles each version ID once. After missed webhooks it lists the assets of the project first. Both lists need a sign-in; a delivery token opens files only |
| Store a result of one version | **Fill a slot** of that version under a role name (§3); a result with many files is one zip |
| Store a result of several sources, or one it must own | Upload a **new asset** in the same project with `derivedFrom` (§3a) |
| Choose what is live, or remove a result | Set the active version (ADR-005); delete the slot |
| Know that a result is ready | `asset.derivation.ready`, for slots. It comes with them |
| Restrict who may read | Access modes and delivery tokens (ADR-014) |
| Sign in as a program | A client-credentials token of the OIDC provider (ADR-016 decision 11) |

Slots and `derivedFrom` need `ORIGINAL_VERSIONS=on` (ADR-005). Without it a first
upload has no version ID: it is not in the list of versions, cannot have a slot
and cannot be named as a source. A few old assets never get one. Turning the
setting on sends one `asset.version.created` for each asset of a project that
gets one, so an application must decide which of them to convert.

The slots of a version are listed in the API. An
application's independent output is an ordinary asset: it has versions,
access control, events and a `/files/` URL like anything else. Serve does
not distinguish "an asset untiled produced" from "an asset a user
uploaded" except through `derivedFrom`.

## Alternatives Considered

### Webhook-only: the engine derives nothing

Serve stores and notifies; every derivation, thumbnails included, is an
application listening to events. Cleanest boundary on paper. Rejected
because it breaks the one promise that makes the engine worth building on:
"anything put in Serve can be read with `Range`, in a form its readers
already understand." A zip is not that; a
20 MB JPEG is not that for an asset picker. Without a built-in set every
application must first re-implement the same structural work, and users
must run an application to get a usable file back.

### Format-aware engine: the MVP shape

Assets carry a `format`, publishing creates format-specific endpoints,
Serve serves tiles. This is what the prototype validated and what users
found delightful. Rejected as the *engine* because every new format is a
change to Serve, request-time work moves into the delivery path, and the
untiled boundary disappears. Adopted as the *reference shape for an
application* (§5).

### Every derived artifact is an independent asset

Thumbnails, COGs and 3D Tiles all become assets with a parent reference,
so that there is one kind of thing. Rejected. Four thumbnails per photo
means five assets per upload and a listing that needs a filter; access
mode must be kept in sync with the parent by rule; storage is
double-counted or special-cased; and the moment the parent gets a new
version the question "does the child get one too?" is dirty propagation
by another name: Serve would have to follow the changes of the parent. Above all it is the
CMS failure mode: the link from CityGML to its 3D Tiles is one more
field somebody has to fill in, instead of the place the result was
written. Kept only for what genuinely cannot hang from one version
(§3a).

### Slots without application registration

Only the engine fills slots; applications only ever
create assets. Cleaner in one way — the engine never stores bytes it did
not derive itself — and rejected for the same CMS reason: an application's
single-source result would land as a flat sibling of its source, and
lineage would once again be a convention rather than a record.

### Dependency DAG in the engine

Keep ADR-006's edges and dirty propagation in Serve so that applications
get invalidation for free. Rejected: cross-asset relationships
require the engine to understand which assets are related and why, which
is domain knowledge; a one-generation slot model needs no graph, no cycle
detection and no propagation. If two applications end up building the same
graph, that is the signal to reconsider it.

## Consequences

### Positive

- One rule decides every "can Serve also…" request. The set is enumerable
  and each entry has an ADR.
- The engine stays portable (ADR-012): every built-in derivation is a pure
  function of bytes, runnable on any runtime that can run the processor.
- Applications can read files with `Range` and thumbnails from the start,
  without becoming part of the engine.
- Lineage for the common case (one source, one tool, one result) is a
  by-product of writing the result back, not a field to maintain.

### Negative

- Two of the MVP's most visible features (auto tile services, publish
  workflow) are explicitly not coming to the engine. Anyone expecting the
  MVP's UX from Serve alone will need the application that provides it.
- The parts of ADR-006 that Serve gives up (see the table at the top) have no
  home until an application takes them. The first loss is automatic
  invalidation.
- A tool that changes its output has to replace its old results itself. Serve
  shows which tool version filled a slot, and nothing more.
- Replacing the result in a slot leaves a gap. Between the delete and the new
  upload the slot answers 404, and if the upload fails the old result is gone. A
  result that must be replaced without a gap belongs in an asset of its own.
- A public result with a source that is not public takes no new version. An
  editor has to set it to `restricted`, upload, and publish it again, and in
  between it is closed to the public. A new asset avoids that and has a new
  address.
- Deleting or restricting a source does not withdraw the assets made from it,
  and Serve cannot list them. An application whose data may have to be withdrawn
  keeps its own index of what it made from what.
- The admission rule is a judgment in edge cases (GeoJSON → FGB vs
  GeoParquet). The rule reduces the argument to one question — does the
  choice depend on use? — but does not remove it.
- A slot can double the storage of its asset (GeoTIFF plus COG, CityGML plus
  3D Tiles), and the project of the asset pays. A user who only wants the
  derived form uploads that form instead.
- The name of the tool is an unverified claim.
  The engine records provenance; it does not attest to it.
- An application that reads several assets can put their data into a slot of
  one of them, and Serve cannot see that. The result then has the access of that
  one asset. Results of several sources belong in an asset with `derivedFrom`.
- Role names are a small namespace shared by all applications on one
  Serve. Filling a role that already holds other bytes on that version is a
  409, not a merge; filling an engine-owned role is refused.

## Follow-ups

- ADR for slots and `derivedFrom`: the API, storage and clean-up, limits, role
  names, and how the API lists a version's slots and sources.
- ADR for header metadata extraction and the per-asset STAC Item, when somebody
  needs it.
- Whether GeoTIFF → COG enters the set or stays in untiled Phase 3, when
  somebody asks for it in Serve. That ADR must answer the "depends on use"
  question for block size and overview resampling.
