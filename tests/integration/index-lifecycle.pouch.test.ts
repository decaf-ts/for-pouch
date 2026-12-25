import { it } from "@decaf-ts/for-testing";
import {
  BaseModel,
  Condition,
  createdAt,
  index,
  OrderDirection,
  pk,
  Repository,
  table,
  updatedAt,
  uuid,
} from "@decaf-ts/core";
import {
  TaskBackoffModel,
  TaskEventModel,
  TaskModel,
  TaskStatus,
} from "@decaf-ts/core/tasks";
import {
  date,
  model,
  Model,
  ModelArg,
  required,
} from "@decaf-ts/decorator-validation";
import { ConflictError, NotFoundError } from "@decaf-ts/db-decorators";
import { NanoAdapter } from "@decaf-ts/for-nano";
import { PouchAdapter, PouchRepository } from "../../src";
import { getHttpPouch } from "../pouch";

jest.setTimeout(240000);

Model.setBuilder(Model.fromModel);

const adminUser = process.env.POUCH_ADMIN_USER || "couchdb.admin";
const adminPassword = process.env.POUCH_ADMIN_PASSWORD || "couchdb.admin";
const dbHost = process.env.POUCH_HOST || "localhost:10010";
const protocol = (process.env.POUCH_PROTOCOL as "http" | "https") || "http";
const cleanupDelayMs = Number(process.env.POUCH_CLEANUP_DELAY_MS || "250");

const unique = (prefix: string) =>
  `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

const waitForCleanup = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

async function createPouchResources(prefix: string) {
  const suffix = unique(prefix);
  const dbName = suffix;
  const user = `${suffix}_user`;
  const password = `${user}_pw`;
  const connection = NanoAdapter.connect(
    adminUser,
    adminPassword,
    dbHost,
    protocol
  );
  await NanoAdapter.createDatabase(connection, dbName).catch((e: any) => {
    if (!(e instanceof ConflictError)) throw e;
  });
  await NanoAdapter.createUser(connection, dbName, user, password).catch(
    (e: any) => {
      if (!(e instanceof ConflictError)) throw e;
    }
  );
  return { connection, dbName, user, password };
}

async function cleanupPouchResources(
  resources: Awaited<ReturnType<typeof createPouchResources>>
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

function spyOnFind(adapter: PouchAdapter, onFind?: () => void) {
  const client: any = adapter.client;
  const originalFind = client.find.bind(client);
  const warnings: string[] = [];
  const spy = jest.spyOn(client, "find").mockImplementation(async (query: any) => {
    onFind?.();
    const response = await originalFind(query);
    if (response?.warning) warnings.push(String(response.warning));
    return response;
  });
  return { warnings, restore: () => spy.mockRestore() };
}

@table("pouch_warning_matrix_model")
@model()
class PouchWarningMatrixModel extends BaseModel {
  @pk()
  @uuid()
  id!: string;

  @required()
  @index([OrderDirection.ASC, OrderDirection.DSC])
  name!: string;

  @date()
  @index([OrderDirection.ASC, OrderDirection.DSC])
  ts!: Date;

  @createdAt()
  @index([OrderDirection.ASC, OrderDirection.DSC])
  createdAt!: Date;

  @updatedAt()
  @index([OrderDirection.ASC, OrderDirection.DSC])
  updatedAt!: Date;

  constructor(arg?: ModelArg<PouchWarningMatrixModel>) {
    super(arg);
  }
}

@table("pouch_webhook_deliveries")
@model()
class PouchWebhookDelivery extends Model {
  @pk()
  @uuid()
  @index()
  id!: string;

  @required()
  @index([OrderDirection.ASC, OrderDirection.DSC])
  @index([OrderDirection.ASC, OrderDirection.DSC], ["createdAt", "id"])
  eventId!: string;

  @required()
  @index([OrderDirection.ASC, OrderDirection.DSC])
  @index([OrderDirection.ASC, OrderDirection.DSC], ["createdAt", "id"])
  topic!: string;

  @required()
  @index([OrderDirection.ASC, OrderDirection.DSC], ["nextAttemptAt"])
  status!: string;

  @date()
  @index([OrderDirection.ASC, OrderDirection.DSC])
  nextAttemptAt!: Date;

  @createdAt()
  @index([OrderDirection.ASC, OrderDirection.DSC])
  createdAt!: Date;

  @updatedAt()
  @index([OrderDirection.ASC, OrderDirection.DSC])
  updatedAt!: Date;

  constructor(arg?: ModelArg<PouchWebhookDelivery>) {
    super(arg);
  }
}

@table("pouch_webhook_events")
@model()
class PouchWebhookEvent extends Model {
  @pk()
  @uuid()
  @index()
  id!: string;

  @required()
  @index([OrderDirection.ASC, OrderDirection.DSC])
  @index([OrderDirection.ASC, OrderDirection.DSC], ["createdAt", "id"])
  topic!: string;

  @createdAt()
  @index([OrderDirection.ASC, OrderDirection.DSC])
  createdAt!: Date;

  constructor(arg?: ModelArg<PouchWebhookEvent>) {
    super(arg);
  }
}

@table("pouch_webhook_subscriptions")
@model()
class PouchWebhookSubscription extends Model {
  @pk()
  @uuid()
  @index()
  id!: string;

  @required()
  @index([OrderDirection.ASC, OrderDirection.DSC], ["createdAt", "id"])
  active!: boolean;

  @createdAt()
  @index([OrderDirection.ASC, OrderDirection.DSC])
  createdAt!: Date;

  constructor(arg?: ModelArg<PouchWebhookSubscription>) {
    super(arg);
  }
}

describe("Pouch index lifecycle and find-warning matrix", () => {
  it("registers a task model after initialize on an alias != flavour adapter and indexes before the first query", async () => {
    const resources = await createPouchResources("pouch_lifecycle_alias");
    const alias = unique("pouch_task_alias");
    const adapter = await getHttpPouch(
      resources.dbName,
      resources.user,
      resources.password,
      alias,
      adminUser,
      adminPassword
    );
    try {
      expect(adapter.alias).toBe(alias);
      expect(adapter.alias).not.toBe(adapter.flavour);

      await adapter.initialize();
      const repo = Repository.forModel<TaskModel, PouchRepository<TaskModel>>(
        TaskModel,
        alias
      );
      let indexedBeforeFirstFind = false;
      let findCount = 0;
      const { warnings, restore } = spyOnFind(adapter, () => {
        findCount += 1;
        if (findCount === 1) {
          indexedBeforeFirstFind = (adapter as any)._indexedModels.has(
            TaskModel
          );
        }
      });
      try {
        await repo.create(
          new TaskModel({
            classification: unique("pouch-lifecycle-task"),
            maxAttempts: 1,
            backoff: new TaskBackoffModel(),
            status: TaskStatus.PENDING,
          })
        );
        const selected = await repo
          .select()
          .where(repo.attr("status").eq(TaskStatus.PENDING))
          .orderBy("status", OrderDirection.ASC)
          .limit(10)
          .execute();
        expect(selected.length).toBeGreaterThan(0);
        expect(indexedBeforeFirstFind).toBe(true);
        expect((adapter as any)._indexedModels.has(TaskModel)).toBe(true);
        expect((adapter as any)._registeredModels.has(TaskModel)).toBe(true);
        expect(warnings).toEqual([]);
      } finally {
        restore();
      }
    } finally {
      await adapter.shutdown().catch(() => undefined);
      await cleanupPouchResources(resources);
    }
  });

  it("re-initializes idempotently and indexes only newly registered models", async () => {
    const resources = await createPouchResources("pouch_lifecycle_idem");
    const alias = unique("pouch_idem_alias");
    const adapter = await getHttpPouch(
      resources.dbName,
      resources.user,
      resources.password,
      alias,
      adminUser,
      adminPassword
    );
    const originalIndex = (adapter as any).index.bind(adapter);
    const indexSpy = jest.fn(async (...models: any[]) =>
      originalIndex(...models)
    );
    (adapter as any).index = indexSpy;
    try {
      Repository.forModel<TaskModel, PouchRepository<TaskModel>>(
        TaskModel,
        alias
      );
      await adapter.initialize();
      expect(indexSpy.mock.calls.flat()).toContain(TaskModel);
      const callsAfterFirstInit = indexSpy.mock.calls.length;

      await expect(adapter.initialize()).resolves.toBeUndefined();
      expect(indexSpy.mock.calls.length).toBe(callsAfterFirstInit);

      Repository.forModel<TaskEventModel, PouchRepository<TaskEventModel>>(
        TaskEventModel,
        alias
      );
      await (adapter as any).settleIndexes();
      expect(indexSpy.mock.calls.flat()).toContain(TaskEventModel);
      expect(
        indexSpy.mock.calls.flat().filter((model) => model === TaskModel)
      ).toHaveLength(1);

      await expect(adapter.initialize()).resolves.toBeUndefined();
      expect(
        indexSpy.mock.calls.flat().filter((model) => model === TaskModel)
      ).toHaveLength(1);
      expect(
        indexSpy.mock.calls.flat().filter((model) => model === TaskEventModel)
      ).toHaveLength(1);
    } finally {
      await adapter.shutdown().catch(() => undefined);
      await cleanupPouchResources(resources);
    }
  });

  it("runs query, date, and pagination paths without CouchDB find warnings", async () => {
    const resources = await createPouchResources("pouch_warning_matrix");
    const alias = unique("pouch_matrix_alias");
    const adapter = await getHttpPouch(
      resources.dbName,
      resources.user,
      resources.password,
      alias,
      adminUser,
      adminPassword
    );
    try {
      await adapter.initialize();
      const repo = Repository.forModel<
        PouchWarningMatrixModel,
        PouchRepository<PouchWarningMatrixModel>
      >(PouchWarningMatrixModel, alias);
      await (adapter as any).settleIndexes();
      const base = Date.UTC(2025, 0, 1);
      await repo.createAll([
        new PouchWarningMatrixModel({
          name: "alpha",
          ts: new Date(base),
        }),
        new PouchWarningMatrixModel({
          name: "beta",
          ts: new Date(base + 86_400_000),
        }),
        new PouchWarningMatrixModel({
          name: "gamma",
          ts: new Date(base + 172_800_000),
        }),
      ]);

      const { warnings, restore } = spyOnFind(adapter);
      try {
        const queried = await repo
          .select()
          .where(repo.attr("name").eq("alpha"))
          .orderBy("name", OrderDirection.ASC)
          .limit(10)
          .execute();
        expect(queried).toHaveLength(1);

        const dated = await repo
          .select()
          .where(
            Condition.attribute<PouchWarningMatrixModel>("ts")
              .gte(new Date(base))
              .and(
                Condition.attribute<PouchWarningMatrixModel>("ts").lte(
                  new Date(base + 86_400_000)
                )
              )
          )
          .orderBy("ts", OrderDirection.ASC)
          .execute();
        expect(dated).toHaveLength(2);

        const paged = await repo.paginateBy(
          "createdAt",
          OrderDirection.ASC,
          { offset: 1, limit: 2 }
        );
        expect(paged.data.length).toBeGreaterThan(0);
        expect(
          (adapter as any)._indexedModels.has(PouchWarningMatrixModel)
        ).toBe(true);
        expect(warnings).toEqual([]);
      } finally {
        restore();
      }
    } finally {
      await adapter.shutdown().catch(() => undefined);
      await cleanupPouchResources(resources);
    }
  });

  it("runs webhook-shaped due-delivery, event, and subscription queries without find warnings", async () => {
    const resources = await createPouchResources("pouch_webhook_warnings");
    const alias = unique("pouch_webhook_alias");
    const adapter = await getHttpPouch(
      resources.dbName,
      resources.user,
      resources.password,
      alias,
      adminUser,
      adminPassword
    );
    try {
      await adapter.initialize();
      const deliveryRepo = Repository.forModel<
        PouchWebhookDelivery,
        PouchRepository<PouchWebhookDelivery>
      >(PouchWebhookDelivery, alias);
      const eventRepo = Repository.forModel<
        PouchWebhookEvent,
        PouchRepository<PouchWebhookEvent>
      >(PouchWebhookEvent, alias);
      const subRepo = Repository.forModel<
        PouchWebhookSubscription,
        PouchRepository<PouchWebhookSubscription>
      >(PouchWebhookSubscription, alias);
      await (adapter as any).settleIndexes();

      const now = new Date();
      await deliveryRepo.create(
        new PouchWebhookDelivery({
          eventId: "missing-event",
          topic: "product.created",
          status: "pending",
          nextAttemptAt: new Date(now.getTime() - 1000),
        })
      );
      await eventRepo.create(
        new PouchWebhookEvent({
          topic: "product.created",
        })
      );
      await subRepo.create(
        new PouchWebhookSubscription({
          active: true,
        })
      );

      const { warnings, restore } = spyOnFind(adapter);
      try {
        await deliveryRepo
          .select()
          .where(
            deliveryRepo
              .attr("status")
              .in(["pending", "failed"])
              .and(deliveryRepo.attr("nextAttemptAt").lte(now))
          )
          .orderBy("nextAttemptAt", OrderDirection.ASC)
          .limit(10)
          .execute();

        await deliveryRepo
          .select()
          .where(deliveryRepo.attr("eventId").eq("missing-event"))
          .orderBy("createdAt", OrderDirection.ASC)
          .thenBy("id", OrderDirection.ASC)
          .limit(10)
          .execute();

        await eventRepo
          .select()
          .where(eventRepo.attr("topic").eq("product.created"))
          .orderBy("createdAt", OrderDirection.DSC)
          .limit(1)
          .execute();

        await subRepo
          .select()
          .where(subRepo.attr("active").eq(true))
          .orderBy("createdAt", OrderDirection.DSC)
          .thenBy("id", OrderDirection.DSC)
          .limit(250)
          .execute();

        expect(
          (adapter as any)._indexedModels.has(PouchWebhookDelivery)
        ).toBe(true);
        expect(warnings).toEqual([]);
      } finally {
        restore();
      }
    } finally {
      await adapter.shutdown().catch(() => undefined);
      await cleanupPouchResources(resources);
    }
  });
});
