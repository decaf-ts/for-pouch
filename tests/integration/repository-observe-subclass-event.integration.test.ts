import { it } from "@decaf-ts/for-testing";
import { ServerScope } from "nano";
import {
  Model,
  model,
  ModelArg,
  required,
} from "@decaf-ts/decorator-validation";
import { OperationKeys, ConflictError } from "@decaf-ts/db-decorators";
import { BaseModel, Observer, pk, table } from "@decaf-ts/core";
import { uses } from "@decaf-ts/decoration";
import { NanoAdapter } from "@decaf-ts/for-nano";
import { PouchAdapter, PouchFlavour, PouchRepository } from "../../src";
import { getHttpPouch } from "../pouch";

const TABLE = "tst_observer_subclass_token";

@uses(PouchFlavour)
@table(TABLE)
@model()
class Token extends BaseModel {
  @pk()
  id!: number;

  @required()
  name!: string;

  constructor(arg?: ModelArg<Token>) {
    super(arg);
  }
}

// UI-only subclass sharing the exact same table as its base model.
@table(TABLE)
@model()
class TokenModel extends Token {
  constructor(arg?: ModelArg<TokenModel>) {
    super(arg);
  }
}

const admin = "couchdb.admin";
const admin_password = "couchdb.admin";
const dbName = "observer_subclass_db";
const dbHost = process.env.POUCH_HOST || "localhost:10010";

Model.setBuilder(Model.fromModel);

jest.setTimeout(50000);

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000
): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

function eventTable(args: any[]): string | undefined {
  const [model] = args;
  if (typeof model === "string") return model;
  try {
    return Model.tableName(model);
  } catch {
    return undefined;
  }
}

describe("Repository observer subclass events", () => {
  let con: ServerScope;
  let adapter: PouchAdapter;
  let baseRepo: PouchRepository<Token>;
  let subclassRepo: PouchRepository<TokenModel>;
  let baseObserver: Observer;
  let subclassObserver: Observer;
  let baseEvents: any[][];
  let subclassEvents: any[][];

  beforeAll(async () => {
    con = NanoAdapter.connect(admin, admin_password, dbHost);
    try {
      await NanoAdapter.createDatabase(con, dbName);
    } catch (e: any) {
      if (!(e instanceof ConflictError)) throw e;
    }
    con = NanoAdapter.connect(admin, admin_password, dbHost);
    adapter = await getHttpPouch(dbName, admin, admin_password);
    baseRepo = new PouchRepository(adapter, Token, true);
    subclassRepo = new PouchRepository(adapter, TokenModel, true);
  });

  beforeEach(() => {
    baseEvents = [];
    subclassEvents = [];
    baseObserver = {
      refresh: (...args: any[]) => {
        baseEvents.push(args);
        return Promise.resolve();
      },
    };
    subclassObserver = {
      refresh: (...args: any[]) => {
        subclassEvents.push(args);
        return Promise.resolve();
      },
    };
    baseRepo.observe(baseObserver);
    subclassRepo.observe(subclassObserver);
  });

  afterEach(() => {
    baseRepo.unObserve(baseObserver);
    subclassRepo.unObserve(subclassObserver);
  });

  afterAll(async () => {
    await NanoAdapter.deleteDatabase(con, dbName);
  });

  it("notifies a subclass repository observing the base model's table", async () => {
    const id = Date.now();
    const created = await baseRepo.create(
      new Token({ id, name: "subclass-observer" })
    );
    expect(created.id).toEqual(id);

    // Dispatching is asynchronous (fire-and-forget in core Dispatch), so wait
    // for both observers before asserting.
    await waitFor(
      () => baseEvents.length > 0 && subclassEvents.length > 0,
      3000
    );

    const baseCreates = baseEvents.filter(
      ([, event]) => event === OperationKeys.CREATE
    );
    const subclassCreates = subclassEvents.filter(
      ([, event]) => event === OperationKeys.CREATE
    );

    expect(baseCreates).toHaveLength(1);
    expect(baseCreates[0][2]).toEqual(id);
    expect(eventTable(baseCreates[0])).toEqual(TABLE);

    expect(subclassCreates).toHaveLength(1);
    expect(subclassCreates[0][2]).toEqual(id);
    expect(eventTable(subclassCreates[0])).toEqual(TABLE);
  });

  it("notifies the observer when a remote event identifies the model by name", async () => {
    const id = Date.now();
    const ctx = await adapter.context(OperationKeys.CREATE, {}, Token);
    await adapter.updateObservers(Token.name, OperationKeys.CREATE, id, ctx);
    await waitFor(() => subclassEvents.length > 0, 3000);

    expect(subclassEvents).toHaveLength(1);
    expect(subclassEvents[0][1]).toBe(OperationKeys.CREATE);
  });

  it("matches event filters by table name and by model name", async () => {
    const ctx = await adapter.context(OperationKeys.CREATE, {}, Token);
    const filter = subclassRepo.filters.onlyOnCreate;

    expect(filter(TABLE, OperationKeys.CREATE, 1, ctx)).toBe(true);
    expect(filter(Token.name, OperationKeys.CREATE, 1, ctx)).toBe(true);
    expect(filter(Token, OperationKeys.CREATE, 1, ctx)).toBe(true);
    expect(filter("unrelated", OperationKeys.CREATE, 1, ctx)).toBe(false);
    expect(filter(Token.name, OperationKeys.UPDATE, 1, ctx)).toBe(false);
  });
});
