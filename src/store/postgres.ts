/**
 * Postgres — and what speaks its protocol: CockroachDB, Neon, Supabase,
 * Amazon RDS / Aurora, Google Cloud SQL, Azure Database. The tables and queries
 * are store/sql.ts. Needs the `pg` driver, installed on first use (store/drivers.ts).
 *
 *   UNDERSTUDY_DB=postgres://user:password@host:5432/database
 */

import type * as Pg from 'pg';
import type { Adapter } from './adapter.js';
import { numbered, openSql, withoutCredentials, type Sql, type SqlDriver } from './sql.js';
import { driverModule } from './drivers.js';

export async function openPostgres(url: string, prefix: string): Promise<Adapter> {
  const pg = (await driverModule<{ default: typeof Pg }>('pg', 'a Postgres URL')).default;
  const pool = new pg.Pool({ connectionString: url.replace(/^postgresql:/, 'postgres:'), max: 5 });
  const on = (c: Pg.Pool | Pg.PoolClient): Sql => ({
    query: async (sql, params = []) => (await c.query(numbered(sql, (n) => `$${n}`), params)).rows,
  });

  const driver: SqlDriver = {
    describe: `Postgres ${withoutCredentials(url)}`,
    ...on(pool),
    lock: { suffix: 'FOR UPDATE' },
    quote: (t) => `"${t}"`,
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn(on(client));
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    async createTable(t) {
      // Two processes creating the same table at once: the loser's error is harmless.
      await pool.query(`CREATE TABLE IF NOT EXISTS "${t}" (id TEXT PRIMARY KEY, app TEXT, uniq TEXT UNIQUE, doc TEXT NOT NULL)`)
        .catch((err: { code?: string }) => { if (err.code !== '23505' && err.code !== '42P07') throw err; });
      await pool.query(`CREATE INDEX IF NOT EXISTS "${t}_app" ON "${t}" (app)`)
        .catch((err: { code?: string }) => { if (err.code !== '23505' && err.code !== '42P07') throw err; });
    },
    async dropTable(t) {
      await pool.query(`DROP TABLE IF EXISTS "${t}"`);
    },
    isUniqueViolation: (err) => (err as { code?: string }).code === '23505',
    async serverInfo() {
      const [row] = (await pool.query('SELECT version() AS v')).rows as { v: string }[];
      return row!.v.split(',')[0]!;
    },
    close: () => pool.end(),
  };
  return openSql(driver, prefix);
}
