import { it } from "@decaf-ts/for-testing";
import "reflect-metadata";
import {
  BaseModel,
  CONDITIONAL_UPDATE_GUARD,
  Context,
  PersistenceKeys,
  pk,
  table,
  type ConditionalUpdateGuard,
} from "@decaf-ts/core";
import { CouchDBKeys } from "@decaf-ts/for-couchdb";
import { ConflictError, InternalError, NotFoundError } from "@decaf-ts/db-decorators";
import { Model, model } from "@decaf-ts/decorator-validation";
import { Logging } from "@decaf-ts/logging";
import { PouchAdapter } from "../../src";

@table("crud_helper_pouch")
@model()
class PouchCrudModel extends BaseModel {
  @pk()
  id!: string;
}

const tableName = Model.tableName(PouchCrudModel);
const qualifiedId = (id: string) =>
  `${tableName}${CouchDBKeys.SEPARATOR}${id}`;
const withRev = (model: Record<string, any>, rev: string) => {
  Object.defineProperty(model, PersistenceKeys.METADATA, { value: rev });
  return model;
};

const unique = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function buildAdapter(client: Record<string, any>, config: Record<string, any> = {}) {
  const adapter = new PouchAdapter(
    {
      protocol: "http",
      dbName: unique("pouch-crud-db"),
      ...config,
    } as any,
    unique("pouch-crud-alias")
  );
  (adapter as any)._client = {
    put: jest.fn(),
    get: jest.fn(),
    remove: jest.fn(),
    bulkDocs: jest.fn(),
    ...client,
  };
  return adapter as any as PouchAdapter;
}

function ctx(extra: Record<string, any> = {}) {
  return new Context().accumulate({
    logger: Logging.get(),
    ...extra,
  } as any);
}

const guardedCtx = (guard: ConditionalUpdateGuard) =>
  ctx({ [CONDITIONAL_UPDATE_GUARD]: guard });

describe("PouchAdapter CRUD delegation regressions", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("create assigns metadata on success and maps conflicts", async () => {
    const put = jest.fn().mockResolvedValue({ ok: true, rev: "2-a" });
    const adapter = buildAdapter({ put });
    const model: any = { name: "A" };
    const res = await adapter.create(PouchCrudModel, "1", model, ctx());
    expect(res).toEqual(
      expect.objectContaining({
        name: "A",
        [CouchDBKeys.ID]: qualifiedId("1"),
      })
    );
    expect((res as any)[PersistenceKeys.METADATA]).toBe("2-a");

    const failing = buildAdapter({
      put: jest.fn().mockRejectedValue({ status: 409, message: "conflict" }),
    });
    await expect(
      failing.create(PouchCrudModel, "1", { name: "A" }, ctx())
    ).rejects.toBeInstanceOf(ConflictError);

    const notOk = buildAdapter({
      put: jest.fn().mockResolvedValue({ ok: false }),
    });
    await expect(
      notOk.create(PouchCrudModel, "1", { name: "A" }, ctx())
    ).rejects.toBeInstanceOf(InternalError);
  });

  it("createAll assigns metadata and aggregates bulk errors", async () => {
    const ok = buildAdapter({
      bulkDocs: jest.fn().mockResolvedValue([
        { ok: true, rev: "1-a" },
        { ok: true, rev: "2-b" },
      ]),
    });
    const models: any[] = [{}, {}];
    const res = await ok.createAll(PouchCrudModel, ["1", "2"], models, ctx());
    expect((res[0] as any)[PersistenceKeys.METADATA]).toBe("1-a");
    expect((res[1] as any)[PersistenceKeys.METADATA]).toBe("2-b");

    const failing = buildAdapter({
      bulkDocs: jest.fn().mockResolvedValue([
        { ok: true, rev: "1-a" },
        { ok: false, error: "conflict", reason: "exists" },
      ]),
    });
    await expect(
      failing.createAll(PouchCrudModel, ["1", "2"], [{}, {}], ctx())
    ).rejects.toThrow("el 1: conflict - exists");
  });

  it("read assigns metadata and normalizes missing documents", async () => {
    const ok = buildAdapter({
      get: jest.fn().mockResolvedValue({ _id: "tbl__1", _rev: "3-a" }),
    });
    const res = await ok.read(PouchCrudModel, "1", ctx());
    expect((res as any)[PersistenceKeys.METADATA]).toBe("3-a");

    const missing = buildAdapter({
      get: jest.fn().mockRejectedValue({ status: 404, message: "missing" }),
    });
    await expect(missing.read(PouchCrudModel, "1", ctx())).rejects.toBeInstanceOf(
      NotFoundError
    );
  });

  it("update without a guard uses put, assigns metadata, and maps failures", async () => {
    const put = jest.fn().mockResolvedValue({ ok: true, rev: "4-b" });
    const ok = buildAdapter({ put });
    const model: any = withRev(
      { [CouchDBKeys.ID]: qualifiedId("1"), name: "B" },
      "1-old"
    );
    const res = await ok.update(PouchCrudModel, "1", model, ctx());
    expect(put).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "B",
        [CouchDBKeys.ID]: qualifiedId("1"),
        [CouchDBKeys.REV]: "1-old",
      })
    );
    expect((res as any)[PersistenceKeys.METADATA]).toBe("4-b");

    const failing = buildAdapter({
      put: jest.fn().mockResolvedValue({ ok: false }),
    });
    await expect(
      failing.update(
        PouchCrudModel,
        "1",
        withRev({ [CouchDBKeys.ID]: qualifiedId("1") }, "1-old"),
        ctx()
      )
    ).rejects.toThrow(InternalError);
  });

  it("update with a guard uses client.fetch strict path when a remote host is configured", async () => {
    const put = jest.fn();
    const fetch = jest.fn().mockImplementation(async (path: string, init: any) => {
      if (init.method === "GET") {
        return {
          status: 200,
          json: async () => ({ cluster: { n: 3 } }),
        };
      }
      return {
        status: 201,
        json: async () => ({ ok: true, rev: "8-guarded" }),
      };
    });
    const adapter = buildAdapter(
      { put, fetch },
      {
        host: "localhost:10010",
        user: "u",
        password: "p",
        dbName: "db",
      }
    );

    const model: any = withRev(
      { [CouchDBKeys.ID]: qualifiedId("1"), name: "C" },
      "1-old"
    );
    const res = await adapter.update(
      PouchCrudModel,
      "1",
      model,
      guardedCtx((() => true) as any)
    );

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(put).not.toHaveBeenCalled();
    expect((res as any)[PersistenceKeys.METADATA]).toBe("8-guarded");
    expect(fetch.mock.calls[0][0]).toBe("");
    expect(fetch.mock.calls[1][0]).toBe(`${qualifiedId("1")}?w=3`);
    expect(fetch.mock.calls[1][1].method).toBe("PUT");
  });

  it("advertises conditional update support and rejects the CAS loser in concurrent guarded updates", async () => {
    const put = jest.fn();
    let putCount = 0;
    const fetch = jest.fn().mockImplementation(async (_path: string, init: any) => {
      if (init.method === "GET") {
        return {
          status: 200,
          json: async () => ({ cluster: { n: 3 } }),
        };
      }
      putCount += 1;
      if (putCount === 1) {
        return {
          status: 201,
          json: async () => ({ ok: true, rev: "2-winner" }),
        };
      }
      return {
        status: 409,
        json: async () => ({
          error: "conflict",
          reason: "Document update conflict.",
        }),
      };
    });
    const config = {
      host: "localhost:10010",
      user: "u",
      password: "p",
      dbName: "db",
    };
    const adapterA = buildAdapter({ put, fetch }, config);
    const adapterB = buildAdapter({ put, fetch }, config);

    expect(adapterA.supportsConditionalUpdate()).toBe(true);

    const guard = (() => true) as any;
    const modelA: any = withRev(
      { [CouchDBKeys.ID]: qualifiedId("1"), leaseOwner: "worker-a" },
      "1-old"
    );
    const modelB: any = withRev(
      { [CouchDBKeys.ID]: qualifiedId("1"), leaseOwner: "worker-b" },
      "1-old"
    );
    const settled = await Promise.allSettled([
      adapterA.update(PouchCrudModel, "1", modelA, guardedCtx(guard)),
      adapterB.update(PouchCrudModel, "1", modelB, guardedCtx(guard)),
    ]);
    const fulfilled = settled.filter((r) => r.status === "fulfilled");
    const rejected = settled.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected"
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(ConflictError);
    expect(put).not.toHaveBeenCalled();
    expect(putCount).toBe(2);
  });

  it("falls back to put when a guard is present but no remote transport is configured", async () => {
    const put = jest.fn().mockResolvedValue({ ok: true, rev: "5-fallback" });
    const adapter = buildAdapter({ put });
    const model: any = withRev(
      { [CouchDBKeys.ID]: qualifiedId("1"), name: "fallback" },
      "1-old"
    );
    const res = await adapter.update(
      PouchCrudModel,
      "1",
      model,
      guardedCtx((() => true) as any)
    );
    expect(put).toHaveBeenCalledTimes(1);
    expect((res as any)[PersistenceKeys.METADATA]).toBe("5-fallback");
  });

  it("updateAll assigns metadata and aggregates bulk errors", async () => {
    const ok = buildAdapter({
      bulkDocs: jest.fn().mockResolvedValue([
        { ok: true, rev: "1-a" },
        { ok: true, rev: "2-b" },
      ]),
    });
    const models: any[] = [withRev({}, "1-old"), withRev({}, "2-old")];
    const res = await ok.updateAll(PouchCrudModel, ["1", "2"], models, ctx());
    expect((res[0] as any)[PersistenceKeys.METADATA]).toBe("1-a");
    expect((res[1] as any)[PersistenceKeys.METADATA]).toBe("2-b");

    const failing = buildAdapter({
      bulkDocs: jest.fn().mockResolvedValue([
        { ok: true, rev: "1-a" },
        { ok: false, error: "unauthorized" },
      ]),
    });
    await expect(
      failing.updateAll(
        PouchCrudModel,
        ["1", "2"],
        [withRev({}, "1-old"), withRev({}, "2-old")],
        ctx()
      )
    ).rejects.toThrow("el 1: unauthorized");
  });

  it("delete reads the revision, removes the document, and maps failures", async () => {
    const remove = jest.fn().mockResolvedValue({ ok: true });
    const ok = buildAdapter({
      get: jest.fn().mockResolvedValue({ _id: qualifiedId("1"), _rev: "9-a" }),
      remove,
    });
    const res = await ok.delete(PouchCrudModel, "1", ctx());
    expect(remove).toHaveBeenCalledWith(qualifiedId("1"), "9-a");
    expect((res as any)[PersistenceKeys.METADATA]).toBe("9-a");

    const missing = buildAdapter({
      get: jest.fn().mockRejectedValue({ status: 404, message: "missing" }),
    });
    await expect(missing.delete(PouchCrudModel, "1", ctx())).rejects.toBeInstanceOf(
      NotFoundError
    );
  });
});
