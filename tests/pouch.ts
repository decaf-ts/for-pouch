import { PouchAdapter } from "../src";

export async function normalizeImport<T>(
  importPromise: Promise<T>
): Promise<T> {
  // CommonJS's `module.exports` is wrapped as `default` in ESModule.
  return importPromise.then((m: any) => (m.default || m) as T);
}

const protocol = "http";
const apiEndpoint = process.env.POUCH_HOST || "localhost:10010";

export async function getHttpPouch(
  dbName: string,
  user: string,
  pass: string,
  alias?: string,
  adminUser?: string,
  adminPassword?: string
) {
  const pouchHttp = await normalizeImport(import("pouchdb-adapter-http"));
  const resolvedAdminUser =
    adminUser ??
    process.env.POUCH_ADMIN_USER ??
    process.env.COUCHDB_ADMIN_USER ??
    user;
  const resolvedAdminPassword =
    adminPassword ??
    process.env.POUCH_ADMIN_PASSWORD ??
    process.env.COUCHDB_ADMIN_PASSWORD ??
    pass;
  return new PouchAdapter(
    {
      protocol: protocol,
      user: user,
      password: pass,
      adminUser: resolvedAdminUser,
      adminPassword: resolvedAdminPassword,
      host: apiEndpoint,
      dbName: dbName,
      plugins: [pouchHttp],
    },
    alias
  );
}

export async function getLocalPouch(dbName: string, alias?: string) {
  const pouchLvlDb = await normalizeImport(import("pouchdb-adapter-idb"));
  return new PouchAdapter(
    {
      protocol: protocol,
      dbName: dbName,
      plugins: [pouchLvlDb],
    },
    alias
  );
}

const maxConsistencyAttempts = 20;

function consistencyDelay(attempt: number) {
  return new Promise<void>((resolve) =>
    setTimeout(resolve, Math.min(50 * (attempt + 1), 500))
  );
}

export async function waitForPouchConsistency<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  requiredConsecutive = 2
): Promise<T> {
  let value: T;
  let consecutive = 0;
  for (let attempt = 0; attempt < maxConsistencyAttempts; attempt++) {
    value = await read();
    if (predicate(value)) {
      consecutive += 1;
      if (consecutive >= requiredConsecutive) return value;
    } else {
      consecutive = 0;
    }
    await consistencyDelay(attempt);
  }
  return value!;
}
