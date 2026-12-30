import { Readable } from "node:stream";
import { getS3Client } from "@clipstack/shared/storage";
import { db } from "../src/db.js";

export type DocData = Record<string, unknown>;

export interface InMemoryFirestore {
  collections: Map<string, Map<string, DocData>>;
  blobs: Map<string, string>;
  seedDoc: (collection: string, id: string, data: DocData) => void;
  getDoc: (collection: string, id: string) => DocData | undefined;
  listDocs: (collection: string) => DocData[];
  setBlob: (key: string, value: unknown) => void;
  getBlob: <T = unknown>(key: string) => T | undefined;
  reset: () => void;
  failOnSet?: (collection: string, count: number) => void;
}

function clone<T>(value: T): T {
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

function matchesFilter(
  data: DocData,
  field: string,
  op: string,
  value: unknown,
): boolean {
  const actual = data[field] === undefined ? null : data[field];
  if (op === "==") return actual === value;
  if (op === "!=") return actual !== value;
  if (op === "in" && Array.isArray(value)) return value.includes(actual);
  if (op === "<") return String(actual ?? "") < String(value ?? "");
  if (op === "<=") return String(actual ?? "") <= String(value ?? "");
  if (op === ">") return String(actual ?? "") > String(value ?? "");
  if (op === ">=") return String(actual ?? "") >= String(value ?? "");
  return false;
}

/**
 * Installs an in-memory Firestore double onto the shared worker `db` instance
 * (with true mutex-serialized transactions + rollback on error) and stubs
 * S3/R2 JSON PUT/GET calls in memory so unit tests run offline with zero secrets.
 */
export function installInMemoryFirestore(): InMemoryFirestore {
  const collections = new Map<string, Map<string, DocData>>();
  const blobs = new Map<string, string>();
  let txChain = Promise.resolve();
  let setFailRule: { collection: string; triggerAt: number; seen: number } | null = null;

  const ensureCol = (name: string): Map<string, DocData> => {
    let col = collections.get(name);
    if (!col) {
      col = new Map<string, DocData>();
      collections.set(name, col);
    }
    return col;
  };

  const makeSnap = (colName: string, id: string) => {
    const col = ensureCol(colName);
    const data = col.get(id);
    return {
      id,
      exists: data !== undefined,
      ref: makeDocRef(colName, id),
      data: () => (data !== undefined ? clone(data) : undefined),
    };
  };

  const checkSetFail = (colName: string) => {
    if (!setFailRule || setFailRule.collection !== colName) return;
    if (setFailRule.seen === setFailRule.triggerAt) {
      setFailRule.seen += 1;
      throw new Error("Simulated clip insert failure");
    }
    setFailRule.seen += 1;
  };

  const makeDocRef = (colName: string, id: string) => ({
    id,
    path: `${colName}/${id}`,
    get: async () => makeSnap(colName, id),
    set: async (data: DocData, opts?: { merge?: boolean }) => {
      checkSetFail(colName);
      const col = ensureCol(colName);
      if (opts?.merge && col.has(id)) {
        col.set(id, { ...clone(col.get(id)!), ...clone(data) });
      } else {
        col.set(id, clone(data));
      }
    },
    update: async (patch: DocData) => {
      const col = ensureCol(colName);
      if (!col.has(id)) {
        throw new Error(`No document to update: ${colName}/${id}`);
      }
      col.set(id, { ...clone(col.get(id)!), ...clone(patch) });
    },
    delete: async () => {
      ensureCol(colName).delete(id);
    },
  });

  const makeQuery = (
    colName: string,
    filters: Array<{ field: string; op: string; value: unknown }> = [],
    maxCount: number | null = null,
    sortSpec: { field: string; dir: "asc" | "desc" } | null = null,
  ) => {
    const run = async () => {
      const col = ensureCol(colName);
      let rows = Array.from(col.entries())
        .filter(([, data]) =>
          filters.every((f) => matchesFilter(data, f.field, f.op, f.value)),
        )
        .map(([id, data]) => ({ id, data }));
      if (sortSpec) {
        rows.sort((a, b) => {
          const av = String(a.data[sortSpec.field] ?? "");
          const bv = String(b.data[sortSpec.field] ?? "");
          return sortSpec.dir === "desc" ? bv.localeCompare(av) : av.localeCompare(bv);
        });
      }
      if (maxCount !== null) rows = rows.slice(0, maxCount);
      const docs = rows.map((r) => ({
        id: r.id,
        exists: true,
        ref: makeDocRef(colName, r.id),
        data: () => clone(r.data),
      }));
      return { docs, empty: docs.length === 0, size: docs.length };
    };

    return {
      __isQuery: true,
      where: (field: string, op: string, value: unknown) =>
        makeQuery(colName, [...filters, { field, op, value }], maxCount, sortSpec),
      orderBy: (field: string, dir: "asc" | "desc" = "asc") =>
        makeQuery(colName, filters, maxCount, { field, dir }),
      limit: (n: number) => makeQuery(colName, filters, n, sortSpec),
      get: run,
    };
  };

  const fakeCollection = (colName: string) => ({
    doc: (id?: string) =>
      makeDocRef(colName, id ?? `auto-${Math.random().toString(36).slice(2, 10)}`),
    where: (field: string, op: string, value: unknown) =>
      makeQuery(colName, [{ field, op, value }]),
    orderBy: (field: string, dir: "asc" | "desc" = "asc") =>
      makeQuery(colName, [], null, { field, dir }),
    limit: (n: number) => makeQuery(colName, [], n),
    get: () => makeQuery(colName).get(),
  });

  const fakeRunTransaction = async <T>(
    fn: (tx: unknown) => Promise<T>,
  ): Promise<T> => {
    let release!: () => void;
    const prev = txChain;
    txChain = new Promise<void>((res) => {
      release = res;
    });
    await prev;
    try {
      const ops: Array<() => void> = [];
      const tx = {
        get: async (target: { get: () => Promise<unknown> }) => target.get(),
        set: (
          ref: { path: string; id: string },
          data: DocData,
          opts?: { merge?: boolean },
        ) => {
          const [colName] = ref.path.split("/");
          ops.push(() => {
            checkSetFail(colName!);
            const col = ensureCol(colName!);
            if (opts?.merge && col.has(ref.id)) {
              col.set(ref.id, { ...clone(col.get(ref.id)!), ...clone(data) });
            } else {
              col.set(ref.id, clone(data));
            }
          });
        },
        update: (ref: { path: string; id: string }, patch: DocData) => {
          const [colName] = ref.path.split("/");
          ops.push(() => {
            const col = ensureCol(colName!);
            if (!col.has(ref.id)) {
              throw new Error(`No document to update: ${ref.path}`);
            }
            col.set(ref.id, { ...clone(col.get(ref.id)!), ...clone(patch) });
          });
        },
        delete: (ref: { path: string; id: string }) => {
          const [colName] = ref.path.split("/");
          ops.push(() => {
            ensureCol(colName!).delete(ref.id);
          });
        },
      };
      const result = await fn(tx);
      // Snapshot before applying so a mid-commit error rolls back cleanly
      const snapshot = new Map<string, Map<string, DocData>>();
      for (const [k, v] of collections.entries()) {
        snapshot.set(k, new Map(Array.from(v.entries()).map(([id, d]) => [id, clone(d)])));
      }
      try {
        for (const op of ops) op();
      } catch (err) {
        collections.clear();
        for (const [k, v] of snapshot.entries()) collections.set(k, v);
        throw err;
      }
      return result;
    } finally {
      release();
    }
  };

  (db as unknown as Record<string, unknown>).collection = fakeCollection;
  (db as unknown as Record<string, unknown>).getAll = async (
    ...refs: Array<{ path: string; id: string }>
  ) =>
    refs.map((ref) => {
      const [colName] = ref.path.split("/");
      return makeSnap(colName!, ref.id);
    });
  (db as unknown as Record<string, unknown>).runTransaction = fakeRunTransaction;
  (db as unknown as Record<string, unknown>).batch = () => {
    const ops: Array<() => void> = [];
    return {
      set: (ref: { path: string; id: string }, data: DocData, opts?: { merge?: boolean }) => {
        const [colName] = ref.path.split("/");
        ops.push(() => {
          const col = ensureCol(colName!);
          if (opts?.merge && col.has(ref.id)) {
            col.set(ref.id, { ...clone(col.get(ref.id)!), ...clone(data) });
          } else {
            col.set(ref.id, clone(data));
          }
        });
      },
      update: (ref: { path: string; id: string }, patch: DocData) => {
        const [colName] = ref.path.split("/");
        ops.push(() => {
          const col = ensureCol(colName!);
          if (col.has(ref.id)) col.set(ref.id, { ...clone(col.get(ref.id)!), ...clone(patch) });
        });
      },
      delete: (ref: { path: string; id: string }) => {
        const [colName] = ref.path.split("/");
        ops.push(() => ensureCol(colName!).delete(ref.id));
      },
      commit: async () => {
        for (const op of ops) op();
      },
    };
  };

  // Stub S3 client in memory for JSON blob operations
  const s3 = getS3Client() as unknown as {
    send: (cmd: { constructor: { name: string }; input?: Record<string, unknown> }) => Promise<unknown>;
  };
  s3.send = async (cmd) => {
    const name = cmd?.constructor?.name ?? "";
    const input = cmd?.input ?? {};
    const key = String(input.Key ?? "");
    if (name === "HeadBucketCommand" || name === "CreateBucketCommand" || name === "PutBucketCorsCommand") {
      return {};
    }
    if (name === "PutObjectCommand") {
      blobs.set(key, String(input.Body ?? ""));
      return {};
    }
    if (name === "GetObjectCommand") {
      if (!blobs.has(key)) {
        const err = new Error("NoSuchKey");
        (err as { name: string }).name = "NoSuchKey";
        throw err;
      }
      const text = blobs.get(key)!;
      return {
        Body: {
          transformToString: async () => text,
          [Symbol.asyncIterator]: () => Readable.from([text])[Symbol.asyncIterator](),
        },
      };
    }
    if (name === "DeleteObjectCommand") {
      blobs.delete(key);
      return {};
    }
    return {};
  };

  return {
    collections,
    blobs,
    seedDoc: (collection, id, data) => {
      ensureCol(collection).set(id, clone({ id, ...data }));
    },
    getDoc: (collection, id) => {
      const found = ensureCol(collection).get(id);
      return found ? clone(found) : undefined;
    },
    listDocs: (collection) =>
      Array.from(ensureCol(collection).values()).map((d) => clone(d)),
    setBlob: (key, value) => {
      blobs.set(key, JSON.stringify(value));
    },
    getBlob: <T = unknown>(key: string) => {
      const raw = blobs.get(key);
      return raw ? (JSON.parse(raw) as T) : undefined;
    },
    reset: () => {
      collections.clear();
      blobs.clear();
      setFailRule = null;
    },
    failOnSet: (collection, index) => {
      setFailRule = { collection, triggerAt: index, seen: 0 };
    },
  };
}
