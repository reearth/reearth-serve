# Self-hosting Serve

Serve runs without Cloudflare on one machine with Docker, on AWS, or on Google
Cloud. This guide covers all three. [ADR-012](./adr/012-multi-cloud-portability.md)
explains the design.

> **Preview.** Do not keep your only copy of a file here yet. An upload can still
> go wrong when the connection to a database server breaks at the wrong moment.
> The AWS and Google Cloud modules pass offline checks, but have not run against a
> real account. Apply them to a test account first.

You get the API (`/api/*`), file delivery (`/files/*`), hosted sites, archive
extraction, thumbnails and the CLI. You do not get the web UI, and Serve does not
obtain TLS certificates for custom domains: your proxy or load balancer has to.
Traffic out of AWS and Google Cloud costs money, unlike on Cloudflare.

## What runs

| Part | Docker | AWS | Google Cloud |
|---|---|---|---|
| Server | container | ECS on Fargate, behind a load balancer | Cloud Run service |
| Database | sqld container | sqld on EC2 with an encrypted disk | sqld on Compute Engine |
| Files | versitygw container | S3 | Cloud Storage |
| Cron, every minute | container | small ECS service | Cloud Scheduler and a Cloud Run job |
| Extraction, large thumbnails (optional) | a container per job | a Fargate task per job | a Cloud Run execution per job |

You can use an existing libSQL database or S3-compatible store instead.

Serve never answers without an identity provider unless you allow anonymous
upload. Set `OIDC_ISSUER_URL` and `OIDC_AUDIENCE`, or nobody can sign in. To let
programs sign in too, add `SERVICE_CLIENTS` (see
[Programs](../README.md#programs)). With Terraform it goes into `settings`, as
`jsonencode({...})`.

With `EXTERNAL_DIRECTORY_URL`, set [`ADMITTED_WORKSPACES`](./external-directory/README.md#limiting-serve-to-named-workspaces) to a comma-separated list of workspace ids to limit Serve to those workspaces.

## One machine with Docker

You need Docker with Compose, Node.js 22 or later, and a reverse proxy with TLS.

1. Create the secrets. Keep a copy of the file, because the stored data cannot be
   used without it.

   ```bash
   node deploy/docker/new-settings.mjs https://files.example.com
   ```

2. Add `OIDC_ISSUER_URL` and `OIDC_AUDIENCE` to `deploy/docker/.env`.
3. Start it.

   ```bash
   docker compose -f deploy/docker/compose.yaml up --build --detach
   ```

4. Point your proxy at `127.0.0.1:8788`. It must append the client's address to
   `X-Forwarded-For` and pass the `Host` header on. Never publish port 8789, which
   is for the cron and for containers.
5. Check it.

   ```bash
   curl https://files.example.com/api/v1/health
   ```

### Archive extraction

```bash
docker build -t serve-extractor container/archive-extractor
echo "DOCKER_GROUP=$(stat -c %g /var/run/docker.sock)" >> deploy/docker/.env
docker compose -f deploy/docker/compose.yaml -f deploy/docker/compose.containers.yaml up --detach
```

This gives the server the Docker socket. Whoever controls the server then
controls the machine, so use a machine that does nothing else. The containers
that read the archives do not get the socket. They need Docker 28 or later.

For thumbnails of images that the server does not take itself, build
`container/thumbnail` as well and add its name to `.env`, such as
`CONTAINER_THUMBNAIL_IMAGE=serve-thumbnail`. One such image can take 4 GiB of
memory, so the machine needs about 8 GiB. On a smaller one, lower
`CONTAINER_THUMBNAIL_MEMORY_MB`.

### Uploads straight to the store

By default the store is not reachable from outside, and clients send files
through Serve. For presigned uploads, publish the store behind your proxy under a
name of its own and set `OBJECT_STORE_PUBLIC_ENDPOINT` to that URL.

## AWS

The module is `deploy/terraform/aws`. It creates a network, a private bucket, the
database machine, image repositories, places for secrets, and the services. You
need a certificate in ACM and a state backend of your own.

```hcl
provider "aws" {
  region = "eu-west-1"
}

module "serve" {
  source          = "./deploy/terraform/aws"
  zones           = ["eu-west-1a", "eu-west-1b"]
  bucket_name     = "example-serve-files"
  domain_name     = "files.example.com"
  certificate_arn = "arn:aws:acm:eu-west-1:123456789012:certificate/..."
  database        = { public_key = "..." } # DATABASE_AUTH_JWT_KEY of step 1

  settings = {
    OIDC_ISSUER_URL = "https://issuer.example.com"
    OIDC_AUDIENCE   = "serve"
  }
}

output "serve" {
  value = module.serve
}
```

`settings` can be read in Terraform's state, so the module refuses secrets there.
Name a further secret, such as `DELIVERY_TOKEN_KEYS`, in `optional_secrets`, and
store its value like the others. This holds for Google Cloud as well.

1. Run `new-settings.mjs` as above to generate the secrets. Copy the value of
   `DATABASE_AUTH_JWT_KEY` into `public_key`. It is a public key.
2. Apply. Without `server_digest`, this starts the database and no server.
3. Store the secrets. This way they appear neither in Terraform's state nor in
   your shell's history.

   ```bash
   for name in INTERNAL_API_SECRET SIGNING_SECRET DATABASE_AUTH_TOKEN; do
     sed -n "s/^$name=//p" deploy/docker/.env | tr -d '\n' |
       aws secretsmanager put-secret-value --secret-id "serve/$name" --secret-string file:///dev/stdin
   done
   ```

4. Push the images to the repositories named in the output, built for
   `linux/amd64`:

   | Image | Build |
   |---|---|
   | `server` | `docker build --platform linux/amd64 -f deploy/docker/Dockerfile .` |
   | `extractor` | `docker build --platform linux/amd64 container/archive-extractor` |
   | `thumbnail` | `docker build --platform linux/amd64 container/thumbnail` |

5. Set `server_digest`, and `job_digests = { extractor = "sha256:...", thumbnail = "sha256:..." }`.
   Apply again.
6. Point `domain_name` at the load balancer.

By default the load balancer is internal and lets nobody in. Set `allowed_cidrs`
for clients in your network. For the internet, set `public = true` as well, and
consider AWS WAF. Hosts that `domain_name` and `other_hosts` do not name get a 404.

## Google Cloud

The module is `deploy/terraform/gcp`. Enable these APIs first: Cloud Run, Compute
Engine, Cloud DNS, Cloud Scheduler, Secret Manager, Artifact Registry, Cloud
Resource Manager and IAM.

```hcl
provider "google" {
  project = "example"
  region  = "europe-west1"
}

module "serve" {
  source      = "./deploy/terraform/gcp"
  region      = "europe-west1"
  bucket_name = "example-serve-files"
  database    = { public_key = "..." } # DATABASE_AUTH_JWT_KEY

  settings = {
    OIDC_ISSUER_URL = "https://issuer.example.com"
    OIDC_AUDIENCE   = "serve"
  }
}

output "serve" {
  value = module.serve
}
```

1. Generate the secrets and apply, as on AWS. Nothing starts yet.
2. Store `INTERNAL_API_SECRET`, `SIGNING_SECRET` and `DATABASE_AUTH_TOKEN`:

   ```bash
   sed -n "s/^SIGNING_SECRET=//p" deploy/docker/.env | tr -d '\n' |
     gcloud secrets versions add serve-SIGNING_SECRET --data-file=-
   ```

3. Create an HMAC key for the account in the output `files_account`, with
   `gcloud storage hmac create`. Store its two halves in
   `serve-OBJECT_STORE_ACCESS_KEY_ID` and `serve-OBJECT_STORE_SECRET_ACCESS_KEY`.
4. Push the images `server`, `extractor` and `thumbnail`, built as on AWS, and
   `sqld`, a copy of the database image named in `deploy/docker/compose.yaml`.
   The database machine has no way to the internet, so it cannot fetch it. All
   four have to be built for `linux/amd64`: pull `sqld` with `--platform linux/amd64`.
5. Set `database.digest` and apply. Then set `server_digest` and `job_digests`, and
   apply again. A new server waits about three minutes for its database.

By default only your network reaches the service. For clients elsewhere, put an
application load balancer in front and set `ingress = "load-balancer"` and
`base_url`. That balancer adds entries of its own to `X-Forwarded-For`, so set
`trusted_proxy_hops` to match. If it is too low, all clients share one limit for
wrong passwords. If it is too high, a client can forge its address and avoid the
limit. For that reason the module refuses more than one proxy with
`ingress = "all"`, where clients on the internet can connect past the balancer.
Clients inside your network always can, and with more than one proxy they can then forge their address.

Cloud Run ends a request after an hour. An extraction that reads one archive for
longer starts again from the last point it saved. For a very large `tar.gz` that is
the beginning, so it may never finish.

The cron runs every minute, and Cloud Run bills each run as a full minute. Change
`cron_schedule` to run it less often. Extraction and thumbnails then start later.

## Settings

Serve checks its settings when it starts and reports every mistake at once, by
name and without the value. To check them without starting:

```bash
docker compose -f deploy/docker/compose.yaml run --rm serve node bin/check.mjs
```

In a cloud, use `bin/aws-check.mjs` or `bin/gcp-check.mjs`. The README lists the
settings that every Node server has. These matter when you host Serve yourself:

| Setting | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | unset | Origin of a libSQL server. Excludes `SQLITE_PATH` |
| `DATABASE_AUTH_TOKEN` | unset | Its token. Required unless the server is on loopback |
| `DATABASE_ALLOW_HTTP` | `false` | `true` allows `http://` to another machine. Use it only inside a private network |
| `CONTAINER_LAUNCHER` | `none` | `docker`, or `ecs` and `cloud-run` in those clouds. With `none`, archives are not extracted |
| `INTERNAL_PORT` | unset | A second port that answers only the cron and containers. The public port then refuses their paths. Required by `docker` and `ecs` |
| `SERVE_SIDE` | unset | `public` or `internal`: what a server with one port answers. Required by `cloud-run`, where the module starts one service for each |
| `CONTAINER_CALLBACK_URL` | `BASE_URL` | Where jobs and the cron reach that port. With `SITE_HOST_SUFFIX`, another host than that of `BASE_URL` needs `INTERNAL_PORT` or `SERVE_SIDE` |
| `CONTAINER_MAX_RUNNING` | `4` | Extractions at once, and as many jobs for thumbnails. Run one Serve server per Docker host because two servers can both take the last free slot. |
| `CONTAINER_THUMBNAIL_TIMEOUT_SECONDS` | `300` | When a thumbnail job is stopped |
| `CONTAINER_EXTRACTOR_MEMORY_MB` | `1024` with Docker | Memory of an extraction. The cloud modules set it |
| `CONTAINER_THUMBNAIL_MEMORY_MB` | `4096` with Docker | Most memory of a thumbnail job, half of it for pixels in `/tmp`. With less, the largest images get no thumbnails |
| `THUMBNAIL_MAX_MEGAPIXELS` | `16` | Images up to this size get thumbnails inside the server, 24 at most. Larger ones, GIFs and WebP other than plain lossy go to a job, or get none without a launcher. `0` sends all of them |
| `EXTRACTION_STUCK_THRESHOLD_SECONDS` | `1800` with a launcher | How long a job may be silent before it starts again |
| `CLEANUP_SCHEDULED` | unset | `true` when something calls the cron regularly. Without it, `willRetry` is `false` for every failed job. The Compose file and the cloud modules set it |
| `TRUSTED_PROXY_HOPS` | `0` | How many proxies append to `X-Forwarded-For`. Serve counts from the end, so a client cannot forge its address. Behind Cloudflare use `1`, plus one for each further proxy that appends |
| `TRUST_PROXY` | `false` | `true` only when the proxy replaces `X-Forwarded-For`, which Cloudflare does not. Not together with `TRUSTED_PROXY_HOPS`. `CF-Connecting-IP` is always ignored |
| `STOP_TIMEOUT_SECONDS` | `9` | How long requests may go on after SIGTERM. Keep it below what the platform waits. The AWS module sets 55 |
| `HTTP2` | `false` | `true` speaks only HTTP/2 without TLS, for Cloud Run |

Making thumbnails of one image can take the server to about 1 GB of memory at 16
megapixels, and to 1.2 GB at 24. It makes one at a time. An image that takes longer than two minutes twice gets none.

Apart from files, Serve reads at most 2 MiB of a request, and it has to arrive within
30 seconds.

### The libSQL server

Under many parallel writes, a libSQL server can stop taking writes
([libsql#2286](https://github.com/tursodatabase/libsql/issues/2286)). Writes then
hang, while reads and its health path still answer. A restart ends it. The Compose
file and the cloud modules set `SQLD_CHECKPOINT_INTERVAL_S=10`. The server then
writes its log back into the database file every 10 seconds instead of after
commits, which takes away the known trigger. The log then holds everything that was
written since the last run, so its size has no fixed limit. It reached about 110 MiB
under many small writes and 712 MiB while we loaded 703 MiB of data. Leave free disk
for the most that you write in 10 seconds, also when you import a database.

With the timer, the server also rebuilds its database file after a large delete,
once the file has at least 256 MiB and more than half of it is free. The file then
shrinks to the data that is left. Writes wait until the rebuild ends: 2 to 3 seconds
in our tests with 270 MiB left, and longer with more data or a slower disk. Serve
gives up on a write after 15 seconds. A database that is already in this state is
rebuilt soon after its first start with the timer.

The rebuild needs free disk for about three times the data that is left. Part of
that is a temporary copy. `SQLITE_TMPDIR=/var/lib/sqld` puts it, and SQLite's other
temporary files, on the data disk because `/tmp` is in memory. If the copy does not
fit, the file keeps its size, and the server logs `vacuum failed` and tries again
every 10 seconds. Each try can fill the disk and make writes wait, so add disk when
you see that message.

On a libSQL server that you run yourself, set the same timer, and set
`SQLITE_TMPDIR` to a folder on its data disk.

## Move from Cloudflare

Do this before the first start of the new server, because its database has to be
empty.

1. Stop writes to the old instance.
2. Export the database: `wrangler d1 export <name> --remote --output export.sql`.
   The file holds everything Serve knows, so keep it private.
3. Load the file. This also records which migrations it has, and Serve refuses to
   start without that. With Docker, after `new-settings.mjs`:

   ```bash
   docker compose -f deploy/docker/compose.yaml build serve
   docker compose -f deploy/docker/compose.yaml run --rm --user "$(id -u)" \
     --volume "$PWD/export.sql:/export.sql:ro" serve node bin/adopt.mjs /export.sql
   ```

   From a checkout, `npm run db:adopt -- export.sql` does the same for the
   database in `SQLITE_PATH` or `DATABASE_URL`. On AWS and Google Cloud, the
   database answers only inside the module's network. Run the command on a machine
   there, before you set `server_digest`. The modules do not make such a machine.
   An export of more than about 500 MB is too large for this command.
4. Copy all objects of the bucket with the same keys.
5. Set `SIGNING_SECRET` to the old value, so that password cookies and signed links
   stay valid. Then start Serve.

## Free a released site name

This command supports a Node SQLite file or D1. It cannot connect to a
running sqld server.

A released subdomain stays with its project indefinitely, even if the project
is deleted. Leave it alone if the same project will use it again.

**Freeing removes only the reservation.** The current site suffix, naming
rules and project limits still apply. No project can reclaim a label longer
than 50 characters, a label made up of 16 or more hexadecimal digits, or
a reserved name. There is no undo command. The project event log does
not record this operation.

1. Inspect the full lowercase host, including the port for a local site.
   The command shows the project ID, the project name or `deleted`, and the
   release time. It changes nothing.

   ```sh
   npm run site-names:free -- --sqlite serve.sqlite --name map.sites.example.net
   ```

2. Check that the project can give up the address. To free it, repeat the
   command with `--free` and the exact project ID shown in step 1.

   ```sh
   npm run site-names:free -- --sqlite serve.sqlite --name map.sites.example.net --free --project p1
   ```

For D1, replace `--sqlite serve.sqlite` with `--d1 <database> --local` or
`--d1 <database> --remote`. Use `--config <file>` to select the configuration.
Local D1 also accepts `--persist-to <directory>`.

The command refuses active hosts, custom domains, missing names and mismatched
projects. It checks the claim and release times again when it deletes the row.
If the name changed during the command, inspect it again. The host can still answer
`410` for up to a minute. A new claim clears the cached answer.

## Backups and updates

- The database and the bucket belong together. Restore the database first. Files
  that it does not name are only wasted space.
- The AWS and Google Cloud modules take a snapshot of the database's disk every
  6 hours and keep a week of them. They keep deleted files for 30 days. With
  Docker, back up both volumes yourself. Stop the database before you copy its
  volume, because a copy made while it writes can lack data.
- On AWS and Google Cloud, a new database image, a new `public_key` or a module
  update that changes the machine's start-up text replaces the database's machine.
  Its data is on another disk and stays. Serve cannot answer for a minute or two, and
  while the old machine stops. Apply such a change at a quiet time.
- To update, build the new images, those of the jobs included, and start the server. The server applies new migrations
  when it starts. It stops cleanly on SIGTERM.
- When `DATABASE_AUTH_TOKEN` expires or changes, store the new one and restart.
  The tokens that `new-settings.mjs` makes do not expire.

## Security

- A job gets access to the files of its own run and to nothing else, for as long
  as that run may take. It holds no key of the store or the database.
- Jobs run without root and without privileges or host mounts, and cannot reach
  the internet. They reach only Serve's internal port, and on AWS also the AWS
  services that start them. Docker cannot limit ports, so there Serve refuses
  connections from the jobs' network on its public port.
- A report about a job is checked, and the end that a run reports is final for that
  run. What all runs of a job may store is limited. A container that stays after its job ended is stopped by the cron.
- DNS lookups from jobs are not filtered on AWS and Google Cloud.
- Serve does not encrypt traffic between the server, the database and the jobs, on
  Docker, AWS or Google Cloud. It stays in a private network. Use `database_url` with an
  `https://` database if you need more.
- Presigned URLs on AWS stop working when the server's temporary keys end, which
  can be a few hours, even if they were made for longer.
- The bucket must stay private. Its keys are made of the same parts as public URLs.
