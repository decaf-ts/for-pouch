import { it } from "@decaf-ts/for-testing";
import { Model } from "@decaf-ts/decorator-validation";
import { ConflictError, NotFoundError } from "@decaf-ts/db-decorators";
import { Logging } from "@decaf-ts/logging";
import {
  Adapter,
  CONDITIONAL_UPDATE_GUARD,
  Context,
  Repo,
  type ConditionalUpdateGuard,
} from "@decaf-ts/core";
import {
  TaskBackoffModel,
  TaskContext,
  TaskEngine,
  TaskEngineConfig,
  TaskHandler,
  TaskHandlerRegistry,
  TaskModel,
  TaskStatus,
  task,
} from "@decaf-ts/core/tasks";
import { PouchAdapter } from "../../src";
import { getHttpPouch } from "../pouch";
import { NanoAdapter } from "@decaf-ts/for-nano";

jest.setTimeout(200000);

const adminUser = process.env.POUCH_ADMIN_USER || "couchdb.admin";
const adminPassword = process.env.POUCH_ADMIN_PASSWORD || "couchdb.admin";
const dbHost = process.env.POUCH_HOST || "localhost:10010";
const protocol = (process.env.POUCH_PROTOCOL as "http" | "https") || "http";
const cleanupDelayMs = Number(process.env.POUCH_CLEANUP_DELAY_MS || "250");

function randomSuffix() {
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function waitForCleanup(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function createPouchTestResources(prefix: string) {
  const suffix = randomSuffix();
  const dbName = `${prefix}_${suffix}`;
  const user = `${prefix}_user_${suffix}`;
  const password = `${user}_pw`;
  const connection = NanoAdapter.connect(
    adminUser,
    adminPassword,
    dbHost,
    protocol
  );
  try {
    await NanoAdapter.createDatabase(connection, dbName);
  } catch (e: any) {
    if (!(e instanceof ConflictError)) throw e;
  }
  try {
    await NanoAdapter.createUser(connection, dbName, user, password);
  } catch (e: any) {
    if (!(e instanceof ConflictError)) throw e;
  }
  return { connection, dbName, user, password };
}

async function cleanupPouchTestResources(
  resources: Awaited<ReturnType<typeof createPouchTestResources>>
) {
  const { connection, dbName, user } = resources;
  try {
    await NanoAdapter.deleteDatabase(connection, dbName);
  } catch (e: any) {
    if (!(e instanceof NotFoundError)) throw e;
  }
  await waitForCleanup(cleanupDelayMs);
  try {
    await NanoAdapter.deleteUser(connection, dbName, user);
  } catch (e: any) {
    if (!(e instanceof NotFoundError)) throw e;
  } finally {
    NanoAdapter.closeConnection(connection);
  }
  await waitForCleanup(cleanupDelayMs);
}

type PouchResources = Awaited<ReturnType<typeof createPouchTestResources>>;

class InspectableTaskEngine<
  A extends Adapter<any, any, any, any>,
> extends TaskEngine<A> {
  public claimBatchWith(ctx: Context<any>) {
    return this.claimBatch(ctx);
  }

  public guardFor(task: TaskModel) {
    return this.buildClaimGuard(task);
  }

  public taskRepo() {
    return this.tasks;
  }
}

const makeTask = (overrides: Partial<TaskModel> = {}) =>
  new TaskModel({
    classification:
      overrides.classification ??
      `pouch-claim-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    maxAttempts: overrides.maxAttempts ?? 1,
    backoff: overrides.backoff ?? new TaskBackoffModel(),
    ...overrides,
  });

const makeConfig = <A extends Adapter<any, any, any, any>>(
  adapter: A,
  overrides: Partial<TaskEngineConfig<A>> = {}
): TaskEngineConfig<A> =>
  ({
    adapter,
    workerId: "pouch-claim-worker",
    concurrency: 1,
    leaseMs: 10000,
    pollMsIdle: 25,
    pollMsBusy: 10,
    logTailMax: 50,
    streamBufferSize: 5,
    maxLoggingBuffer: 50,
    loggingBufferTruncation: 5,
    gracefulShutdownMsTimeout: 3000,
    ...overrides,
  }) as TaskEngineConfig<A>;

const makeEngine = <A extends Adapter<any, any, any, any>>(
  adapter: A,
  overrides: Partial<TaskEngineConfig<A>> = {},
  registry: TaskHandlerRegistry = new TaskHandlerRegistry()
) =>
  new InspectableTaskEngine<A>(
    makeConfig(adapter, { ...overrides, registry })
  );

const makeContext = () =>
  TaskEngine.createTaskContext().accumulate({
    logger: Logging.get(),
  }) as TaskContext;

const guardedContext = (guard: ConditionalUpdateGuard) =>
  new Context<any>().accumulate({
    logger: Logging.get(),
    [CONDITIONAL_UPDATE_GUARD]: guard,
  } as any);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const waitFor = async (
  predicate: () => Promise<boolean>,
  timeout = 45000,
  interval = 40
) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(interval);
  }
  throw new Error(`condition not met within ${timeout}ms`);
};

const waitForTaskVisible = async (
  resources: PouchResources,
  id: string,
  timeout = 30000
) => {
  const members = await fetch(`${protocol}://${dbHost}/_membership`, {
    headers: {
      Authorization: `Basic ${Buffer.from(`${adminUser}:${adminPassword}`).toString("base64")}`,
      Accept: "application/json",
    },
  }).then((r) => r.json());
  const n = Array.isArray(members?.cluster_nodes)
    ? members.cluster_nodes.length
    : 1;
  const docId = `${Model.tableName(TaskModel)}__${id}`;
  const url = `${protocol}://${dbHost}/${encodeURIComponent(resources.dbName)}/${encodeURIComponent(docId)}?r=${n}`;
  const auth = `Basic ${Buffer.from(`${adminUser}:${adminPassword}`).toString("base64")}`;
  await waitFor(async () => {
    const response = await fetch(url, {
      headers: { Authorization: auth, Accept: "application/json" },
    });
    return response.status === 200;
  }, timeout, 25);
};

const pouchFor = (resources: PouchResources, alias: string) =>
  getHttpPouch(
    resources.dbName,
    resources.user,
    resources.password,
    alias ? `${resources.dbName}-${alias}` : resources.dbName,
    adminUser,
    adminPassword
  );

const repoFor = (adapter: PouchAdapter) =>
  new (adapter.repository())(adapter, TaskModel, true) as Repo<TaskModel>;

const withTwoAdapters = async <T>(
  prefix: string,
  fn: (
    resources: PouchResources,
    adapterA: PouchAdapter,
    adapterB: PouchAdapter
  ) => Promise<T>
): Promise<T> => {
  const resources = await createPouchTestResources(prefix);
  const adapterA = await pouchFor(resources, "a");
  const adapterB = await pouchFor(resources, "b");
  try {
    await adapterA.initialize();
    await adapterB.initialize();
    return await fn(resources, adapterA, adapterB);
  } finally {
    await adapterB.shutdown().catch(() => undefined);
    await adapterA.shutdown().catch(() => undefined);
    await cleanupPouchTestResources(resources);
  }
};

const collectMango = (node: any, out?: {
  forbidden: string[];
  eq: Record<string, any>;
  lte: Record<string, any>;
}) => {
  const result = out ?? { forbidden: [], eq: {}, lte: {} };
  if (!node || typeof node !== "object") return result;
  if (Array.isArray(node)) {
    node.forEach((entry) => collectMango(entry, result));
    return result;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "$or" || key === "$nor") result.forbidden.push(key);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const keys = Object.keys(value as Record<string, any>);
      if (keys.includes("$eq")) result.eq[key] = (value as any).$eq;
      if (keys.includes("$lte")) result.lte[key] = (value as any).$lte;
      collectMango(value, result);
    } else if (Array.isArray(value)) {
      collectMango(value, result);
    }
  }
  return result;
};

const engineRuns: Record<string, number> = {};

@task("pouch-claim-once")
class PouchClaimOnce extends TaskHandler<any, string> {
  async run(_: any, ctx: TaskContext) {
    engineRuns[ctx.taskId] = (engineRuns[ctx.taskId] ?? 0) + 1;
    await sleep(50);
    return "done";
  }
}

expect([PouchClaimOnce]).toBeDefined();

describe("Pouch TaskEngine claim verification", () => {
  it("issues four per-branch indexed queries without OR/NOR or find warnings", async () => {
    await withTwoAdapters(
      "pouch_claim_query",
      async (_resources, adapter) => {
        // Repository.forModel / repoFor registers TaskModel after initialize;
        // the adapter queues index creation and raw() settles it before querying.
        const repo = repoFor(adapter);
        const engine = makeEngine(adapter, { concurrency: 4 });
        const now = Date.now();
        const past = new Date(now - 60000);
        const future = new Date(now + 60000);
        const tasks: Array<[string, Partial<TaskModel>]> = [
          ["pending", { status: TaskStatus.PENDING }],
          [
            "retry-due",
            { status: TaskStatus.WAITING_RETRY, nextRunAt: past },
          ],
          [
            "retry-future",
            { status: TaskStatus.WAITING_RETRY, nextRunAt: future },
          ],
          [
            "running-expired",
            {
              status: TaskStatus.RUNNING,
              leaseOwner: "dead",
              leaseExpiry: past,
            },
          ],
          [
            "running-active",
            {
              status: TaskStatus.RUNNING,
              leaseOwner: "live",
              leaseExpiry: future,
            },
          ],
          ["scheduled-due", { status: TaskStatus.SCHEDULED, scheduledTo: past }],
          [
            "scheduled-future",
            { status: TaskStatus.SCHEDULED, scheduledTo: future },
          ],
          ["succeeded", { status: TaskStatus.SUCCEEDED }],
        ];
        const created: TaskModel[] = [];
        for (const [name, overrides] of tasks) {
          created.push(
            await repo.create(
              makeTask({ classification: `pouch-branch-${name}`, ...overrides })
            )
          );
        }
        const byClass = (name: string) =>
          created.find((t) => t.classification === `pouch-branch-${name}`)!;
        const findClient = (adapter as any).client;
        const originalFind = findClient.find.bind(findClient);
        const findWarnings: string[] = [];
        const findSpy = jest
          .spyOn(findClient, "find")
          .mockImplementation(async (query: any) => {
            const response = await originalFind(query);
            if (response?.warning) findWarnings.push(String(response.warning));
            return response;
          });
        const originalRaw = adapter.raw.bind(adapter);
        const rawQueries: any[] = [];
        const rawSpy = jest
          .spyOn(adapter, "raw" as any)
          .mockImplementation(async (query: any, docsOnly = true, ...args: any[]) => {
            rawQueries.push(query);
            return (originalRaw as any)(query, docsOnly, ...args);
          });

        try {
          const claimed = await engine.claimBatchWith(makeContext());
          expect(claimed.map((t) => t.id)).toEqual([
            byClass("pending").id,
            byClass("retry-due").id,
            byClass("running-expired").id,
            byClass("scheduled-due").id,
          ]);

          expect(rawQueries).toHaveLength(4);
          for (const query of rawQueries) {
            const response: any = await (originalRaw as any)(
              query,
              false,
              makeContext()
            );
            expect(response?.warning).toBeUndefined();
          }

          const expected: Record<
            string,
            { range?: string; contains: string[] }
          > = {
            pending: { contains: [] },
            waiting_retry: { range: "nextRunAt", contains: ["nextRunAt"] },
            running: { range: "leaseExpiry", contains: ["leaseExpiry"] },
            scheduled: { range: "scheduledTo", contains: ["scheduledTo"] },
          };
          const seenStatuses: string[] = [];
          for (const query of rawQueries) {
            expect(query.limit).toBe(20);
            const collected = collectMango(query.selector);
            expect(collected.forbidden).toEqual([]);
            expect(collected.eq["??table"]).toBe("tasks");
            const status = collected.eq.status;
            expect(typeof status).toBe("string");
            seenStatuses.push(status);
            const spec = expected[status];
            expect(spec).toBeDefined();
            if (spec.range) {
              expect(collected.lte[spec.range]).toBeDefined();
              expect(Object.keys(collected.lte)).toEqual([spec.range]);
            } else {
              expect(collected.lte).toEqual({});
            }
            expect(query.use_index).toBeDefined();
            const hint = Array.isArray(query.use_index)
              ? query.use_index.join(" ")
              : String(query.use_index);
            expect(hint).toContain("tasks");
            expect(hint).toContain("status");
            for (const field of spec.contains) expect(hint).toContain(field);
          }
          expect(seenStatuses.sort()).toEqual(
            ["pending", "running", "scheduled", "waiting_retry"].sort()
          );
          expect(findWarnings).toEqual([]);
        } finally {
          findSpy.mockRestore();
          rawSpy.mockRestore();
        }
      }
    );
  });

  it("claims one task exactly once across two engines on separate Pouch adapters", async () => {
    await withTwoAdapters(
      "pouch_claim_race",
      async (_resources, adapterA, adapterB) => {
        const repoA = repoFor(adapterA);

        // Several races with fresh engines make an intermittent double-claim visible.
        for (let round = 0; round < 10; round += 1) {
          const engineA = makeEngine(adapterA, { workerId: "pouch-worker-a" });
          const engineB = makeEngine(adapterB, { workerId: "pouch-worker-b" });
          const created = await repoA.create(
            makeTask({ classification: `pouch-race-target-${round}` })
          );
          await waitForTaskVisible(_resources, created.id);
          const source = await repoA.read(created.id);

          const [claimedA, claimedB] = await Promise.all([
            engineA.claimBatchWith(makeContext()),
            engineB.claimBatchWith(makeContext()),
          ]);
          expect([...claimedA, ...claimedB]).toHaveLength(1);
          expect([claimedA.length, claimedB.length].sort()).toEqual([0, 1]);
          const winner = claimedA.length ? "pouch-worker-a" : "pouch-worker-b";
          const stored = await repoA.read(created.id);
          expect(stored.status).toBe(TaskStatus.RUNNING);
          expect(stored.leaseOwner).toBe(winner);
          expect(stored.attempt).toBe(source.attempt);
          expect(stored.leaseExpiry!.getTime()).toBeGreaterThan(Date.now());
        }
      }
    );
  });

  it("does not execute a raced task twice when two Pouch engines run", async () => {
    await withTwoAdapters(
      "pouch_claim_exec",
      async (_resources, adapterA, adapterB) => {
        const registry = new TaskHandlerRegistry();
        const engineA = makeEngine(
          adapterA,
          { workerId: "pouch-exec-a", concurrency: 2, pollMsIdle: 25 },
          registry
        );
        const engineB = makeEngine(
          adapterB,
          { workerId: "pouch-exec-b", concurrency: 2, pollMsIdle: 25 },
          registry
        );
        const repo = engineA.taskRepo();
        const created = await engineA.push(
          makeTask({ classification: "pouch-claim-once" })
        );
        engineRuns[created.id] = 0;
        try {
          await engineA.start();
          await engineB.start();
          await waitFor(async () => {
            const current = await repo.read(created.id);
            return [TaskStatus.SUCCEEDED, TaskStatus.FAILED].includes(
              current.status
            );
          });
          const stored = await repo.read(created.id);
          expect(stored.status).toBe(TaskStatus.SUCCEEDED);
          expect(engineRuns[created.id]).toBe(1);
        } finally {
          await engineA.stop();
          await engineB.stop();
        }
      }
    );
  });

  it("rejects a stale concurrent guarded update on Pouch", async () => {
    await withTwoAdapters(
      "pouch_claim_guard",
      async (_resources, adapterA, adapterB) => {
        const repoA = repoFor(adapterA);
        const repoB = repoFor(adapterB);
        const engine = makeEngine(adapterA);
        const original = await repoA.create(
          makeTask({ classification: "pouch-guard-target" })
        );
        await waitForTaskVisible(_resources, original.id);
        const source = await repoA.read(original.id);
        const guard = engine.guardFor(source);
        const candidateA = new TaskModel({
          ...source,
          status: TaskStatus.RUNNING,
          leaseOwner: "winner-a",
          leaseExpiry: new Date(Date.now() + 5000),
        });
        const candidateB = new TaskModel({
          ...source,
          status: TaskStatus.RUNNING,
          leaseOwner: "winner-b",
          leaseExpiry: new Date(Date.now() + 5000),
        });

        const settled = await Promise.allSettled([
          repoA.update(candidateA, guardedContext(guard) as any),
          repoB.update(candidateB, guardedContext(guard) as any),
        ]);
        const fulfilled = settled.filter((r) => r.status === "fulfilled");
        const rejected = settled.filter(
          (r): r is PromiseRejectedResult => r.status === "rejected"
        );
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect(rejected[0].reason).toBeInstanceOf(ConflictError);
        const stored = await repoA.read(original.id);
        const expectedOwner =
          fulfilled[0].status === "fulfilled"
            ? fulfilled[0].value.leaseOwner
            : null;
        expect(stored.status).toBe(TaskStatus.RUNNING);
        expect(stored.leaseOwner).toBe(expectedOwner);
      }
    );
  });
});
