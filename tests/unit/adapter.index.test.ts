import { it } from "@decaf-ts/for-testing";
import {
  column,
  index,
  OrderDirection,
  pk,
  table,
  view,
} from "@decaf-ts/core";
import {
  Model,
  model,
  ModelArg,
} from "@decaf-ts/decorator-validation";
import { generateIndexes, generateViews } from "@decaf-ts/for-couchdb";
import { PouchAdapter } from "../../src";
import { getRepo } from "../integration/MethodQueryBuilderRepo";

Model.setBuilder(Model.fromModel);

@table("pouch_index_fixture")
@model()
class PouchIndexFixture extends Model {
  @pk()
  id!: string;

  @column()
  @index([OrderDirection.ASC])
  @view({ name: "by_status", ddoc: "pouch_view_a" })
  status!: string;

  @column()
  @view({ name: "by_value", ddoc: "pouch_view_b" })
  value?: string;

  constructor(arg?: ModelArg<PouchIndexFixture>) {
    super(arg);
  }
}

const unique = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function buildAdapter(client: Record<string, any>) {
  const adapter = new PouchAdapter(
    { protocol: "http", dbName: unique("pouch-mock-db") } as any,
    unique("pouch-mock-alias")
  );
  (adapter as any)._client = client;
  const log = {
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    verbose: jest.fn(),
    silly: jest.fn(),
  };
  const stub = Object.assign(Object.create(null), log, {
    for: () => stub,
  });
  (adapter as any)._log = stub;
  const runIndex = async () => {
    await (adapter as any).index(PouchIndexFixture);
  };
  return { adapter, log, runIndex };
}

describe("PouchAdapter index lifecycle", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("skips indexes already present in the _index response", async () => {
    const generated = generateIndexes([PouchIndexFixture]);
    const existing = generated.find((idx) =>
      String(idx.name || "").includes("status")
    );
    expect(existing).toBeDefined();
    const existingName = existing!.name as string;

    const client = {
      get: jest.fn(async (id: string) => {
        if (id === "_index") return { indexes: [{ name: existingName }] };
        throw { status: 404 };
      }),
      createIndex: jest.fn(async () => ({ result: "created" })),
      put: jest.fn(async () => ({ ok: true })),
      remove: jest.fn(async () => ({ ok: true })),
    };
    const { runIndex, log } = buildAdapter(client);

    await runIndex();

    const createdNames = client.createIndex.mock.calls.map(
      (call: any[]) => call[0].name
    );
    expect(createdNames).not.toContain(existingName);
    expect(createdNames.length).toBe(generated.length - 1);
    expect(log.error).not.toHaveBeenCalled();
  });

  it("retries HTTP 500 with design-doc cleanup and bounded jittered backoff", async () => {
    const generated = generateIndexes([PouchIndexFixture]);
    let createCalls = 0;
    const client = {
      get: jest.fn(async (id: string) => {
        if (id === "_index") return { indexes: [] };
        return { _rev: "1-existing" };
      }),
      createIndex: jest.fn(async () => {
        createCalls += 1;
        if (createCalls <= 2) throw { status: 500, message: "index boom" };
        return { result: "created" };
      }),
      put: jest.fn(async () => ({ ok: true })),
      remove: jest.fn(async () => ({ ok: true })),
    };
    const randomSpy = jest.spyOn(Math, "random").mockReturnValue(0);
    const { runIndex, log } = buildAdapter(client);

    await runIndex();

    const failedName = generated[0].name as string;
    const failedAttempts = client.createIndex.mock.calls.filter(
      (call: any[]) => call[0].name === failedName
    );
    expect(failedAttempts).toHaveLength(3);
    expect(client.createIndex).toHaveBeenCalledTimes(generated.length + 2);
    expect(client.remove).toHaveBeenCalledTimes(2);
    expect(client.remove.mock.calls[0][0]).toMatch(/^_design\//);
    expect(client.remove.mock.calls[0][1]).toBe("1-existing");
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("Retrying Pouch index")
    );
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("HTTP 500")
    );
    expect(log.warn.mock.calls[0][0]).toContain("attempt 1/3");
    expect(log.warn.mock.calls[0][0]).toContain("in 50ms");
    expect(log.warn.mock.calls[1][0]).toContain("attempt 2/3");
    expect(log.warn.mock.calls[1][0]).toContain("in 100ms");
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.error).not.toHaveBeenCalled();
    expect(randomSpy).toHaveBeenCalled();
  });

  it("caps HTTP 500 retries at three total attempts with bounded jittered delays", async () => {
    const generated = generateIndexes([PouchIndexFixture]);
    const client = {
      get: jest.fn(async (id: string) => {
        if (id === "_index") return { indexes: [] };
        return { _rev: "1-existing" };
      }),
      createIndex: jest.fn(async () => {
        throw { status: 500, message: "index boom" };
      }),
      put: jest.fn(async () => ({ ok: true })),
      remove: jest.fn(async () => ({ ok: true })),
    };
    const { runIndex, log } = buildAdapter(client);
    const randomSpy = jest.spyOn(Math, "random").mockReturnValue(0);
    const delays: number[] = [];
    const setTimeoutSpy = jest
      .spyOn(global, "setTimeout")
      .mockImplementation(((fn: any, ms?: number, ...args: any[]) => {
        if (typeof ms === "number") delays.push(ms);
        fn(...args);
        return 0 as any;
      }) as any);
    try {
      await runIndex();

      expect(client.createIndex).toHaveBeenCalledTimes(generated.length * 3);
      expect(client.remove).toHaveBeenCalledTimes(generated.length * 2);
      expect(log.warn).toHaveBeenCalledTimes(generated.length * 2);
      expect(log.error).toHaveBeenCalledTimes(generated.length);
      expect(delays).toHaveLength(generated.length * 2);
      for (let attempt = 0; attempt < generated.length; attempt += 1) {
        const firstDelay = delays[attempt * 2];
        const secondDelay = delays[attempt * 2 + 1];
        expect(firstDelay).toBeGreaterThanOrEqual(50);
        expect(firstDelay).toBeLessThanOrEqual(100);
        expect(secondDelay).toBeGreaterThanOrEqual(100);
        expect(secondDelay).toBeLessThanOrEqual(200);
      }
      expect(randomSpy).toHaveBeenCalledTimes(generated.length * 2);
      for (const call of log.warn.mock.calls) {
        expect(String(call[0])).toContain("Retrying Pouch index");
      }
      expect(log.warn.mock.calls[0][0]).toContain("attempt 1/3");
      expect(log.warn.mock.calls[1][0]).toContain("attempt 2/3");
    } finally {
      setTimeoutSpy.mockRestore();
      randomSpy.mockRestore();
    }
  });

  it("dedupes raw find warnings per query shape", async () => {
    const find = jest.fn(async () => ({
      docs: [],
      warning: "No matching index found",
    }));
    const warn = jest.fn();
    const { adapter } = buildAdapter({ find });
    (adapter as any).logCtx = jest.fn(async () => ({
      log: { for: () => ({ warn }) },
    }));
    const queryA = {
      selector: { status: { $eq: "pending" } },
    } as any;
    const queryB = {
      selector: { topic: { $eq: "pending" } },
    } as any;

    await adapter.raw(queryA, true);
    await adapter.raw(queryA, true);
    expect(find).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("Declare a matching @index");

    await adapter.raw(queryB, true);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("logs per-index failures and continues with remaining indexes and views", async () => {
    const generated = generateIndexes([PouchIndexFixture]);
    const failedName = generated[0].name as string;
    let createCalls = 0;
    const client = {
      get: jest.fn(async (id: string) => {
        if (id === "_index") return { indexes: [] };
        return { _rev: "1-existing" };
      }),
      createIndex: jest.fn(async () => {
        createCalls += 1;
        if (createCalls === 1) throw { status: 400, message: "bad index" };
        return { result: "created" };
      }),
      put: jest.fn(async () => {
        if (client.put.mock.calls.length === 1)
          throw { status: 400, message: "bad view" };
        return { ok: true };
      }),
      remove: jest.fn(async () => ({ ok: true })),
    };
    const { runIndex, log } = buildAdapter(client);

    await expect(runIndex()).resolves.toBeUndefined();

    expect(client.createIndex).toHaveBeenCalledTimes(generated.length);
    expect(client.put.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining(String(failedName))
    );
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining("bad view")
    );
  });

  it("awaits pending view creation before teardown and emits no console output", async () => {
    let releaseView!: () => void;
    const viewGate = new Promise<void>((resolve) => {
      releaseView = resolve;
    });
    let signalViewStarted!: () => void;
    const viewStarted = new Promise<void>((resolve) => {
      signalViewStarted = resolve;
    });
    const client = {
      get: jest.fn(async (id: string) => {
        if (id === "_index") return { indexes: [] };
        return { _rev: "1-existing" };
      }),
      createIndex: jest.fn(async () => ({ result: "created" })),
      put: jest.fn(async () => {
        signalViewStarted();
        await viewGate;
        return { ok: true };
      }),
      remove: jest.fn(async () => ({ ok: true })),
    };
    const { adapter } = buildAdapter(client);
    const logSpy = jest
      .spyOn(console, "log")
      .mockImplementation(() => undefined);
    const writeSpy = jest
      .spyOn(process.stdout, "write")
      .mockImplementation((() => true) as any);
    try {
      const indexPromise = adapter.ensureIndexes(PouchIndexFixture as any);
      await viewStarted;

      let teardownResolved = false;
      const teardown = adapter.shutdown().then(() => {
        teardownResolved = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(teardownResolved).toBe(false);

      releaseView();
      await Promise.all([indexPromise, teardown]);
      expect(teardownResolved).toBe(true);
      expect(client.put).toHaveBeenCalledTimes(
        generateViews([PouchIndexFixture]).length
      );
      expect(logSpy).not.toHaveBeenCalled();
      expect(writeSpy).not.toHaveBeenCalled();
    } finally {
      writeSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("getRepo awaits index completion before returning", async () => {
    let releaseIndex!: () => void;
    const indexGate = new Promise<void>((resolve) => {
      releaseIndex = resolve;
    });
    let signalIndexStarted!: () => void;
    const indexStarted = new Promise<void>((resolve) => {
      signalIndexStarted = resolve;
    });
    const client = {
      get: jest.fn(async (id: string) => {
        if (id === "_index") return { indexes: [] };
        return { _rev: "1-existing" };
      }),
      createIndex: jest.fn(async () => {
        signalIndexStarted();
        await indexGate;
        return { result: "created" };
      }),
      put: jest.fn(async () => ({ ok: true })),
      remove: jest.fn(async () => ({ ok: true })),
    };
    const { adapter } = buildAdapter(client);
    const logSpy = jest
      .spyOn(console, "log")
      .mockImplementation(() => undefined);
    try {
      let resolved = false;
      const repoPromise = getRepo(adapter as any).then((repo) => {
        resolved = true;
        return repo;
      });
      await indexStarted;
      await new Promise((resolve) => setImmediate(resolve));
      expect(resolved).toBe(false);

      releaseIndex();
      await expect(repoPromise).resolves.toBeDefined();
      expect(resolved).toBe(true);
      expect(client.createIndex).toHaveBeenCalled();
      expect(
        logSpy.mock.calls.some((args) =>
          args.some((arg) => String(arg).includes("generateViews"))
        )
      ).toBe(false);
      expect(logSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
    }
  });
});
