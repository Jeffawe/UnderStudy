/**
 * What a database must do to hold Understudy's memory — the contract every
 * adapter (MongoDB, SQLite, …) meets.
 *
 * Understudy stores documents: an app, a flow with its steps inside, a run.
 * Every adapter keeps them in that shape and answers the same small set of
 * MongoDB-style queries and updates, so nothing outside `store/` knows which
 * database it is talking to. The queries it may use are listed in
 * store/query.ts: an adapter that can't run them natively runs them there,
 * over the documents it loads.
 *
 * Adding a database: a SQL one needs only a `SqlDriver` (store/sql.ts; see
 * postgres.ts), anything else an `Adapter`. Give it a scheme in db.ts, and run
 * the test suite against it (`UNDERSTUDY_DB=<url> npm test`, or
 * scripts/test-databases.sh).
 */

import type { Document, Filter, ObjectId, OptionalUnlessRequiredId, UpdateFilter, WithId, WithoutId } from 'mongodb';

export type { Document, Filter, UpdateFilter, WithId };

/** Which collections there are, which fields must be unique together, and which are searched by meaning. */
export const SCHEMA = {
  /** Each collection, and its unique keys (a missing field counts as null, so one main flow per name). */
  unique: {
    apps: [['slug']],
    flows: [['app', 'slug', 'variant']],
    pages: [['app', 'sig']],
    notes: [],
    findings: [['app', 'fingerprint']],
    runs: [],
    meta: [],
  } as Record<string, string[][]>,
  /** Lookups worth an index, beyond the unique keys. */
  indexes: {
    notes: [{ app: 1, kind: 1 }],
    findings: [{ app: 1, status: 1 }],
    runs: [{ app: 1, startedAt: -1 }],
  } as Record<string, Record<string, 1 | -1>[]>,
  /** Searched by meaning: their `embedding`, filtered by `app` and `kind`. */
  vector: ['flows', 'notes'],
} as const;

export interface FindOptions {
  projection?: Record<string, 0 | 1>;
  sort?: Record<string, 1 | -1>;
  limit?: number;
}

export interface Cursor<T> {
  sort(by: Record<string, 1 | -1>): Cursor<T>;
  limit(n: number): Cursor<T>;
  toArray(): Promise<T[]>;
  next(): Promise<T | null>;
  [Symbol.asyncIterator](): AsyncIterator<T>;
}

export type UpdateOne<T> = { updateOne: { filter: Filter<T>; update: UpdateFilter<T>; upsert?: boolean } };

/** One collection: the MongoDB driver's own calls, only those Understudy makes. */
export interface Collection<T extends Document> {
  find(filter: Filter<T>, options?: FindOptions): Cursor<WithId<T>>;
  findOne(filter: Filter<T>, options?: FindOptions): Promise<WithId<T> | null>;
  insertOne(doc: OptionalUnlessRequiredId<T>): Promise<{ insertedId: ObjectId }>;
  insertMany(docs: OptionalUnlessRequiredId<T>[]): Promise<unknown>;
  updateOne(filter: Filter<T>, update: UpdateFilter<T>, options?: { upsert?: boolean }): Promise<{ matchedCount: number }>;
  updateMany(filter: Filter<T>, update: UpdateFilter<T>): Promise<{ matchedCount: number }>;
  replaceOne(filter: Filter<T>, doc: WithoutId<T>, options?: { upsert?: boolean }): Promise<{ matchedCount: number }>;
  deleteOne(filter: Filter<T>): Promise<{ deletedCount: number }>;
  countDocuments(filter: Filter<T>, options?: { limit?: number }): Promise<number>;
  distinct(field: string): Promise<unknown[]>;
  bulkWrite(ops: UpdateOne<T>[]): Promise<unknown>;
}

export interface VectorIndexState {
  collection: string;
  status: string;
  queryable: boolean;
}

/** One database, open. */
export interface Adapter {
  /** e.g. "MongoDB mongodb+srv://cluster0.example.net (database understudy)" — never credentials. */
  readonly describe: string;
  collection<T extends Document>(name: string): Collection<T>;
  /** Create whatever is missing: collections, indexes, vector indexes of `dims` numbers. Safe on every start. */
  ensureSchema(dims: number): Promise<void>;
  /** Nearest documents within one app, `score` 0–1 (1 = same direction: (1 + cosine) / 2), without their embedding. */
  vectorSearch<T extends Document>(collection: string, app: string, vector: number[], opts: { limit: number; kind?: string | undefined }): Promise<(T & { score: number })[]>;
  /** Whether each vector collection can be searched yet. */
  vectorIndexStates(): Promise<VectorIndexState[]>;
  /** The server and its version, for `understudy doctor`. */
  serverInfo(): Promise<string>;
  /** Delete everything Understudy stored here. Tests use it. */
  dropAll(): Promise<void>;
  /** A store that keeps memory in two places (Relate: a working copy and its file) writes the file now. Others have none. */
  flush?(): Promise<string>;
  close(): Promise<void>;
}
