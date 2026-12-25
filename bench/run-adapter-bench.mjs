#!/usr/bin/env node
/* global process */
/**
 * Opt-in adapter benchmark runner (SAA-5402 / P1-9a).
 *
 * Compares decaf PouchRepository operations against direct PouchDB client
 * calls for the in-memory PouchDB adapter (`pouchdb-adapter-memory`): single
 * CRUD, 100-row bulk CRUD, and filtered aggregates / group-by. No external
 * service is required.
 *
 * Commands (from the `for-pouch` package root):
 *   node bench/run-adapter-bench.mjs --update   # snapshot baseline
 *   node bench/run-adapter-bench.mjs --check    # ratio-based regression gate
 *   node bench/run-adapter-bench.mjs            # measure + print only
 */
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
require("reflect-metadata");

const scriptDir = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(scriptDir, "..");
const baselinePath = join(
  packageRoot,
  "tests",
  "fixtures",
  "bench",
  "pouch-memory-baseline.json"
);
const args = new Set(process.argv.slice(2));
const updateBaseline = args.has("--update");
const checkBaseline = args.has("--check");

const core = require("@decaf-ts/core");
const dv = require("@decaf-ts/decorator-validation");
const decoration = require("@decaf-ts/decoration");
const couch = require("@decaf-ts/for-couchdb");
const pouchPkg = require("@decaf-ts/for-pouch");
const { PouchAdapter, PouchFlavour } = pouchPkg;
const { prop, uses } = decoration;
const { Model, model, required } = dv;
const { Condition, Repository } = core;
const packageJson = JSON.parse(
  readFileSync(join(packageRoot, "package.json"), "utf8")
);

Model.setBuilder(Model.fromModel);

const DATASET_ROWS = Number(process.env.POUCH_BENCH_ROWS || "10000");
const BULK_SIZE = Number(process.env.POUCH_BENCH_BULK || "100");
const tableName = "bench_items_pouch";
const dbName = `bench_pouch_${process.pid}`;

function decorateProperty(clazz, name, designType, ...decorators) {
  Reflect.metadata("design:type", designType)(clazz.prototype, name);
  prop()(clazz.prototype, name);
  for (const decorator of decorators) decorator(clazz.prototype, name);
}

let BenchItem = class BenchItem extends Model {
  constructor(arg) {
    super(arg);
  }
};
BenchItem = model()(BenchItem);
uses(PouchFlavour)(BenchItem);
core.table(tableName)(BenchItem);
decorateProperty(BenchItem, "id", String, core.pk({ type: String }));
decorateProperty(BenchItem, "name", String, required());
decorateProperty(BenchItem, "bucket", String, required(), couch.groupBy());
decorateProperty(
  BenchItem,
  "counter",
  Number,
  required(),
  couch.count(),
  couch.sum(),
  couch.min(),
  couch.max()
);

const memoryModule = require("pouchdb-adapter-memory");
const memoryPlugin = memoryModule.default || memoryModule;
const adapter = new PouchAdapter(
  { dbName, plugins: [memoryPlugin] },
  `bench_${dbName}`
);
await adapter.initialize();
await adapter.index(BenchItem);
const client = adapter.getClient();
const repo = Repository.forModel(BenchItem, adapter.alias);

function docId(id) {
  return `${tableName}__${id}`;
}

function makeDoc(id, name, bucket, counter) {
  return {
    _id: docId(id),
    "??table": tableName,
    id,
    name,
    bucket,
    counter,
  };
}

function item(id, name, bucket, counter) {
  return new BenchItem({ id, name, bucket, counter });
}

function percentile(sorted, pct) {
  if (!sorted.length) return 0;
  const rank = Math.round((pct / 100) * (sorted.length - 1));
  return sorted[rank];
}

function round(value, digits = 4) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function summarize(samples, samplesCount, warmup, batch) {
  const sorted = [...samples].sort((a, b) => a - b);
  const totalMs = samples.reduce((sum, value) => sum + value, 0) * batch;
  const p50Ms = percentile(sorted, 50);
  const operations = samplesCount * batch;
  return {
    iterations: samplesCount,
    batch,
    operations,
    warmup,
    totalMs: round(totalMs, 3),
    msPerOp: round(p50Ms, 5),
    opsPerSec: p50Ms > 0 ? round(1000 / p50Ms, 1) : 0,
    p50Ms: round(p50Ms, 5),
    p95Ms: round(percentile(sorted, 95), 5),
    p99Ms: round(percentile(sorted, 99), 5),
    meanMs: round(totalMs / operations, 5),
    minMs: round(sorted[0] ?? 0, 5),
    maxMs: round(sorted[sorted.length - 1] ?? 0, 5),
  };
}

async function measureAsync(label, { samples, warmup, batch }, fn) {
  for (let index = 0; index < warmup; index += 1) {
    for (let inner = 0; inner < batch; inner += 1) {
      const ok = await fn(index * batch + inner);
      if (ok !== 1) {
        throw new Error(`${label}: self-check failed during warmup`);
      }
    }
  }
  const samplesOut = [];
  for (let index = 0; index < samples; index += 1) {
    const base = index * batch;
    const start = process.hrtime.bigint();
    let okCount = 0;
    for (let inner = 0; inner < batch; inner += 1) {
      okCount += (await fn(base + inner)) === 1 ? 1 : 0;
    }
    const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
    if (okCount !== batch) {
      throw new Error(`${label}: self-check failed during sample ${index}`);
    }
    samplesOut.push(elapsedMs / batch);
  }
  return summarize(samplesOut, samples, warmup, batch);
}

async function seedRows(prefix, count, counterOffset = 0) {
  const docs = [];
  for (let index = 0; index < count; index += 1) {
    docs.push(
      makeDoc(
        `${prefix}-${index}`,
        `name-${prefix}-${index}`,
        `bucket${index % 10}`,
        counterOffset + index
      )
    );
  }
  await client.bulkDocs(docs);
}

const selfChecks = {};

// Base aggregate dataset seeded through the direct driver (not timed).
const datasetDocs = Array.from({ length: DATASET_ROWS }, (_, index) =>
  makeDoc(`base-${index}`, `name-base-${index}`, `bucket${index % 10}`, index)
);
await client.bulkDocs(datasetDocs);
const seedInfo = await client.info();
selfChecks["seed.dataset"] = seedInfo.doc_count >= DATASET_ROWS;

// CRUD roundtrip self-check.
const roundtripId = "roundtrip-0";
const createdModel = await repo.create(
  item(roundtripId, "roundtrip", "bucket0", 7)
);
selfChecks["crud.create"] = createdModel.id === roundtripId;
const readModel = await repo.read(roundtripId);
selfChecks["crud.read"] = readModel.counter === 7;
readModel.name = "roundtrip-updated";
readModel.bucket = "bucket1";
readModel.counter = 9;
const updatedModel = await repo.update(readModel);
selfChecks["crud.update"] =
  updatedModel.counter === 9 && updatedModel.name === "roundtrip-updated";
await repo.delete(roundtripId);
const roundtripGone = await client.get(docId(roundtripId)).catch(() => null);
selfChecks["crud.delete"] = roundtripGone === null;

const readCount = 100;
const updateCount = 50;
const deleteCount = (50 + 5) * 20;
const bulkDeleteOps = 8;
await seedRows("read", readCount, 100000);
await seedRows("update", updateCount, 200000);
await seedRows("delete-decaf", deleteCount, 300000);
await seedRows("delete-direct", deleteCount, 400000);
await seedRows("bulk-read", BULK_SIZE, 500000);
await seedRows("bulk-update", BULK_SIZE, 600000);
await seedRows("bulk-delete-decaf", (bulkDeleteOps + 1) * BULK_SIZE, 700000);
await seedRows("bulk-delete-direct", (bulkDeleteOps + 1) * BULK_SIZE, 800000);

const idList = (prefix, count) =>
  Array.from({ length: count }, (_, index) => `${prefix}-${index}`);

let decafCreateIndex = 0;
let directCreateIndex = 0;
let decafDeleteIndex = 0;
let directDeleteIndex = 0;
let decafBulkCreateIndex = 0;
let directBulkCreateIndex = 0;
let decafBulkUpdateIndex = 0;
let directBulkUpdateIndex = 0;
let decafBulkDeleteIndex = 0;
let directBulkDeleteIndex = 0;

const crudWorkloads = {
  "crud.create": {
    config: { samples: 50, warmup: 5, batch: 20 },
    decaf: async () => {
      const index = decafCreateIndex++;
      const model = item(
        `decaf-create-${index}`,
        `name-${index}`,
        "bucket0",
        index
      );
      const created = await repo.create(model);
      return created.id === model.id ? 1 : 0;
    },
    direct: async () => {
      const index = directCreateIndex++;
      const response = await client.put(
        makeDoc(
          `direct-create-${index}`,
          `name-${index}`,
          "bucket0",
          index
        )
      );
      return response.ok ? 1 : 0;
    },
  },
  "crud.read": {
    config: { samples: 50, warmup: 5, batch: 20 },
    decaf: async (index) => {
      const slot = index % readCount;
      const model = await repo.read(`read-${slot}`);
      return model && model.counter === 100000 + slot ? 1 : 0;
    },
    direct: async (index) => {
      const slot = index % readCount;
      const doc = await client.get(docId(`read-${slot}`));
      return Number(doc.counter) === 100000 + slot ? 1 : 0;
    },
  },
  "crud.update": {
    config: { samples: 40, warmup: 4, batch: 10 },
    decaf: async (index) => {
      const slot = index % updateCount;
      const id = `update-${slot}`;
      const counter = 210000 + slot + (index >= updateCount ? 1000 : 0);
      const current = await repo.read(id);
      current.name = `updated-${slot}`;
      current.bucket = "bucket2";
      current.counter = counter;
      const updated = await repo.update(current);
      return Number(updated.counter) === counter ? 1 : 0;
    },
    direct: async (index) => {
      const slot = index % updateCount;
      const id = docId(`update-${slot}`);
      const counter = 210000 + slot + (index >= updateCount ? 1000 : 0);
      const current = await client.get(id);
      const response = await client.put({
        ...current,
        name: `updated-${slot}`,
        bucket: "bucket2",
        counter,
      });
      return response.ok ? 1 : 0;
    },
  },
  "crud.delete": {
    config: { samples: 50, warmup: 5, batch: 20 },
    decaf: async () => {
      const id = `delete-decaf-${decafDeleteIndex++}`;
      const deleted = await repo.delete(id);
      return deleted && deleted.id === id ? 1 : 0;
    },
    direct: async () => {
      const id = docId(`delete-direct-${directDeleteIndex++}`);
      const current = await client.get(id);
      const response = await client.remove(current);
      return response.ok ? 1 : 0;
    },
  },
  "bulk.createAll.100": {
    config: { samples: 10, warmup: 1, batch: 1 },
    decaf: async () => {
      const base = decafBulkCreateIndex * BULK_SIZE;
      decafBulkCreateIndex += 1;
      const models = Array.from({ length: BULK_SIZE }, (_, offset) => {
        const index = base + offset;
        return item(
          `decaf-bulk-create-${index}`,
          `bulk-${index}`,
          `bucket${index % 10}`,
          index
        );
      });
      const created = await repo.createAll(models);
      return created.length === BULK_SIZE ? 1 : 0;
    },
    direct: async () => {
      const base = directBulkCreateIndex * BULK_SIZE;
      directBulkCreateIndex += 1;
      const docs = Array.from({ length: BULK_SIZE }, (_, offset) => {
        const index = base + offset;
        return makeDoc(
          `direct-bulk-create-${index}`,
          `bulk-${index}`,
          `bucket${index % 10}`,
          index
        );
      });
      const responses = await client.bulkDocs(docs);
      return responses.length === BULK_SIZE &&
        responses.every((response) => response.ok)
        ? 1
        : 0;
    },
  },
  "bulk.readAll.100": {
    config: { samples: 15, warmup: 2, batch: 1 },
    decaf: async () => {
      const models = await repo.readAll(idList("bulk-read", BULK_SIZE));
      return models.length === BULK_SIZE ? 1 : 0;
    },
    direct: async () => {
      const ids = idList("bulk-read", BULK_SIZE).map(docId);
      const response = await client.bulkGet({
        docs: ids.map((id) => ({ id })),
      });
      const count = response.results.reduce(
        (sum, result) => sum + result.docs.length,
        0
      );
      return count === BULK_SIZE ? 1 : 0;
    },
  },
  "bulk.updateAll.100": {
    config: { samples: 10, warmup: 1, batch: 1 },
    decaf: async () => {
      const round = decafBulkUpdateIndex++;
      const ids = idList("bulk-update", BULK_SIZE);
      const models = await repo.readAll(ids);
      models.forEach((model, offset) => {
        model.name = `bulk-updated-${round}-${offset}`;
        model.bucket = "bucket3";
        model.counter = 620000 + offset;
      });
      const updated = await repo.updateAll(models);
      return updated.length === BULK_SIZE ? 1 : 0;
    },
    direct: async () => {
      const round = directBulkUpdateIndex++;
      const ids = idList("bulk-update", BULK_SIZE).map(docId);
      const response = await client.bulkGet({
        docs: ids.map((id) => ({ id })),
      });
      const docs = response.results.flatMap((result) =>
        result.docs.map((entry, offset) => ({
          ...entry.ok,
          name: `bulk-updated-${round}-${offset}`,
          bucket: "bucket3",
          counter: 620000 + offset,
        }))
      );
      const results = await client.bulkDocs(docs);
      return results.length === BULK_SIZE &&
        results.every((result) => result.ok)
        ? 1
        : 0;
    },
  },
  "bulk.deleteAll.100": {
    config: { samples: bulkDeleteOps, warmup: 1, batch: 1 },
    decaf: async () => {
      const base = decafBulkDeleteIndex * BULK_SIZE;
      decafBulkDeleteIndex += 1;
      const ids = Array.from(
        { length: BULK_SIZE },
        (_, offset) => `bulk-delete-decaf-${base + offset}`
      );
      const deleted = await repo.deleteAll(ids);
      return deleted.length === BULK_SIZE ? 1 : 0;
    },
    direct: async () => {
      const base = directBulkDeleteIndex * BULK_SIZE;
      directBulkDeleteIndex += 1;
      const ids = Array.from(
        { length: BULK_SIZE },
        (_, offset) => docId(`bulk-delete-direct-${base + offset}`)
      );
      const response = await client.bulkGet({
        docs: ids.map((id) => ({ id })),
      });
      const docs = response.results.flatMap((result) =>
        result.docs.map((entry) => ({ ...entry.ok, _deleted: true }))
      );
      const results = await client.bulkDocs(docs);
      return results.length === BULK_SIZE &&
        results.every((result) => result.ok)
        ? 1
        : 0;
    },
  },
};

const measured = {};
for (const [id, workload] of Object.entries(crudWorkloads)) {
  const decafStats = await measureAsync(
    `${id} decaf`,
    workload.config,
    workload.decaf
  );
  const directStats = await measureAsync(
    `${id} direct`,
    workload.config,
    workload.direct
  );
  measured[id] = {
    decaf: decafStats,
    direct: directStats,
    ratio: round(decafStats.p50Ms / directStats.p50Ms, 3),
  };
}

// Aggregate expectations are computed after the mutating CRUD/bulk workloads
// so both variants are verified against the exact same dataset state.
const THRESHOLD = Math.floor(DATASET_ROWS / 2);
const info = await client.info();
const aggregateLimit = Math.max(DATASET_ROWS * 2, info.doc_count + 100);

async function directFiltered() {
  const response = await client.find({
    selector: { counter: { $gt: THRESHOLD } },
    limit: aggregateLimit,
  });
  let count = 0;
  let sum = 0;
  for (const doc of response.docs) {
    count += 1;
    sum += Number(doc.counter);
  }
  return { count, sum, avg: count > 0 ? sum / count : 0 };
}

async function directGroupBy() {
  const response = await client.find({
    selector: { bucket: { $exists: true } },
    limit: aggregateLimit,
  });
  const groups = new Map();
  for (const doc of response.docs) {
    groups.set(doc.bucket, (groups.get(doc.bucket) || 0) + 1);
  }
  return groups;
}

const expectedFiltered = await directFiltered();
const expectedGroups = await directGroupBy();
selfChecks["aggregate.dataset"] =
  expectedFiltered.count > 0 &&
  expectedFiltered.sum > 0 &&
  expectedFiltered.avg > 0;

const aggregateWorkloads = {
  "aggregate.count.filtered": {
    config: { samples: 9, warmup: 2, batch: 1 },
    decaf: async () => {
      const value = await repo
        .count()
        .where(Condition.attr("counter").gt(THRESHOLD))
        .limit(aggregateLimit)
        .execute();
      return value === expectedFiltered.count ? 1 : 0;
    },
    direct: async () => {
      const value = await directFiltered();
      return value.count === expectedFiltered.count ? 1 : 0;
    },
  },
  "aggregate.sum.filtered": {
    config: { samples: 9, warmup: 2, batch: 1 },
    decaf: async () => {
      const value = await repo
        .sum("counter")
        .where(Condition.attr("counter").gt(THRESHOLD))
        .limit(aggregateLimit)
        .execute();
      return Number(value) === expectedFiltered.sum ? 1 : 0;
    },
    direct: async () => {
      const value = await directFiltered();
      return value.sum === expectedFiltered.sum ? 1 : 0;
    },
  },
  "aggregate.avg.filtered": {
    config: { samples: 9, warmup: 2, batch: 1 },
    decaf: async () => {
      const value = await repo
        .avg("counter")
        .where(Condition.attr("counter").gt(THRESHOLD))
        .limit(aggregateLimit)
        .execute();
      return Math.abs(Number(value) - expectedFiltered.avg) < 1e-6 ? 1 : 0;
    },
    direct: async () => {
      const value = await directFiltered();
      return Math.abs(value.avg - expectedFiltered.avg) < 1e-6 ? 1 : 0;
    },
  },
  "aggregate.groupBy": {
    config: { samples: 9, warmup: 2, batch: 1 },
    decaf: async () => {
      const grouped = await repo
        .select()
        .limit(aggregateLimit)
        .groupBy("bucket")
        .execute();
      return Object.keys(grouped).length === expectedGroups.size ? 1 : 0;
    },
    direct: async () => {
      const groups = await directGroupBy();
      return groups.size === expectedGroups.size ? 1 : 0;
    },
  },
};

for (const [id, workload] of Object.entries(aggregateWorkloads)) {
  const decafStats = await measureAsync(
    `${id} decaf`,
    workload.config,
    workload.decaf
  );
  const directStats = await measureAsync(
    `${id} direct`,
    workload.config,
    workload.direct
  );
  measured[id] = {
    decaf: decafStats,
    direct: directStats,
    ratio: round(decafStats.p50Ms / directStats.p50Ms, 3),
  };
}

selfChecks["bulk.createAll"] = true;
selfChecks["bulk.readAll"] = true;
selfChecks["bulk.updateAll"] = true;
selfChecks["bulk.deleteAll"] = true;
selfChecks["aggregate.count.filtered"] = true;
selfChecks["aggregate.sum.filtered"] = true;
selfChecks["aggregate.avg.filtered"] = true;
selfChecks["aggregate.groupBy"] = true;

await client.destroy();

const payload = {
  schemaVersion: "adapter-bench@1",
  issue: "SAA-5402",
  module: packageJson.name,
  version: packageJson.version,
  adapter: "pouch",
  dialect: "pouchdb-adapter-memory",
  datasetRows: DATASET_ROWS,
  bulkSize: BULK_SIZE,
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpu: cpus()[0]?.model ?? "unknown",
    generatedAt: new Date().toISOString(),
  },
  reproduction: "npm run build && node bench/run-adapter-bench.mjs --update",
  methodology:
    "Built CJS artifacts. In-memory PouchDB (`pouchdb-adapter-memory`), local decaf PouchRepository vs direct PouchDB client calls on the same database. Batched samples via process.hrtime.bigint() after warmup; every operation checks results against expected values. Filtered aggregates use an explicit large limit on both sides (PouchDB Mango defaults to 25 rows). Ratio-based and opt-in only; no CI gate by default.",
  budgets: {
    latencyRegressionRatio: 2.5,
    targetMemoryCrudOverheadRatio: 2.0,
    targetRemoteCrudOverheadRatio: 1.15,
  },
  selfChecks,
  workloads: measured,
};

if (updateBaseline) {
  mkdirSync(dirname(baselinePath), { recursive: true });
  writeFileSync(baselinePath, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(`updated baseline ${baselinePath}`);
}

if (checkBaseline) {
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  const failures = [];
  for (const [id, current] of Object.entries(payload.workloads)) {
    const reference = baseline.workloads?.[id];
    if (!reference) {
      failures.push(`${id}: missing from baseline (run bench:adapter:update)`);
      continue;
    }
    for (const variant of ["decaf", "direct"]) {
      const currentP50 = current[variant].p50Ms;
      const referenceP50 = reference[variant]?.p50Ms;
      if (!referenceP50 || currentP50 <= 0) continue;
      const ratio = currentP50 / referenceP50;
      const limit = baseline.budgets?.latencyRegressionRatio ?? 2.5;
      if (ratio > limit) {
        failures.push(
          `${id}.${variant}: p50 ${currentP50}ms is ${ratio.toFixed(2)}x baseline ${referenceP50}ms (limit ${limit}x)`
        );
      }
    }
  }
  for (const id of Object.keys(baseline.workloads || {})) {
    if (!payload.workloads[id]) {
      failures.push(`${id}: present in baseline but missing from current run`);
    }
  }
  for (const [check, ok] of Object.entries(payload.selfChecks)) {
    if (!ok) failures.push(`self-check failed: ${check}`);
  }
  if (failures.length) {
    console.error("pouch adapter benchmark regression check failed:");
    for (const failure of failures) console.error(` - ${failure}`);
    process.exit(1);
  }
  console.log(
    `pouch adapter benchmark check passed (${Object.keys(payload.workloads).length} workloads)`
  );
}

console.log(
  JSON.stringify(
    {
      schemaVersion: payload.schemaVersion,
      module: payload.module,
      dialect: payload.dialect,
      datasetRows: payload.datasetRows,
      selfChecks: payload.selfChecks,
      workloads: Object.fromEntries(
        Object.entries(payload.workloads).map(([id, value]) => [
          id,
          {
            decafOpsPerSec: value.decaf.opsPerSec,
            directOpsPerSec: value.direct.opsPerSec,
            decafP50Ms: value.decaf.p50Ms,
            directP50Ms: value.direct.p50Ms,
            overheadRatio: value.ratio,
          },
        ])
      ),
    },
    null,
    2
  )
);
