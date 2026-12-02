/**
 * SQLite: memory in one file, nothing to install or run. Node's built-in
 * `node:sqlite` (Node 22.13 or newer). The tables and queries are store/sql.ts.
 *
 * One connection per process. Its transactions take turns (a second waits for
 * the first), and BEGIN IMMEDIATE takes the file's write lock, so the MCP
 * server and the CLI can share a file; a busy file is waited for.
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Adapter } from './adapter.js';
import { openSql, type Sql, type SqlDriver } from './sql.js';

/** `node:sqlite` warns that it is experimental on first load; that is ours to know, not the user's. */
async function loadSqlite(): Promise<typeof DatabaseSync> {
  const warn = process.emitWarning;
  process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
    if (!String(typeof w === 'string' ? w : w.message).includes('SQLite')) (warn as (...a: unknown[]) => void).call(process, w, ...rest);
  }) as typeof process.emitWarning;
  try {
    return (await import('node:sqlite')).DatabaseSync;
  } finally {
    process.emitWarning = warn;
  }
}

export async function openSqlite(path: string, prefix: string): Promise<Adapter> {
  const Database = await loadSqlite();
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 10000;');

  const run: Sql['query'] = async (sql, params = []) => {
    const st = db.prepare(sql);
    return /^\s*select/i.test(sql) ? (st.all(...(params as SQLInputValue[])) as Record<string, unknown>[]) : (st.run(...(params as SQLInputValue[])), []);
  };
  let turn: Promise<unknown> = Promise.resolve();

  const driver: SqlDriver = {
    describe: `SQLite ${path}`,
    query: run,
    lock: {},
    quote: (t) => `"${t}"`,
    transaction<R>(fn: (tx: Sql) => Promise<R>): Promise<R> {
      const mine = turn.then(async () => {
        db.exec('BEGIN IMMEDIATE');
        try {
          const out = await fn({ query: run });
          db.exec('COMMIT');
          return out;
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      });
      turn = mine.catch(() => {});
      return mine;
    },
    async createTable(t) {
      db.exec(`CREATE TABLE IF NOT EXISTS "${t}" (id TEXT PRIMARY KEY, app TEXT, uniq TEXT UNIQUE, doc TEXT NOT NULL);
               CREATE INDEX IF NOT EXISTS "${t}_app" ON "${t}" (app);`);
    },
    async dropTable(t) {
      db.exec(`DROP TABLE IF EXISTS "${t}"`);
    },
    isUniqueViolation: (err) => /UNIQUE constraint/.test(String((err as Error).message)),
    async serverInfo() {
      const { v } = db.prepare('SELECT sqlite_version() AS v').get() as { v: string };
      return `SQLite ${v} (built into Node ${process.versions.node})`;
    },
    async close() {
      db.close();
    },
  };
  return openSql(driver, prefix);
}
