# Adapter benchmarks (`for-pouch`)

Opt-in benchmark harness for the PouchDB adapter, SAA-5402 / plan P1-9a.
Compares decaf `PouchRepository` operations against direct PouchDB client
calls on the same in-memory database (`pouchdb-adapter-memory`). Scripts,
fixtures, and documentation only — no runtime or default test-run changes.

## Commands

Run from this package root after building (`npm run build`):

```sh
npm run bench:adapter          # measure, self-check and print (no writes)
npm run bench:adapter:check    # ratio-based regression check against the fixture
npm run bench:adapter:update   # overwrite tests/fixtures/bench/pouch-memory-baseline.json
```

No CouchDB service is needed: the runner registers the `pouchdb-adapter-memory`
plugin and creates a uniquely named in-memory database (`bench_pouch_<pid>`),
which is destroyed at exit. Optional tuning: `POUCH_BENCH_ROWS` (default 10000)
and `POUCH_BENCH_BULK` (default 100). The benchmark is never part of `test`,
`test:all`, or CI.

## Files

- `bench/run-adapter-bench.mjs` — benchmark harness (model with
  `@groupBy()/@count()/@sum()` metadata, decaf vs direct PouchDB workloads,
  self-checks, snapshot/check logic).
- `tests/fixtures/bench/pouch-memory-baseline.json` — committed baseline
  snapshot (`adapter-bench@1`, issue SAA-5402).

## What is measured

Each workload reports `decaf` and `direct` statistics plus the `ratio`
(decaf p50 / direct p50):

| Workload | decaf | direct PouchDB client |
| --- | --- | --- |
| `crud.create` / `crud.read` | `Repository.create` / `read` | `put` / `get` |
| `crud.update` / `crud.delete` | `read` + `update`, `delete` | `get` + `put`, `get` + `remove` |
| `bulk.createAll.100` | `Repository.createAll` | `bulkDocs` |
| `bulk.readAll.100` | `Repository.readAll` | `bulkGet` |
| `bulk.updateAll.100` | `readAll` + `updateAll` | `bulkGet` + `bulkDocs` |
| `bulk.deleteAll.100` | `Repository.deleteAll` | `bulkGet` + `bulkDocs({_deleted})` |
| `aggregate.count/sum/avg.filtered` | `repo.count()/sum()/avg()` with `Condition.gt` on the 10k-row dataset | Mango `find` + in-process reduce (mirrors the CouchDB manual-aggregation path) |
| `aggregate.groupBy` | `repo.select().groupBy("bucket")` | Mango `find` + in-process group |

Both sides pass an explicit large `limit` on filtered aggregates because
PouchDB Mango defaults to 25 rows per query (without it the decaf count was
silently capped at 25 on a 10k dataset). Every timed operation checks its
result against expected values; a mismatch aborts the run, and `selfChecks`
records the outcome in the snapshot.

## Thresholds and budgets

- `latencyRegressionRatio: 2.5` — each variant's p50 may not exceed 2.5x its
  snapshot baseline in `--check` mode.
- `targetMemoryCrudOverheadRatio: 2.0` and
  `targetRemoteCrudOverheadRatio: 1.15` — recorded plan targets; current
  `ratio` values are captured as evidence, and `--check` gates regressions.
- Baselines are machine-dependent: `--check` is intended for the same
  machine/runner as the snapshot and is opt-in (never a default CI gate).

## Plan P1-6 / P2-9 consumption

P1-6 (`SAA-5412`, CouchDB server-side aggregation) and P2-9 index-lifecycle
work consume the aggregate workloads; the CouchDB/Nano variants run through
`for-nano` and `for-couchdb` benchmarks. Refresh the snapshot through the
normal commit gate after each change.
