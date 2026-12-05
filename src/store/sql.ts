/**
 * Understudy's memory in any SQL database: SQLite, Postgres, MySQL/MariaDB,
 * SQL Server, Oracle. Each gives this file a `SqlDriver` (how to connect, run a
 * statement, and its dialect); everything else is here, once.
 *
 * Each collection is a table of documents, named `<prefix>_<collection>`
 * (`understudy_flows`), so it can share a database with anything else:
 *
 *   id    the document's _id            doc   the document, as JSON
 *   app   its app, for most lookups      uniq  a hash of its unique key (null if none)
 *
 * The document keeps exactly the shape MongoDB stores (store/types.ts); ids and
 * dates travel as EJSON (`{"$oid": …}`, `{"$date": …}`). Queries narrow by id,
 * unique key or app in SQL, then match exactly in store/query.ts — an app holds hundreds of
 * documents, not millions. Vector search is cosine similarity over one app's
 * flows or notes, the same in every database.
 *
 * A write reads, changes and writes back in one transaction, holding the rows
 * it read, so two processes (the MCP server and the CLI) never lose each
 * other's changes.
 */

import { createHash } from 'node:crypto';
import { EJSON, ObjectId } from 'bson';
import { SCHEMA, type Adapter, type Collection, type Cursor, type Document, type FindOptions, type VectorIndexState } from './adapter.js';
import { applyUpdate, matches, nearest, project, seedFrom, sortBy } from './query.js';

type Doc = Record<string, unknown>;

/** Runs statements written with `?` placeholders. Rows come back with lower-case column names. */
export interface Sql {
  query(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>;
}

/** What a database must provide. */
export interface SqlDriver extends Sql {
  /** Where it is, without credentials. */
  readonly describe: string;
  /** Run `fn` in one transaction, on one connection. */
  transaction<R>(fn: (tx: Sql) => Promise<R>): Promise<R>;
  /** Create the table (columns above), an index on app and a unique index on uniq that allows any number of nulls — if missing. */
  createTable(table: string): Promise<void>;
  dropTable(table: string): Promise<void>;
  /** The table name as SQL, quoted. */
  quote(table: string): string;
  /** How a SELECT inside a write holds the rows it reads: `FOR UPDATE`, or SQL Server's table hint. */
  readonly lock: { hint?: string; suffix?: string };
  isUniqueViolation(err: unknown): boolean;
  serverInfo(): Promise<string>;
  close(): Promise<void>;
}

/** Dates and ids survive the trip through JSON as `{"$date": …}` and `{"$oid": …}`. */
const toJson = (doc: unknown) => EJSON.stringify(doc, { relaxed: true });
const fromJson = (text: string) => EJSON.parse(text, { relaxed: true }) as Doc;
const idKey = (id: unknown) => toJson(id);

class Duplicate extends Error {}

/** Table prefixes become identifiers: letters, digits and _ only. */
const PREFIX = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

export function openSql(driver: SqlDriver, prefix: string): Adapter {
  if (!PREFIX.test(prefix)) throw new Error(`database name "${prefix}" — for a SQL database it starts the table names: letters, digits and _, up to 40`);
  const ready = new Map<string, Promise<void>>();
  const used = new Set<string>(Object.keys(SCHEMA.unique));

  const tableOf = (name: string) => {
    if (!/^[a-z_]+$/.test(name)) throw new Error(`bad collection name: ${name}`);
    return `${prefix}_${name}`;
  };
  /** The table, created the first time this process uses it. */
  function table(name: string): Promise<string> {
    used.add(name);
    const t = tableOf(name);
    if (!ready.has(name)) ready.set(name, driver.createTable(t).catch((err) => { ready.delete(name); throw err; }));
    return ready.get(name)!.then(() => driver.quote(t));
  }

  function collection<T extends Document>(name: string): Collection<T> {
    const keys = SCHEMA.unique[name] ?? [];
    const keyOf = (d: Doc) => (keys.length ? JSON.stringify(keys.map((k) => k.map((f) => d[f] ?? null))) : null);
    const hash = (k: string) => createHash('sha256').update(k).digest('hex');
    const uniq = (d: Doc) => { const k = keyOf(d); return k && hash(k); };
    /**
     * The `uniq` of the one document a filter can match, when it gives every
     * field of the unique key a plain value — `{app, sig}`, a flow by
     * `{app, slug, variant: {$exists: false}}` — so it is read by its index
     * instead of loading the whole app. Undefined when it doesn't.
     */
    const pinned = (filter: Document): string | undefined => {
      if (keys.length !== 1) return undefined;
      const plain: Doc = {};
      for (const f of keys[0]!) {
        const v = filter[f];
        const absent = v === null || (typeof v === 'object' && v !== null && Object.keys(v).length === 1 && (v as Doc).$exists === false);
        if (absent) plain[f] = null;
        else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') plain[f] = v;
        else return undefined;
      }
      return uniq(plain) ?? undefined;
    };

    /** The documents a filter could match: narrowed by id, unique key or app in SQL, then matched exactly. `lock` holds them for a write. */
    async function load(sql: Sql, filter: Document, lock = false): Promise<Doc[]> {
      const t = await table(name);
      const from = `SELECT doc FROM ${t}${lock && driver.lock.hint ? ` ${driver.lock.hint}` : ''}`;
      const end = lock && driver.lock.suffix ? ` ${driver.lock.suffix}` : '';
      const id = filter._id;
      const key = pinned(filter);
      const rows = id instanceof ObjectId || typeof id === 'string'
        ? await sql.query(`${from} WHERE id = ?${end}`, [idKey(id)])
        : key
          ? await sql.query(`${from} WHERE uniq = ?${end}`, [key])
          : typeof filter.app === 'string' && filter.app
            ? await sql.query(`${from} WHERE app = ?${end}`, [filter.app])
            : await sql.query(`${from}${end}`);
      return rows.map((r) => fromJson(String(r.doc))).filter((d) => matches(d, filter));
    }

    async function write(sql: Sql, d: Doc, insert: boolean): Promise<void> {
      const t = await table(name);
      const params = [typeof d.app === 'string' && d.app ? d.app : null, uniq(d), toJson(d), idKey(d._id)];
      try {
        if (insert) await sql.query(`INSERT INTO ${t} (app, uniq, doc, id) VALUES (?, ?, ?, ?)`, params);
        else await sql.query(`UPDATE ${t} SET app = ?, uniq = ?, doc = ? WHERE id = ?`, params);
      } catch (err) {
        if (driver.isUniqueViolation(err)) throw new Duplicate(`duplicate key in ${name}: ${keyOf(d) ?? idKey(d._id)} already exists`);
        throw err;
      }
    }

    async function insert(sql: Sql, doc: Doc): Promise<ObjectId> {
      const d = structuredClone(doc);
      d._id ??= new ObjectId();
      await write(sql, d, true);
      doc._id = d._id; // MongoDB's insertOne gives the document its _id; callers rely on it.
      return d._id as ObjectId;
    }

    async function updateWhere(sql: Sql, filter: Document, update: Document, opts: { upsert?: boolean | undefined; many?: boolean }) {
      const found = await load(sql, filter, true);
      const hit = opts.many ? found : found.slice(0, 1);
      for (const d of hit) {
        applyUpdate(d, update);
        await write(sql, d, false);
      }
      if (!hit.length && opts.upsert) {
        const d = seedFrom(filter);
        applyUpdate(d, update, true);
        await insert(sql, d);
      }
      return { matchedCount: hit.length };
    }

    /**
     * A write, as one transaction. Two processes upserting the same new
     * document both find nothing and both insert; the second hits the unique
     * key, and is run again — now it finds the first one's and updates it.
     */
    async function writing<R>(fn: (tx: Sql) => Promise<R>, retry = false): Promise<R> {
      try {
        return await driver.transaction(fn);
      } catch (err) {
        if (retry && err instanceof Duplicate) return driver.transaction(fn);
        throw err;
      }
    }

    function cursor(filter: Document, options: FindOptions = {}): Cursor<T & { _id: ObjectId }> {
      let sort = options.sort;
      let limit = options.limit;
      const run = async () => {
        let docs = sortBy(await load(driver, filter), sort);
        if (limit) docs = docs.slice(0, limit);
        return docs.map((d) => project(d, options.projection)) as unknown as (T & { _id: ObjectId })[];
      };
      const c: Cursor<T & { _id: ObjectId }> = {
        sort(by) { sort = by; return c; },
        limit(n) { limit = n; return c; },
        toArray: run,
        next: async () => (await run())[0] ?? null,
        async *[Symbol.asyncIterator]() { yield* await run(); },
      };
      return c;
    }

    return {
      find: (filter, options) => cursor(filter as Document, options) as never,
      findOne: async (filter, options) => (await cursor(filter as Document, { ...options, limit: 1 }).next()) as never,
      insertOne: async (doc) => ({ insertedId: await writing((tx) => insert(tx, doc as Doc)) }),
      insertMany: async (docs) => writing(async (tx) => { for (const d of docs) await insert(tx, d as Doc); }),
      updateOne: async (filter, update, options) =>
        writing((tx) => updateWhere(tx, filter as Document, update as Document, { upsert: options?.upsert }), options?.upsert),
      updateMany: async (filter, update) => writing((tx) => updateWhere(tx, filter as Document, update as Document, { many: true })),
      replaceOne: async (filter, replacement, options) => writing(async (tx) => {
        const [old] = await load(tx, filter as Document, true);
        if (old) {
          await write(tx, { ...structuredClone(replacement as Doc), _id: old._id }, false);
          return { matchedCount: 1 };
        }
        if (options?.upsert) {
          const id = (filter as Document)._id;
          const plainId = id !== undefined && (id instanceof ObjectId || typeof id !== 'object');
          await insert(tx, { ...structuredClone(replacement as Doc), ...(plainId ? { _id: id } : {}) });
        }
        return { matchedCount: 0 };
      }, options?.upsert),
      deleteOne: async (filter) => writing(async (tx) => {
        const [d] = await load(tx, filter as Document, true);
        if (!d) return { deletedCount: 0 };
        await tx.query(`DELETE FROM ${await table(name)} WHERE id = ?`, [idKey(d._id)]);
        return { deletedCount: 1 };
      }),
      countDocuments: async (filter, options) => {
        const n = (await load(driver, filter as Document)).length;
        return options?.limit ? Math.min(n, options.limit) : n;
      },
      distinct: async (field) => {
        const out: unknown[] = [];
        for (const d of await load(driver, {})) {
          const v = d[field];
          for (const x of Array.isArray(v) ? v : [v]) if (x !== undefined && !out.includes(x)) out.push(x);
        }
        return out;
      },
      bulkWrite: async (ops) => writing(async (tx) => {
        for (const { updateOne: u } of ops) await updateWhere(tx, u.filter as Document, u.update as Document, { upsert: u.upsert });
        return { ok: 1 };
      }, ops.some((o) => o.updateOne.upsert)),
    };
  }

  const handles = new Map<string, Collection<Document>>();
  const get = <T extends Document>(name: string): Collection<T> => {
    if (!handles.has(name)) handles.set(name, collection<Document>(name));
    return handles.get(name) as unknown as Collection<T>;
  };

  return {
    describe: driver.describe,
    collection: get,
    async ensureSchema() {
      for (const name of Object.keys(SCHEMA.unique)) await table(name);
    },
    async vectorSearch<T extends Document>(name: string, app: string, vector: number[], opts: { limit: number; kind?: string | undefined }) {
      const docs = await get<Doc>(name).find({ app, ...(opts.kind ? { kind: opts.kind } : {}) }).toArray();
      return nearest(docs as Doc[], vector, opts.limit) as unknown as (T & { score: number })[];
    },
    async vectorIndexStates(): Promise<VectorIndexState[]> {
      return SCHEMA.vector.map((collection) => ({ collection, status: 'READY (searched in memory)', queryable: true }));
    },
    serverInfo: () => driver.serverInfo(),
    /** Only this prefix's tables: the database may hold other things. */
    async dropAll() {
      for (const name of used) await driver.dropTable(tableOf(name));
      ready.clear();
    },
    close: () => driver.close(),
  };
}

/** `?` placeholders → `$1, $2…` (Postgres), `:1, :2…` (Oracle) or `@p1, @p2…` (SQL Server). Statements here never hold a literal `?`. */
export const numbered = (sql: string, mark: (n: number) => string) => {
  let n = 0;
  return sql.replace(/\?/g, () => mark(++n));
};

/** A connection URL with the user and password taken out, for messages. */
export const withoutCredentials = (url: string) => url.replace(/\/\/[^@/]*@/, '//').replace(/\?.*$/, '');
