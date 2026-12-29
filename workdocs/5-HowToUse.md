# How to Use decaf-ts / for-pouch

This guide covers the public API of `@decaf-ts/for-pouch` with examples based on the repository tests.

## 1) Install and initialize a PouchAdapter

Use a remote CouchDB-compatible server or a local PouchDB database. Register only the PouchDB plugins you need (for example `pouchdb-adapter-http` for a remote server or `pouchdb-adapter-memory` for tests).

```ts
import { PouchAdapter, DefaultLocalStoragePath, VERSION } from "@decaf-ts/for-pouch";

// Remote CouchDB-compatible server
const remote = new PouchAdapter(
  {
    protocol: "http",
    host: "localhost:5984",
    couchUser: "admin",
    couchPassword: "secret",
    dbName: "my_database",
    plugins: [httpPlugin],
  },
  "remote-1"
);

// Local PouchDB database using a supplied plugin
const local = new PouchAdapter(
  {
    dbName: "local_db",
    storagePath: DefaultLocalStoragePath, // "local_dbs"
    plugins: [memoryPlugin],
  },
  "mem-local"
);

// Access the underlying client through the public getter
const client = remote.getClient();
console.log("for-pouch version:", VERSION);
```

`PouchConfig` also accepts `user`/`password` (deprecated aliases of `couchUser`/`couchPassword`) and optional `adminUser`/`adminPassword`; the admin credentials are used when creating indexes if provided.

## 2) Model definition with decorators

Import `uses` from `@decaf-ts/decoration`, core decorators from `@decaf-ts/core`, and validation decorators from `@decaf-ts/decorator-validation`. Models used by the Pouch adapter should carry `@uses("pouch")` (or a Pouch adapter alias).

```ts
import {
  BaseModel,
  OrderDirection,
  pk,
  index,
} from "@decaf-ts/core";
import {
  model,
  Model,
  ModelArg,
  required,
  minlength,
  min,
} from "@decaf-ts/decorator-validation";
import { uses } from "@decaf-ts/decoration";

@uses("pouch")
@model()
class User extends BaseModel {
  @pk({ type: "Number" })
  id!: number;

  @required()
  @min(18)
  @index([OrderDirection.DSC, OrderDirection.ASC])
  age!: number;

  @required()
  @minlength(5)
  name!: string;

  constructor(arg?: ModelArg<User>) {
    super(arg);
  }
}

Model.setBuilder(Model.fromModel);
```

## 3) Basic CRUD with Repository and PouchAdapter

After constructing the adapter, resolve the repository through `Repository.forModel` (or construct it explicitly).

```ts
import { Repository } from "@decaf-ts/core";
import { PouchAdapter, PouchRepository } from "@decaf-ts/for-pouch";

async function crudExample(adapter: PouchAdapter) {
  const repo = Repository.forModel(User) as PouchRepository<User>;
  // Equivalently: const repo = new PouchRepository(adapter, User);

  const created = await repo.create(
    new User({ name: "user_name_1", age: 20 })
  );
  const read = await repo.read(created.id);
  read.name = "new_name";
  const updated = await repo.update(read);
  const deleted = await repo.delete(created.id);

  return { created, read, updated, deleted };
}
```

The adapter and repository preserve revision metadata (`PersistenceKeys.METADATA`) on the returned model (and on the source model for create/update) so the next write uses the correct `_rev`.

## 4) Bulk operations

```ts
async function bulkExample(adapter: PouchAdapter) {
  const repo = new PouchRepository(adapter, User);

  const models = Array.from({ length: 5 }, (_, i) =>
    new User({ name: `user_${i + 1}`.padEnd(6, "_"), age: 18 + i })
  );
  const created = await repo.createAll(models);
  const many = await repo.readAll(created.map((u) => u.id));
  const updated = await repo.updateAll(
    many.map((u) => new User({ ...u, name: u.name + "_x" }))
  );
  const deleted = await repo.deleteAll(updated.map((u) => u.id));
  return { created, many, updated, deleted };
}
```

Bulk methods aggregate item-level errors; if any operation fails, an error mapped via `parseError` is thrown.

## 5) Querying with select(), where(), and orderBy()

```ts
import { Condition, OrderDirection } from "@decaf-ts/core";

async function queryExample(adapter: PouchAdapter) {
  const repo = new PouchRepository(adapter, User);

  await repo.createAll(
    [1, 2, 3, 4, 5].map((i) => new User({ name: `user_name_${i}`, age: 18 + (i % 3) }))
  );

  const all = await repo.select().execute();
  const projected = await repo.select(["age", "name"]).execute();

  const cond = Condition.attribute<User>("age").eq(20);
  const exactly20 = await repo.select().where(cond).execute();

  // Sorting requires indexes; initialize() creates generated indexes for flavour, alias, and repository-registered models
  await adapter.initialize();
  const sorted = await repo.select().orderBy(["age", OrderDirection.DSC]).execute();

  return { all, projected, exactly20, sorted };
}
```

## 6) Pagination

`paginate(...)` is asynchronous and returns a `Paginator` backed by the statement.

```ts
import { OrderDirection, Paginator } from "@decaf-ts/core";

async function paginationExample(adapter: PouchAdapter) {
  const repo = new PouchRepository(adapter, User);
  await adapter.initialize();

  const paginator: Paginator<User, any> = await repo
    .select()
    .orderBy(["id", OrderDirection.DSC])
    .paginate(10);

  const page1 = await paginator.page(1);
  const page2 = await paginator.next();
  return { page1, page2 };
}
```

## 7) Multiple databases via alias

```ts
import { Repository } from "@decaf-ts/core";
import { PouchAdapter } from "@decaf-ts/for-pouch";

async function multiDbExample(memoryPlugin: any) {
  const db1 = new PouchAdapter({ dbName: "db1", plugins: [memoryPlugin] }, "db1");
  const db2 = new PouchAdapter({ dbName: "db2", plugins: [memoryPlugin] }, "db2");

  // Model is decorated with @uses("pouch"); passing the alias selects the adapter
  const repo1 = Repository.forModel(User, "db1");
  const repo2 = Repository.forModel(User, "db2");

  const u1 = await repo1.create(new User({ name: "A_user", age: 21 }));
  const u2 = await repo2.create(new User({ name: "B_user", age: 22 }));

  return { again1: await repo1.read(u1.id), again2: await repo2.read(u2.id) };
}
```

## 8) Raw Mango queries with raw()

```ts
import { CouchDBKeys } from "@decaf-ts/for-couchdb";

async function rawExample(adapter: PouchAdapter) {
  const client = adapter.getClient();
  await client.put({ [CouchDBKeys.ID]: "r1", type: "row", x: 1 });
  await client.put({ [CouchDBKeys.ID]: "r2", type: "row", x: 2 });

  const docsOnly = await adapter.raw<any[]>({ selector: { type: { $eq: "row" } } }, true);
  const full = await adapter.raw<any>({ selector: { type: { $eq: "row" } } }, false);
  return { docsOnly, full };
}
```

## 9) Error handling with parseError

`parseError` is available on an adapter instance and as a public static method. `BaseError` lives in `@decaf-ts/db-decorators`.

```ts
import { BaseError } from "@decaf-ts/db-decorators";
import { PouchAdapter } from "@decaf-ts/for-pouch";

async function parseErrorExample(adapter: PouchAdapter) {
  try {
    await adapter.read(User, "no-such-id");
  } catch (e) {
    const parsed = PouchAdapter.parseError(e as Error);
    if (parsed instanceof BaseError) {
      console.warn("Handled decaf error:", parsed.message);
    } else {
      throw e;
    }
  }
}
```

## 10) createdBy/updatedBy handling via context UUID

Importing `@decaf-ts/for-pouch` runs `PouchAdapter.decoration()`, which registers the Pouch-flavour handler that copies `context.get("UUID")` into fields decorated with `createdBy`/`updatedBy`. The adapter derives `UUID` from `PouchConfig.user` (or a random UUID when none is configured). You can also call the exported handler directly.

```ts
import { createdBy, updatedBy } from "@decaf-ts/core";
import { BaseModel, pk } from "@decaf-ts/core";
import { model } from "@decaf-ts/decorator-validation";
import { Context } from "@decaf-ts/db-decorators";
import { createdByOnPouchCreateUpdate } from "@decaf-ts/for-pouch";

class AuditUser extends BaseModel {
  @pk({ type: "String", generated: false })
  id!: string;

  @createdBy()
  createdBy!: string;

  @updatedBy()
  updatedBy!: string;
}

class ExampleModel { createdBy?: string }

async function createdByExample() {
  const ctx = new Context<any>().accumulate({ UUID: "user-123" });
  const model = new ExampleModel();
  await createdByOnPouchCreateUpdate.call(
    {} as any,
    ctx as any,
    {} as any,
    "createdBy" as any,
    model as any
  );
  // model.createdBy === "user-123"
  return model;
}
```

## 11) Types and constants

```ts
import type { PouchConfig, PouchFlags, PouchRepository } from "@decaf-ts/for-pouch";
import { PouchFlavour, DefaultLocalStoragePath } from "@decaf-ts/for-pouch";

const flavour: string = PouchFlavour; // "pouch"
const defaultPath: string = DefaultLocalStoragePath; // "local_dbs"

const cfg: PouchConfig = {
  couchUser: "admin",
  couchPassword: "secret",
  host: "localhost:5984",
  protocol: "http",
  dbName: "sample",
  plugins: [],
};

const flags: PouchFlags = { UUID: "user-xyz" } as PouchFlags;
```

`PouchFlags` also mirrors the CouchDB aggregate fallback flags: `aggregateFallback` (`"paged"` by default, or `"error"` to throw `QueryError` before any manual aggregate scan), `aggregateMaxDocs` (default `50000`; `0`, negative, or `Infinity` disables the guard), and `aggregatePageSize` (default `1000`). Pouch inherits CouchDB view compilation and the bounded paginated Mango fallback through the shared `CouchDBStatement`; manual fallback scans page with `skip`/`limit`, ignore PouchDB's hardcoded `bookmark: "nil"` sentinel, and emit a deduplicated warning instead of silently downloading an unbounded result set. Pass them through `repo.override({ aggregateFallback: "error" })` or `adapter.Statement({ aggregateFallback: "error", aggregateMaxDocs: 10_000 })`.

## FAQ / Known Issues

- **Why do my models lose `_rev` after create?** `for-pouch` stores revision metadata as a non-enumerable property and copies it to the returned model (and source model for create/update). Read models through the repository to get metadata before updating.
- **Which credentials field should I use?** Prefer `couchUser`/`couchPassword`; `user`/`password` are deprecated aliases. `adminUser`/`adminPassword` are only used for index creation.
- **Is `createdBy`/`updatedBy` different from Nano?** Yes. Pouch reads `UUID` from context/config; Nano reads the `user` object from context and writes its `name`.
- **Do I need to call `adapter.initialize()`?** Only when you need generated indexes/views for sorting or aggregation; bulk CRUD works without it. Initialization indexes the union of models registered for the adapter's flavour, its alias, and repository-registered models; repositories register their model automatically through `registerModel()`. Existing indexes are skipped, HTTP 500 index creation is retried up to three times with jittered exponential backoff (capped at 2000ms) after cleaning the design document, and individual index/view failures are logged without aborting the pass.
- **Why is my query warning logged only once?** Server warnings from `raw()` are deduplicated per redacted query shape (redacted selector, sort, `use_index`, fields, limit, skip) and include a hint to declare a matching `@index` or set `use_index`. The selector is reduced by `redactSelectorShape` to type-tagged placeholders (`<string>`, `<number>`, …), so literal values are never written to logs. Dedup uses a bounded `BoundedWarningDedupSet` (`MAX_WARNING_DEDUP_KEYS = 1000`, oldest-key eviction), so the same shape logs again only after 1000 other distinct shapes evict it.
- **How does the index planner choose `use_index`?** The inherited CouchDB planner only attaches candidates CouchDB can legally use: every index field must be selector-constrained, fields before the first sort field must be strict equality (a direct value or `$eq`, not `$in`), sort fields must be contiguous in index order, and trailing fields must be constrained by equality, `$in`, or range operators; unusable candidates are skipped, so due-delivery `status $in` sorted by `nextAttemptAt` selects the `nextAttemptAt` self-index.
- **`PouchAdapter.parseError`** is public static and delegates internally; use it to normalize PouchDB errors.
- **Why does `(adapter as any).client` fail?** Use the public `adapter.getClient()` method instead.
- **Does `for-pouch` support transactions?** No native transaction support; transactions are coordinated by core's semaphore-style `ContextLock` only.

## Coding Principles

- group similar functionality in folders (analog to namespaces but without any namespace declaration)
- one class per file;
- one interface per file (unless interface is just used as a type);
- group types as other interfaces in a types.ts file per folder;
- group constants or enums in a constants.ts file per folder;
- group decorators in a decorators.ts file per folder;
- always import from the specific file, never from a folder or index file (exceptions for dependencies on other packages);
- prefer the usage of established design patters where applicable:
  - Singleton (can be an anti-pattern. use with care);
  - factory;
  - observer;
  - strategy;
  - builder;
  - etc;

## Release Documentation Hooks
Stay aligned with the automated release pipeline by reviewing [Release Notes](./workdocs/reports/RELEASE_NOTES.md) and [Dependencies](./workdocs/reports/DEPENDENCIES.md) after trying these recipes (updated on 2025-11-26).
