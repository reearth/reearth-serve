# Request budgets

Counts what each type of request asks of the database, the object store and the key-value store, on both runtimes, and compares it with a fixed budget. It also limits the rows the database reads, the processor time of two requests and the size of the Worker. It starts the runtime and everything it needs on your machine: a mock identity provider, and an S3 server or local D1, KV and R2. It needs no credentials and talks to no deployed environment.

## Check the counts

```bash
npm run typegen              # once, for the type check
npm run perf:budgets:check   # the counts of both runtimes, and of Workers with an external directory, then the limits below; under a minute
npm run perf:budgets:update  # records the counts
```

A machine that stalls for seconds can fail the counts too, through the limits on one request. `counts/` holds the recorded counts of every request, and the check fails on any difference from them, for better or worse. Record a change that you mean, so that it shows in the diff of your pull request. A line with `OVER` is over its budget. `perf:budgets:update` refuses to add one or to make one worse. When a written reason allows it, run `perf:budgets` with `--update --accept-over`.

A request that writes has a budget for calls to the database, because one batch is one wait however many rows it touches. Two rules keep that honest. The recorded counts also hold the statements. And a case that names a `small` one must not ask for more statements than that one, so the statements do not grow with files, versions or the length of a list.

A budget in `budgets.ts` goes up only for a written reason, such as a security check or a guarantee that an ADR gives.

## The other limits

`perf:budgets:check` also compares three figures with `limits.ts`. They are not recorded in `counts/`, and `perf:budgets:update` does not change them. A failure prints `OVER BUDGET` with the request, the figure, its limit and what to do. A limit goes up only for a written reason. When a change makes a figure clearly smaller, lower its limit.

- **Rows read**, for every request on Workers. A missing index shows here and not in the number of calls. The figure is the same with 1,000 and with 10,000 assets, except where the limit has a comment, so the small fixtures of the check are enough. Tables with few rows in the fixtures, such as webhooks and site hosts, can be scanned without going over.
- **Processor time**, for the file list of a zip of 20,000 entries and for an upload of 8 MiB, on Workers. Milliseconds differ between machines, so the limit is a multiple of a fixed piece of work (`work.ts`) that runs just before each measurement. It is the processor time of the whole local runtime, with its database and store. A ratio over its limit is measured again, up to three times in all, and the check fails only when the smallest is over: a busy machine raises one ratio now and then, a slower request raises each. The limits are about 1.4 times the usual ratio, so a request that takes twice as long fails, and one that grows by less than about 40 percent passes. Building the list of the zip twice fails. Hashing the upload twice passes, because it adds only 5 percent.
- **Size of the Worker**, from `npm run build`: the server code, the server part of the web UI, and the WebAssembly modules, without compression. This is the "Total Upload" of `wrangler deploy`. Source maps and the files for the browser are not in it. [Cloudflare allows 64 MiB](https://developers.cloudflare.com/workers/platform/limits/#worker-size) and has no limit on the compressed size. The budget is far below that, because a larger Worker starts more slowly.

To see how far the processor time spreads on a machine, run:

```bash
npm run perf:cpu -- --runs 20
```

This measures each request 20 times, whether or not a ratio is over its limit. The last lines give the median and the range of each request. The limit is safe when the largest ratio stays below it. It is useful when the smallest ratio of a version with the fault you want to catch is above it. On the machines of CI, 20 runs gave 1.92 to 2.09 for the file list and 5.63 to 6.74 for the upload.

### Processor time that is not checked

In 40 runs on a busy machine with 12 cores, the ratio of these two requests ranged too far to leave a good margin between noise and twice the work:

| Request | Smallest and largest ratio |
|---|---|
| File list of an extracted archive | 1.66 to 3.91 |
| List of 100 assets | 0.21 to 0.36 |

Measure them by hand, in the version before the change and in the version after it, in turn, at least five times each:

```bash
npm run perf:profile -- --runtime workers --brief --requests 20 --only "file list, extracted many"
npm run perf:profile -- --runtime workers --brief --requests 100 --only "list assets, project of many"
```

The goals in milliseconds are the `cpuMs` of `budgets.ts`, for requests of ordinary size. For a file list of 100,000 entries the goal is 350 ms when extracted and 200 ms in a zip, and for an upload 14 ms for each further MiB.

## Measure

```bash
npm run perf:budgets -- --runtime workers                       # large fixtures: 10,000 assets, 100,000 entries, 1 GiB
npm run perf:budgets -- --only "zip entry|file list"            # some cases
npm run perf:budgets -- --runtime workers --directory           # members and decisions from an external directory
npm run perf:budgets -- --runtime node --timings 20 --memory    # processor time, time to first byte, memory
npm run perf:profile -- --runtime workers --only "GET asset"    # processor time by function
```

| Column | Meaning |
|---|---|
| `waits` | The longest chain of calls that each began after the one before had ended, work after the response included. Not checked, because the order of calls that run together can differ. On a deployment this decides the response time, because every link is a network round trip. |
| `db`, `trips` | Statements, and calls to the database. A batch is one call. |
| `store`, `kvR`, `kvW` | Operations on the object store, and reads and writes of the key-value store. |
| `dir`, `fetch` | Calls to the external directory (with `--directory`), and other outbound requests. |
| `rows` | Rows the database read. Only D1 reports them. Checked against `limits.ts`. |
| `held MiB`, `with garbage` | Memory after a collection, and the most seen before one. A sample cannot be taken while one function runs, so a low number is not proof of low use. |

Times come from one machine without a network. Compare two versions of the code only with runs that alternate between them, and report the spread.

`--timings` reports processor time on Node only. On the Workers runtime `perf:profile` measures it through the inspector.

## Add a request type

Add a case to `cases.ts`. `ask` or `prepare` returns the request, `status`, `check` and `after` prove that the work was done, and `cold` names what to empty before each run. Fixtures are in `world.ts`. A new type also needs a limit for its rows in `limits.ts`.
