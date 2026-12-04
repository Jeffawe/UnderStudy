/**
 * The MongoDB adapter: local Community Edition (mongod + mongot) or Atlas, the
 * same driver and the same queries — switching between them is a change of
 * connection string. Queries run in MongoDB itself; vector search is Atlas
 * Vector Search, through the `$vectorSearch` stage.
 */

import type { Collection as MongoCollection, Document } from 'mongodb';
import { SCHEMA, type Adapter, type Collection, type VectorIndexState } from './adapter.js';
import { describeMongoUri } from './db.js';
import { driverModule } from './drivers.js';

export const VECTOR_INDEX = 'embedding';

/** What listSearchIndexes returns. The driver types it as just `{ name }`. */
interface SearchIndexInfo {
  name: string;
  status?: string;
  queryable?: boolean;
  latestDefinition?: Document;
}

async function vectorIndexInfo(coll: MongoCollection<Document>): Promise<SearchIndexInfo | undefined> {
  return (await coll.listSearchIndexes(VECTOR_INDEX).toArray())[0] as SearchIndexInfo | undefined;
}

/** `app` and `kind` are filter fields so a search never crosses apps. The free Atlas tier allows three search indexes per cluster; these are two. */
function vectorDefinition(dims: number) {
  return {
    fields: [
      { type: 'vector', path: 'embedding', numDimensions: dims, similarity: 'cosine' },
      { type: 'filter', path: 'app' },
      { type: 'filter', path: 'kind' },
    ],
  };
}

export async function openMongo(uri: string, dbName: string): Promise<Adapter> {
  // The driver isn't installed with Understudy: it is fetched the first time MongoDB is the database.
  const { MongoClient } = await driverModule<typeof import('mongodb')>('mongodb', 'a MongoDB database');
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
  await client.connect();
  const db = client.db(dbName);

  return {
    describe: `MongoDB ${describeMongoUri(uri)} (database ${dbName})`,
    collection: <T extends Document>(name: string) => db.collection<T>(name) as unknown as Collection<T>,

    async ensureSchema(dims) {
      const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));

      // Before variants, a name was unique per app on its own; that index would refuse a variant of an existing flow.
      if (existing.has('flows') && await db.collection('flows').indexExists('app_1_slug_1')) {
        await db.collection('flows').dropIndex('app_1_slug_1');
      }

      for (const name of Object.keys(SCHEMA.unique)) {
        // A search index can only be created on a collection that exists.
        if (!existing.has(name)) await db.createCollection(name);
        for (const fields of SCHEMA.unique[name]!) {
          await db.collection(name).createIndex(Object.fromEntries(fields.map((f) => [f, 1])), { unique: true });
        }
        for (const key of SCHEMA.indexes[name] ?? []) await db.collection(name).createIndex(key);
      }

      for (const name of SCHEMA.vector) {
        const coll = db.collection(name);
        const current = await vectorIndexInfo(coll);
        const wanted = vectorDefinition(dims);
        if (!current) {
          await coll.createSearchIndex({ name: VECTOR_INDEX, type: 'vectorSearch', definition: wanted });
        } else if (JSON.stringify(current.latestDefinition) !== JSON.stringify(wanted)) {
          await coll.updateSearchIndex(VECTOR_INDEX, wanted);
        }
      }
    },

    async vectorSearch<T extends Document>(name: string, app: string, vector: number[], opts: { limit: number; kind?: string | undefined }) {
      const filter: Document = { app };
      if (opts.kind) filter.kind = opts.kind;
      return db.collection(name)
        .aggregate<T & { score: number }>([
          {
            $vectorSearch: {
              index: VECTOR_INDEX,
              path: 'embedding',
              queryVector: vector,
              numCandidates: Math.max(opts.limit * 20, 100),
              limit: opts.limit,
              filter,
            },
          },
          // MongoDB rescales cosine to 0–1: (1 + cosine) / 2.
          { $set: { score: { $meta: 'vectorSearchScore' } } },
          { $project: { embedding: 0 } },
        ])
        .toArray();
    },

    async vectorIndexStates(): Promise<VectorIndexState[]> {
      const out: VectorIndexState[] = [];
      for (const name of SCHEMA.vector) {
        const ix = await vectorIndexInfo(db.collection(name));
        out.push({ collection: name, status: ix?.status ?? 'MISSING', queryable: ix?.queryable === true });
      }
      return out;
    },

    async serverInfo() {
      return `MongoDB ${(await db.admin().serverInfo()).version}`;
    },

    /** Each collection dropped, not the database: an Atlas user with the ordinary read/write role may not drop a database. */
    async dropAll() {
      for (const c of await db.listCollections({}, { nameOnly: true }).toArray()) await db.collection(c.name).drop();
    },

    async close() {
      await client.close();
    },
  };
}
