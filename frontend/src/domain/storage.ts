// Persistence, namespaced per network (`gc.<network>.*`) so deployments on
// different networks never share data:
// - localStorage: app state as JSON (bigints as "123n" strings);
// - IndexedDB `gc.<network>`: sealed secrets and passcode lockouts.

/** JSON with bigint support: bigints are written as `"<digits>n"`. */
export const toJson = (value: unknown): string => JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? `${v}n` : v));
export const fromJson = <T>(text: string): T => JSON.parse(text, (_k, v) => (typeof v === "string" && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v)) as T;

const STORE = "kv";

function openDb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run<T>(db: string, mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const conn = await openDb(db);
  try {
    return await new Promise<T>((resolve, reject) => {
      const req = op(conn.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result as T);
      req.onerror = () => reject(req.error);
    });
  } finally {
    conn.close();
  }
}

/** A small key-value store in IndexedDB. */
export class KeyValueDb {
  constructor(readonly name: string) {}
  get<T>(key: string): Promise<T | undefined> {
    return run<T | undefined>(this.name, "readonly", (s) => s.get(key));
  }
  set(key: string, value: unknown): Promise<void> {
    return run<void>(this.name, "readwrite", (s) => s.put(value, key)).then(() => undefined);
  }
  delete(key: string): Promise<void> {
    return run<void>(this.name, "readwrite", (s) => s.delete(key)).then(() => undefined);
  }
}
