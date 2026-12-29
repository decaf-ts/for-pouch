# decaf-ts / for-pouch — Detailed Description

This package integrates PouchDB with the decaf-ts data and decorator ecosystem. It provides:
- A concrete PouchAdapter that implements persistence against a PouchDB backend (local or remote CouchDB-compatible server).
- A typed PouchRepository class for convenience when working with decaf-ts Repository and Mango queries.
- Configuration and flag types tailored for PouchDB usage.
- A module entry that wires flavour-specific decorations for createdBy/updatedBy when the module is loaded.

Dependency note: the repository currently uses the PouchDB 9.x plugin line for core packages (`pouchdb-core`, `pouchdb-find`, adapters, mapreduce, replication). WebSQL is not a direct dependency of this package.

The intent of this library is to offer an ergonomic, type-safe repository pattern on top of PouchDB/CouchDB, including:
- CRUD operations (single and bulk) with proper error mapping.
- Query support via Mango queries, sorting with defined indexes, and pagination via core utilities.
- Support for multiple databases and aliases.
- Seamless model decoration with decaf-ts decorators, including created/updated metadata and relation handling.


API Inventory by File

1) src/constants.ts
- PouchFlavour: string = "pouch" — Flavour identifier used by the decorator system and Repository.forModel resolution.
- DefaultLocalStoragePath: string = "local_dbs" — Default path for local PouchDB storage when running without a remote host.

2) src/types.ts
- interface PouchFlags extends AdapterFlags
  - UUID: string — a per-operation/user identifier injected in Context and used by createdBy/updatedBy decoration.
  - forceNamedIndexes?: boolean — attach generated named CouchDB indexes to Mango queries (defaults to enabled).
  - aggregateFallback?: "paged" | "error" — fallback strategy for aggregates and `groupBy` queries that cannot be served by a view (default `"paged"`; `"error"` throws `QueryError` before any manual scan).
  - aggregateMaxDocs?: number — maximum documents/rows a manual aggregate scan or `reduce: false` view/`groupBy` fetch may read before failing with `QueryError` (default `50000`; `0`, negative, or `Infinity` disables the guard).
  - aggregatePageSize?: number — page size for `skip`/`limit` pagination in the manual fallback (default `1000`; PouchDB's hardcoded `bookmark: "nil"` is ignored).
- type PouchConfig
  - couchUser?: string / couchPassword?: string — current remote credentials.
  - user?: string / password?: string — deprecated aliases for couchUser/couchPassword.
  - adminUser?: string / adminPassword?: string — optional privileged credentials used for index creation.
  - host?: string — remote host (and optional port).
  - protocol?: "http" | "https" — remote protocol.
  - port?: number — remote port (optional if in host).
  - dbName: string — database name.
  - storagePath?: string — base path for local databases (defaults to DefaultLocalStoragePath).
  - plugins: any[] — list of PouchDB plugins to register before client creation.

3) src/PouchRepository.ts
- class PouchRepository<M extends Model> extends CouchDBRepository<M, PouchAdapter>
  - Repository implementation for Pouch-backed models; overrides flags and preserves CouchDB revision metadata through the parent CouchDBRepository.

4) src/adapter.ts
- function createdByOnPouchCreateUpdate<M, R, V>(this: R, context: Context<PouchFlags>, data: V, key: keyof M, model: M): Promise<void>
  - Decorator handler: copies context UUID into the model[key]. Throws UnsupportedError when unavailable.
- class PouchAdapter extends CouchDBAdapter<PouchConfig, PouchDB.Database, PouchFlags, Context<PouchFlags>>
  - constructor(config: PouchConfig, alias?: string)
    - Initializes the adapter with configuration and optional alias.
  - getClient(): PouchDB.Database
    - Lazy public client getter; registers provided plugins; creates local or remote client.
  - flags(operation, model, flags?): Context<PouchFlags>
    - Prepares operation context and attaches Pouch-specific flags when required.
  - index<M extends Model>(...models: Constructor<M>[]): Promise<void> (protected)
    - Generates indexes and views from `@index` and view metadata in the given models using the admin client. Existing indexes reported by `_index` or rejected with HTTP 409/conflict are skipped. HTTP 500 index creation is retried up to three attempts with design-document cleanup, bounded exponential backoff (`100 * 2^attempt`, capped at 2000ms) and jitter; each index and view is handled independently and failures are logged as diagnostics without aborting the pass. Duplicate generated fields throw `IndexError` from `generateIndexes`.
  - initialize(): Promise<void>
    - Inherited via CouchDBAdapter; indexes the union of models registered for the adapter's flavour, its alias, and models registered through `registerModel()`/`ensureIndexes()`, coalescing per-model work and logging failures without rejecting.
  - create<M extends Model>(clazz: Constructor<M>, id: Id, model: Record<string, any>, ...args): Promise<Record<string, any>>
  - createAll<M extends Model>(clazz: Constructor<M>, ids: Id[], models: Record<string, any>[], ...args): Promise<Record<string, any>[]>
  - read<M extends Model>(clazz: Constructor<M>, id: Id, ...args): Promise<Record<string, any>>
  - readAll<M extends Model>(clazz: Constructor<M>, ids: Id[], ...args): Promise<Record<string, any>[]>
  - update<M extends Model>(clazz: Constructor<M>, id: Id, model: Record<string, any>, ...args): Promise<Record<string, any>>
  - updateAll<M extends Model>(clazz: Constructor<M>, ids: Id[], models: Record<string, any>[], ...args): Promise<Record<string, any>[]>
  - delete<M extends Model>(clazz: Constructor<M>, id: Id, ...args): Promise<Record<string, any>>
  - deleteAll<M extends Model>(clazz: Constructor<M>, ids: Id[], ...args): Promise<Record<string, any>[]>
    - Bulk variants aggregate item-level errors and throw a mapped BaseError when any failures occur.
  - raw<T = any>(rawInput: any, process: boolean): Promise<T>
    - Executes a raw Mango find request. When process=true, returns docs array; otherwise returns full find response.
  - static parseError(err: Error | string, reason?: string): BaseError
    - Public static mapper for PouchDB/HTTP errors and messages into decaf-ts BaseError subtypes, including ConflictError/NotFoundError/ConnectionError.
    - The instance method parseError delegates to the static implementation.
  - static decoration(): void
    - Registers createdByOnPouchCreateUpdate for the pouch flavour so createdBy/updatedBy fields are managed automatically.

5) src/index.ts
- Side-effect call: PouchAdapter.decoration() — ensures flavour-specific decorator handler is registered upon import.
- Re-exports: constants, PouchRepository, types, adapter.
- VERSION: string — package version placeholder replaced at build time.


Behavioral Notes and Design Intent

- Multiple DB support: A PouchAdapter can be constructed with an alias; Repository.forModel(Model, alias) resolves the repository for that specific adapter/DB. This enables working with multiple databases concurrently.
- Decorator-driven modeling: Use @model, @pk, @index, @readonly, and other decaf-ts decorators to describe schemas and constraints. The adapter interprets indexes through @index and can generate them via initialize() or index().
- Querying: The core Repository composes Mango queries via select().where(Condition...).orderBy(...). PouchAdapter translates and executes these queries with PouchDB Find.
- Pagination: Use core Paginator returned by paginate(size) on a selection. Sorting requires proper indexes.
- Error translation: PouchAdapter.parseError normalizes errors from PouchDB/CouchDB and HTTP status codes into a stable error hierarchy for consistent handling.
- Raw access: raw() allows advanced Mango usage or debugging by running low-level queries and choosing between processed docs or the full response. It waits for pending index creation to settle before running `find()` and logs server warnings once per redacted query shape with an actionable `@index`/`use_index` hint. Dedup keys use redacted selector shapes (literal leaves replaced by type tags such as `<string>` and `<number>`, never the selector values) and are retained in a bounded `BoundedWarningDedupSet` (`MAX_WARNING_DEDUP_KEYS = 1000`, oldest-key eviction), so a shape can warn again once 1000 other distinct shapes evict it.
- Aggregation: Pouch inherits CouchDB aggregate view compilation and the bounded paginated Mango fallback through the shared `CouchDBStatement`. Filtered scalar, distinct, and `avg` aggregates compile to view reducers when possible; `groupBy` prefers eligible `@groupBy` views with `reduce: false` and otherwise uses the bounded fallback (its paged scans skip PouchDB's `"nil"` bookmark sentinel). Grouping returns prototype-safe own-property objects, so keys such as `__proto__`, `constructor`, `toString`, and `hasOwnProperty` are safe. Manual fallback emits a deduplicated warning and throws `QueryError` when `aggregateMaxDocs` is exceeded or `aggregateFallback: "error"` is set, preventing unbounded full downloads.
