/**
 * Connecting to MongoDB, and making sure every collection and index exists.
 *
 * One setting: MONGODB_URI. Local Community Edition and Atlas use the same
 * driver and the same queries, so switching between them is only a change of
 * connection string. MONGODB_DB picks the database name (default `understudy`).
 */

import './settings.js'; // loads settings before anything reads them
import { MongoClient, type Db, type Collection, type Document } from 'mongodb';
import type { App, Flow, Page, Note, Finding, Run, EmbedderMeta } from './types.js';
import { embedderConfig } from './embed.js';
import { withIds } from '../core/step-ids.js';

/** Vector length when no model has ever been configured. */
const DEFAULT_DIMS = 1024;

let client: MongoClient | undefined;
let db: Db | undefined;

export function mongoUri(): string {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error(
      'MONGODB_URI is not set. Run: understudy config set MONGODB_URI="…" ' +
        '(or set it in the env block of your MCP config) — e.g. ' +
        'mongodb://localhost:27017/?directConnection=true for local Community, ' +
        'or your Atlas mongodb+srv://… string.',
    );
  }
  return uri;
}

/** Host only, never credentials — safe to print. */
export function describeUri(uri = mongoUri()): string {
  return uri.replace(/^mongodb(\+srv)?:\/\/(?:[^@/]*@)?([^/?]+).*$/, 'mongodb$1://$2');
}

export async function connect(): Promise<Db> {
  if (db) return db;
  client = new MongoClient(mongoUri(), { serverSelectionTimeoutMS: 8000 });
  await client.connect();
  db = client.db(process.env.MONGODB_DB ?? 'understudy');
  return db;
}

export async function close(): Promise<void> {
  await client?.close();
  client = undefined;
  db = undefined;
}

/** Typed handles to the six collections. */
export async function collections() {
  const d = await connect();
  return {
    apps: d.collection<App>('apps'),
    flows: d.collection<Flow>('flows'),
    pages: d.collection<Page>('pages'),
    notes: d.collection<Note>('notes'),
    findings: d.collection<Finding>('findings'),
    runs: d.collection<Run>('runs'),
    meta: d.collection<EmbedderMeta>('meta'),
  };
}

/** Ordinary indexes: the lookups every command does. */
const INDEXES: Record<string, { key: Document; unique?: boolean }[]> = {
  apps: [{ key: { slug: 1 }, unique: true }],
  // A variant is its own flow under the same name. A main flow has no `variant`,
  // which the index treats as null: one main flow per name, and one per variant.
  flows: [{ key: { app: 1, slug: 1, variant: 1 }, unique: true }],
  pages: [{ key: { app: 1, sig: 1 }, unique: true }],
  notes: [{ key: { app: 1, kind: 1 } }],
  findings: [{ key: { app: 1, fingerprint: 1 }, unique: true }, { key: { app: 1, status: 1 } }],
  runs: [{ key: { app: 1, startedAt: -1 } }],
};

/**
 * Vector indexes: flows and notes are what recall searches. `app` and `kind`
 * are filter fields so a search never crosses apps. The free Atlas tier allows
 * three search indexes per cluster; these are two.
 */
export const VECTOR_INDEX = 'embedding';
const VECTOR_COLLECTIONS = ['flows', 'notes'] as const;

/** What listSearchIndexes returns. The driver types it as just `{ name }`. */
interface SearchIndexInfo {
  name: string;
  status?: string;
  queryable?: boolean;
  latestDefinition?: Document;
}

async function vectorIndexInfo(coll: Collection<Document>): Promise<SearchIndexInfo | undefined> {
  return (await coll.listSearchIndexes(VECTOR_INDEX).toArray())[0] as SearchIndexInfo | undefined;
}

function vectorDefinition(dims: number) {
  return {
    fields: [
      { type: 'vector', path: 'embedding', numDimensions: dims, similarity: 'cosine' },
      { type: 'filter', path: 'app' },
      { type: 'filter', path: 'kind' },
    ],
  };
}

/**
 * One embedding model per database. The first time a model is configured it is
 * recorded; after that, a different configured model stops everything with a clear
 * message instead of silently mixing two incomparable kinds of vector.
 * Returns the vector length the indexes should use.
 */
export async function checkEmbedder(): Promise<number> {
  const { meta } = await collections();
  const cfg = embedderConfig();
  const stored = await meta.findOne({ _id: 'embedder' });

  if (!cfg) return stored?.dims ?? DEFAULT_DIMS; // no model: name matching only
  if (!stored) {
    await meta.insertOne({ _id: 'embedder', model: cfg.model, dims: cfg.dims, setAt: new Date() });
    return cfg.dims;
  }
  if (stored.model !== cfg.model || stored.dims !== cfg.dims) {
    throw new Error(
      `this database was embedded with ${stored.model} (${stored.dims} numbers per vector), ` +
        `but .env says ${cfg.model} (${cfg.dims}). Vectors from different models can't be compared. ` +
        `Either set EMBED_MODEL back, or run \`understudy reembed\` to rebuild everything with the new model.`,
    );
  }
  return cfg.dims;
}

/**
 * Create anything missing. Safe to call on every start: existing collections
 * and indexes are left alone, and a vector index whose length no longer
 * matches the model is updated in place.
 */
export async function ensureSchema(): Promise<void> {
  const d = await connect();
  const dims = await checkEmbedder();
  const existing = new Set((await d.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));

  // Before variants, a name was unique per app on its own; that index would
  // refuse a variant of an existing flow.
  if (existing.has('flows') && await d.collection('flows').indexExists('app_1_slug_1')) {
    await d.collection('flows').dropIndex('app_1_slug_1');
  }

  for (const [name, indexes] of Object.entries(INDEXES)) {
    // A search index can only be created on a collection that exists.
    if (!existing.has(name)) await d.createCollection(name);
    for (const ix of indexes) {
      await d.collection(name).createIndex(ix.key, ix.unique ? { unique: true } : {});
    }
  }

  // Flows saved before steps had ids get them, once — an edit or an extending flow names steps by id.
  const flows = d.collection<Flow>('flows');
  for await (const f of flows.find({ 'steps.0': { $exists: true }, 'steps.id': { $exists: false } }, { projection: { steps: 1 } })) {
    await flows.updateOne({ _id: f._id }, { $set: { steps: withIds(f.steps) } });
  }

  for (const name of VECTOR_COLLECTIONS) {
    const coll = d.collection(name);
    const current = await vectorIndexInfo(coll);
    const wanted = vectorDefinition(dims);
    if (!current) {
      await coll.createSearchIndex({ name: VECTOR_INDEX, type: 'vectorSearch', definition: wanted });
    } else if (JSON.stringify(current.latestDefinition) !== JSON.stringify(wanted)) {
      await coll.updateSearchIndex(VECTOR_INDEX, wanted);
    }
  }
}

export interface VectorIndexState {
  collection: string;
  status: string;
  queryable: boolean;
}

export async function vectorIndexStates(): Promise<VectorIndexState[]> {
  const d = await connect();
  const out: VectorIndexState[] = [];
  for (const name of VECTOR_COLLECTIONS) {
    const ix = await vectorIndexInfo(d.collection(name));
    out.push({ collection: name, status: ix?.status ?? 'MISSING', queryable: ix?.queryable === true });
  }
  return out;
}

/** Wait until both vector indexes can be queried. A new index takes ~20s locally. */
export async function waitForVectorIndexes(timeoutMs = 120_000): Promise<VectorIndexState[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const states = await vectorIndexStates();
    if (states.every((s) => s.queryable)) return states;
    if (Date.now() > deadline) {
      const stuck = states.filter((s) => !s.queryable).map((s) => `${s.collection}=${s.status}`);
      throw new Error(`vector indexes not ready after ${timeoutMs / 1000}s: ${stuck.join(', ')}`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/**
 * Nearest documents to `vector` within one app. `score` is cosine similarity
 * rescaled by MongoDB to 0–1, where 1 is identical.
 */
export async function vectorSearch<T extends Document>(
  coll: Collection<T>,
  app: string,
  vector: number[],
  opts: { limit?: number; kind?: string } = {},
): Promise<(T & { score: number })[]> {
  const limit = opts.limit ?? 5;
  const filter: Document = { app };
  if (opts.kind) filter.kind = opts.kind;
  return coll
    .aggregate<T & { score: number }>([
      {
        $vectorSearch: {
          index: VECTOR_INDEX,
          path: 'embedding',
          queryVector: vector,
          numCandidates: Math.max(limit * 20, 100),
          limit,
          filter,
        },
      },
      { $set: { score: { $meta: 'vectorSearchScore' } } },
      { $project: { embedding: 0 } },
    ])
    .toArray();
}
