# Request budgets

Counts what each type of request asks of the database, the object store and the key-value store, on both runtimes, and compares it with a fixed budget. It starts the runtime and everything it needs on your machine: a mock identity provider, and an S3 server or local D1, KV and R2. It needs no credentials and talks to no deployed environment.

## Check the counts

```bash
npm run typegen              # once, for the type check
npm run perf:budgets:check   # both runtimes, and Workers with an external directory; about 30 seconds
npm run perf:budgets:update  # records the counts
```

The check compares counts and never times. Only a machine that stalls for seconds can fail it, through the limits on one request. `counts/` holds the recorded counts of every request, and the check fails on any difference from them, for better or worse. Record a change that you mean, so that it shows in the diff of your pull request. A line with `OVER` is over its budget. `perf:budgets:update` refuses to add one or to make one worse. When a written reason allows it, run `perf:budgets` with `--update --accept-over`.

A request that writes has a budget for calls to the database, because one batch is one wait however many rows it touches. Two rules keep that honest. The recorded counts also hold the statements. And a case that names a `small` one must not ask for more statements than that one, so the statements do not grow with files, versions or the length of a list.

A budget in `budgets.ts` goes up only for a written reason, such as a security check or a guarantee that an ADR gives.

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
| `rows` | Rows the database read. Only D1 reports them. |
| `held MiB`, `with garbage` | Memory after a collection, and the most seen before one. A sample cannot be taken while one function runs, so a low number is not proof of low use. |

Times come from one machine without a network. Compare two versions of the code only with runs that alternate between them, and report the spread.

`--timings` reports processor time on Node only. On the Workers runtime `perf:profile` measures it through the inspector.

## Add a request type

Add a case to `cases.ts`. `ask` or `prepare` returns the request, `status`, `check` and `after` prove that the work was done, and `cold` names what to empty before each run. Fixtures are in `world.ts`.
