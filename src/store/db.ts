/**
 * Which database Understudy keeps its memory in, and the calls everything else
 * makes on it. One setting, a URL whose scheme picks the database:
 *
 *   UNDERSTUDY_DB=mongodb+srv://…  or  mongodb://…    MongoDB, Atlas (and what speaks MongoDB's protocol)
 *   UNDERSTUDY_DB=postgres://user:pw@host/db          Postgres (CockroachDB, Neon, Supabase, RDS…)
 *   UNDERSTUDY_DB=mysql://…  or  mariadb://…          MySQL, MariaDB (PlanetScale, TiDB…)
 *   UNDERSTUDY_DB=sqlserver://…  or  mssql://…        SQL Server, Azure SQL
 *   UNDERSTUDY_DB=oracle://user:pw@host:1521/service  Oracle
 *   UNDERSTUDY_DB=sqlite  or  sqlite:<path>           a file (~/.understudy/understudy.db)
 *   UNDERSTUDY_DB=relate  or  relate:<path>.rl        a Relate file (~/.understudy/understudy.rl), worked on
 *                                                     through a SQLite copy — see store/relatedb.ts
 *
 * Nothing set is SQLite. MONGODB_URI, the old name, still works.
 * UNDERSTUDY_DB_NAME (or MONGODB_DB), `understudy` unless set, is the database
 * within a MongoDB server; in a SQL database it starts the table names
 * (`understudy_flows`), so Understudy can share a database with anything else.
 *
 * Every database holds the same documents (store/types.ts) and answers the same
 * queries: see store/adapter.ts for what one must do, and how to add another.
 */

import { join, resolve } from 'node:path';
import { HOME, expandHome } from './settings.js'; // also loads settings before anything reads them
import type { App, Flow, Page, Note, Finding, Run, EmbedderMeta, MigratedMeta } from './types.js';
import { SCHEMA, type Adapter, type Collection, type Document, type VectorIndexState } from './adapter.js';
import { embedderConfig } from './embed.js';
import { withIds } from '../core/step-ids.js';
import { withoutCredentials } from './sql.js';

export type { Collection, VectorIndexState };

/** Vector length when no model has ever been configured. */
const DEFAULT_DIMS = 1024;

/** Each database there is an adapter for, by the schemes of its URLs. */
const KINDS = {
  mongodb: { schemes: ['mongodb', 'mongodb+srv'], label: 'MongoDB' },
  postgres: { schemes: ['postgres', 'postgresql'], label: 'Postgres' },
  mysql: { schemes: ['mysql', 'mariadb'], label: 'MySQL/MariaDB' },
  mssql: { schemes: ['sqlserver', 'mssql'], label: 'SQL Server' },
  oracle: { schemes: ['oracle'], label: 'Oracle' },
  sqlite: { schemes: ['sqlite'], label: 'SQLite' },
  relate: { schemes: ['relate'], label: 'Relate' },
} as const;
export type DbKind = keyof typeof KINDS;

export interface DbChoice {
  kind: DbKind;
  /** The connection string, or the SQLite file. */
  target: string;
  name: string;
  /** Where the choice came from, for `understudy config`. */
  from: string;
}

/** The database the settings name, without connecting. */
export function dbChoice(env = process.env): DbChoice {
  const name = env.UNDERSTUDY_DB_NAME?.trim() || env.MONGODB_DB?.trim() || 'understudy';
  const url = env.UNDERSTUDY_DB?.trim() || env.MONGODB_URI?.trim();
  const from = env.UNDERSTUDY_DB?.trim() ? 'UNDERSTUDY_DB' : env.MONGODB_URI?.trim() ? 'MONGODB_URI' : 'the default';
  if (!url || url === 'sqlite' || url === 'sqlite:') return { kind: 'sqlite', target: join(HOME, 'understudy.db'), name, from };
  if (url.startsWith('sqlite:')) {
    const path = url.slice('sqlite:'.length).replace(/^\/\/(?=\/)/, ''); // sqlite:///abs and sqlite:/abs are the same file
    return { kind: 'sqlite', target: path === ':memory:' ? path : expandHome(path), name, from };
  }
  if (url === 'relate' || url === 'relate:') return { kind: 'relate', target: join(HOME, 'understudy.rl'), name, from };
  if (url.startsWith('relate:')) {
    const path = expandHome(url.slice('relate:'.length).replace(/^\/\/(?=\/)/, ''));
    if (!path.endsWith('.rl')) throw new Error(`${from}=relate:${path} — a Relate store is one file ending in .rl`);
    return { kind: 'relate', target: resolve(path), name, from };
  }
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url)?.[1]?.toLowerCase();
  const kind = (Object.keys(KINDS) as DbKind[]).find((k) => (KINDS[k].schemes as readonly string[]).includes(scheme ?? ''));
  if (kind) return { kind, target: url, name, from };
  throw new Error(
    `${from}=${scheme ? `${scheme}://…` : '…'} — Understudy has no adapter for ${scheme ? `"${scheme}"` : 'that'}. ` +
      `It knows ${Object.values(KINDS).map((k) => `${k.label} (${k.schemes.map((s) => `${s}:`).join(' ')})`).join(', ')}.`,
  );
}

/** Host only, never credentials — safe to print. */
export const describeMongoUri = (uri: string) => uri.replace(/^mongodb(\+srv)?:\/\/(?:[^@/]*@)?([^/?]+).*$/, 'mongodb$1://$2');

/** The chosen database in one line, without connecting — never credentials. */
export function describeChoice(c = dbChoice()): string {
  if (c.kind === 'sqlite') return `SQLite ${c.target} (tables ${c.name}_*)`;
  if (c.kind === 'relate') return `Relate ${c.target} (worked on through a SQLite copy in ${join(HOME, 'relate')})`;
  if (c.kind === 'mongodb') return `MongoDB ${describeMongoUri(c.target)} (database ${c.name})`;
  return `${KINDS[c.kind].label} ${withoutCredentials(c.target)} (tables ${c.name}_*)`;
}

let open: Promise<Adapter> | undefined;

/** The database, connected (once). Each adapter, and its driver, loads only when chosen. */
export function connect(): Promise<Adapter> {
  open ??= (async () => {
    const c = dbChoice();
    switch (c.kind) {
      case 'mongodb': return (await import('./mongo.js')).openMongo(c.target, c.name);
      case 'postgres': return (await import('./postgres.js')).openPostgres(c.target, c.name);
      case 'mysql': return (await import('./mysql.js')).openMysql(c.target, c.name);
      case 'mssql': return (await import('./mssql.js')).openMssql(c.target, c.name);
      case 'oracle': return (await import('./oracle.js')).openOracle(c.target, c.name);
      case 'sqlite': return (await import('./sqlite.js')).openSqlite(c.target, c.name);
      case 'relate': return (await import('./relatedb.js')).openRelate(c.target, c.name);
    }
  })().catch((err) => {
    open = undefined;
    throw err;
  });
  return open;
}

export async function close(): Promise<void> {
  const was = open;
  open = undefined;
  schema = undefined;
  await (await was?.catch(() => undefined))?.close();
}

/**
 * Write a store that keeps memory in two places (Relate) to its file now.
 * `force` / `reload` settle a Relate file that changed underneath its working
 * copy; they work without opening the store, which refuses until then.
 */
export async function flushStore(opts: { force?: boolean; reload?: boolean } = {}): Promise<string> {
  const c = dbChoice();
  if (c.kind === 'relate' && (opts.force || opts.reload)) return (await import('./relatedb.js')).maintain(c.target, c.name, opts);
  const d = await connect();
  return d.flush ? d.flush() : `nothing to flush: ${KINDS[c.kind].label} writes as it goes`;
}

/** Typed handles to the collections. */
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
 * The version of the data this build expects. Each migration below reads a
 * whole collection to find what to change, so a database is migrated once —
 * its version is kept in `meta` — not at every start. Add a migration, bump this.
 */
const DATA_VERSION = 1;

async function migrate(): Promise<void> {
  const meta = (await connect()).collection<MigratedMeta>('meta');
  if ((await meta.findOne({ _id: 'migrated' }))?.version === DATA_VERSION) return;
  // Flows saved before steps had ids get them — an edit or a flow built from parts names steps by id.
  const { flows } = await collections();
  for await (const f of flows.find({ 'steps.0': { $exists: true }, 'steps.id': { $exists: false } }, { projection: { steps: 1 } })) {
    await flows.updateOne({ _id: f._id }, { $set: { steps: withIds(f.steps) } });
  }
  // A variant's copy saved when it shared its flow's name gets its own.
  await (await import('../flows/variants.js')).nameOldCopies();
  // A flow that extended one other is now built on it, as its one part.
  await (await import('../flows/parts.js')).convertExtends();
  // A recording distilled when segments were copies is made into its segments.
  await (await import('../flows/distill.js')).distilledToParts();
  await meta.replaceOne({ _id: 'migrated' }, { version: DATA_VERSION, at: new Date() }, { upsert: true });
}

/** The schema this process has made sure of, and for which model. */
let schema: { model: string; done: Promise<void> } | undefined;

/**
 * Create anything missing, and refuse a model other than the one the database
 * was embedded with. Done once per process (and again if the model setting
 * changes): on MongoDB it is a dozen round trips. What exists is left alone,
 * and a vector index whose length no longer matches the model is updated in
 * place. `again`: after something changed the schema (reembed).
 */
export async function ensureSchema(again = false): Promise<void> {
  const cfg = embedderConfig();
  const model = cfg ? `${cfg.model}/${cfg.dims}` : '';
  if (again || schema?.model !== model) {
    const done = (async () => {
      const d = await connect();
      await d.ensureSchema(await checkEmbedder());
      await migrate();
    })();
    schema = { model, done };
    // A failure is tried again next time, not remembered.
    done.catch(() => { if (schema?.done === done) schema = undefined; });
  }
  return schema!.done;
}

export async function vectorIndexStates(): Promise<VectorIndexState[]> {
  return (await connect()).vectorIndexStates();
}

/** Wait until both vector indexes can be queried. A new MongoDB index takes ~20s locally; SQLite's are always ready. */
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

/** Nearest flows or notes to `vector` within one app, `score` 0–1 where 1 is identical. Never with their embedding. */
export async function vectorSearch<T extends Document>(
  collection: (typeof SCHEMA.vector)[number],
  app: string,
  vector: number[],
  opts: { limit?: number; kind?: string } = {},
): Promise<(T & { score: number })[]> {
  return (await connect()).vectorSearch<T>(collection, app, vector, { limit: opts.limit ?? 5, kind: opts.kind });
}

/** Delete everything stored. Tests use it. */
export async function dropAll(): Promise<void> {
  schema = undefined;
  await (await connect()).dropAll();
}
