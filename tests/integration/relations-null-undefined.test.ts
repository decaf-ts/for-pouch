import { it } from "@decaf-ts/for-testing";
import {
  BaseModel,
  Cascade,
  manyToOne,
  oneToMany,
  oneToOne,
  pk,
  table,
} from "@decaf-ts/core";
import { model, Model, ModelArg, required } from "@decaf-ts/decorator-validation";
import { ConflictError } from "@decaf-ts/db-decorators";
import { ServerScope } from "nano";

import { NanoAdapter } from "@decaf-ts/for-nano";
import { PouchAdapter, PouchRepository } from "../../src";
import { getHttpPouch } from "../pouch";

/**
 * Relation null/undefined semantics against a live CouchDB instance served by the
 * CouchDB (via the http pouch).
 *
 * - oneToOne / manyToOne: `null` removes the link, `undefined` keeps it.
 * - oneToMany: `null` behaves like `[]`, `undefined` keeps the links, an
 *   array of pks replaces them.
 */

Model.setBuilder(Model.fromModel);

jest.setTimeout(500000);

@table("rel_null_image")
@model()
class NullRelImage extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  content!: string;

  constructor(arg?: ModelArg<NullRelImage>) {
    super(arg);
  }
}

@table("rel_null_owner")
@model()
class NullRelOwner extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  name!: string;

  constructor(arg?: ModelArg<NullRelOwner>) {
    super(arg);
  }
}

@table("rel_null_child")
@model()
class NullRelChild extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  name!: string;

  @manyToOne(
    () => NullRelParent,
    { update: Cascade.NONE, delete: Cascade.NONE },
    false
  )
  parent?: NullRelParent | string;

  constructor(arg?: ModelArg<NullRelChild>) {
    super(arg);
  }
}

@table("rel_null_parent")
@model()
class NullRelParent extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  name!: string;

  @oneToOne(
    () => NullRelImage,
    { update: Cascade.CASCADE, delete: Cascade.CASCADE },
    false
  )
  single?: NullRelImage | string;

  @manyToOne(
    () => NullRelOwner,
    { update: Cascade.CASCADE, delete: Cascade.CASCADE },
    false
  )
  many?: NullRelOwner | string;

  @oneToMany(
    () => NullRelChild,
    { update: Cascade.CASCADE, delete: Cascade.CASCADE },
    false
  )
  children?: (NullRelChild | string)[];

  constructor(arg?: ModelArg<NullRelParent>) {
    super(arg);
  }
}

const admin = "couchdb.admin";
const admin_password = "couchdb.admin";
const user = "couchdb.admin";
const user_password = "couchdb.admin";
const dbName = `rel_null_semantics_${Date.now().toString(36)}`;
const dbHost = "localhost:10010";

let seq = 0;
const uid = (prefix: string) => `${prefix}-${++seq}`;

const parent = (
  id: string,
  extra: Partial<Record<keyof NullRelParent, any>> = {}
) => new NullRelParent({ id, name: `parent-${id}`, ...extra } as any);

describe("Pouch (CouchDB) relation null/undefined semantics", () => {
  let con: ServerScope;
  let adapter: PouchAdapter;
  let repo: PouchRepository<NullRelParent>;
  let imageRepo: PouchRepository<NullRelImage>;
  let ownerRepo: PouchRepository<NullRelOwner>;
  let childRepo: PouchRepository<NullRelChild>;

  beforeAll(async () => {
    con = await NanoAdapter.connect(admin, admin_password, dbHost);
    expect(con).toBeDefined();
    try {
      await NanoAdapter.createDatabase(con, dbName);
      await NanoAdapter.createUser(con, dbName, user, user_password);
    } catch (e: any) {
      if (!(e instanceof ConflictError)) throw e;
    }
    adapter = await getHttpPouch(dbName, user, user_password);

    repo = new PouchRepository(adapter, NullRelParent);
    imageRepo = new PouchRepository(adapter, NullRelImage);
    ownerRepo = new PouchRepository(adapter, NullRelOwner);
    childRepo = new PouchRepository(adapter, NullRelChild);
  });

  afterAll(async () => {
    await NanoAdapter.deleteDatabase(con, dbName);
  });

  const createWithRelations = async () => {
    const pid = uid("p");
    const imageId = uid("img");
    const ownerId = uid("own");
    const childId = uid("ch");

    await imageRepo.create(new NullRelImage({ id: imageId, content: "img" }));
    await ownerRepo.create(new NullRelOwner({ id: ownerId, name: "owner" }));

    const created = await repo.create(
      parent(pid, {
        single: imageId,
        many: ownerId,
        children: [new NullRelChild({ id: childId, name: "child" })],
      })
    );
    expect(created.single).toBe(imageId);
    expect(created.many).toBe(ownerId);
    expect((created.children ?? []).length).toBe(1);
    return { pid, imageId, ownerId, childId };
  };

  it("oneToOne: null removes the value, undefined keeps it", async () => {
    const { pid, imageId } = await createWithRelations();

    await repo.update(parent(pid, { single: null }));
    expect((await repo.read(pid)).single ?? undefined).toBeUndefined();
    // cascade (both guards CASCADE): the removed related row is deleted.
    await expect(imageRepo.read(imageId)).rejects.toBeDefined();

    const { pid: pid2, imageId: imageId2 } = await createWithRelations();
    await repo.update(parent(pid2, { single: undefined }));
    expect((await repo.read(pid2)).single).toBe(imageId2);

    expect(imageId).toBeDefined();
  });

  it("manyToOne: null removes the value, undefined keeps it", async () => {
    const { pid, ownerId } = await createWithRelations();

    await repo.update(parent(pid, { many: null }));
    expect((await repo.read(pid)).many ?? undefined).toBeUndefined();

    const { pid: pid2, ownerId: ownerId2 } = await createWithRelations();
    await repo.update(parent(pid2, { many: undefined }));
    expect((await repo.read(pid2)).many).toBe(ownerId2);

    expect(ownerId).toBeDefined();
  });

  it("oneToMany: null behaves like [] and undefined keeps the links", async () => {
    const { pid } = await createWithRelations();

    await repo.update(parent(pid, { children: null }));
    expect(((await repo.read(pid)).children ?? []).length).toBe(0);

    const { pid: pid2 } = await createWithRelations();
    await repo.update(parent(pid2, { children: undefined }));
    expect(((await repo.read(pid2)).children ?? []).length).toBe(1);
  });

  it("oneToMany: an array of pks replaces the links", async () => {
    const { pid } = await createWithRelations();
    const extraId = uid("ch");
    await childRepo.create(new NullRelChild({ id: extraId, name: "extra" }));

    await repo.update(parent(pid, { children: [extraId] }));
    const read = await repo.read(pid);
    expect((read.children ?? []).length).toBe(1);
    expect(`${(read.children ?? [])[0]}`).toBe(extraId);
  });
});
