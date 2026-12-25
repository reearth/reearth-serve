# Request budgets

Counts what each type of request asks of the database, the object store and the key-value store, on both runtimes, and compares it with a fixed budget. It starts the runtime and everything it needs on your machine: a mock identity provider, and an S3 server or local D1, KV and R2. It needs no credentials and talks to no deployed environment.

## Check the counts

```bash
npm run typegen              # once, for the type check
npm run perf:budgets:check   # both runtimes, small fixtures, about 20 seconds
```

The check compares counts only. It never compares times, so a busy machine cannot fail it. It fails when:

- a request type goes over its budget and `KNOWN_OVER` in `budgets.ts` does not list it;
- a listed type changed, for better or worse. Update its line, or remove it when the type is within budget.

A budget in `budgets.ts` goes up only for a written reason, such as a security check or a guarantee that an ADR gives.

## Measure

```bash
npm run perf:budgets -- --runtime workers                       # large fixtures: 10,000 assets, 100,000 entries, 1 GiB
npm run perf:budgets -- --only "zip entry|file list"            # some cases
npm run perf:budgets -- --runtime node --timings 20 --memory    # processor time, time to first byte, memory
npm run perf:profile -- --runtime workers --only "GET asset"    # processor time by function
```

| Column | Meaning |
|---|---|
| `waits` | The longest chain of calls that each waited for the one before. On a deployment this decides the response time, because every link is a network round trip. |
| `db`, `trips` | Statements, and calls to the database. A batch is one call. |
| `store`, `kvR`, `kvW` | Operations on the object store, and reads and writes of the key-value store. |
| `rows` | Rows the database read. Only D1 reports them. |
| `held MiB`, `with garbage` | Memory after a collection, and the most seen before one. A sample cannot be taken while one function runs, so a low number is not proof of low use. |

Times come from one machine without a network. Compare two versions of the code only with runs that alternate between them, and report the spread.

`--timings` reports processor time on Node only. On the Workers runtime `perf:profile` measures it through the inspector.

## Add a request type

Add a case to `cases.ts`. `ask` or `prepare` returns the request, `status` and `check` prove that the work was done, and `cold` names what to empty before each run. Fixtures are in `world.ts`.
