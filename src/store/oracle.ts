/**
 * Oracle Database (and Autonomous Database). The tables and queries are
 * store/sql.ts. Needs the `oracledb` driver, installed on first use (store/drivers.ts);
 * it connects directly (thin mode), without Oracle's client libraries.
 *
 *   UNDERSTUDY_DB=oracle://user:password@host:1521/service
 */

import type * as OracleDb from 'oracledb';
import type { Adapter } from './adapter.js';
import { numbered, openSql, withoutCredentials, type Sql, type SqlDriver } from './sql.js';
import { driverModule } from './drivers.js';

export async function openOracle(url: string, prefix: string): Promise<Adapter> {
  const oracledb = (await driverModule<{ default: typeof OracleDb }>('oracledb', 'an Oracle URL')).default;
  const u = new URL(url.replace(/^oracle:/, 'http:'));
  const pool = await oracledb.createPool({
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    connectString: `${u.hostname}:${u.port || 1521}${u.pathname}`,
    poolMax: 5,
  });

  const on = (conn: OracleDb.Connection, autoCommit: boolean): Sql => ({
    query: async (sql, params = []) => {
      // Documents are CLOBs: bound as one, read back as text.
      const binds = params.map((p) => (typeof p === 'string' && p.length > 2000 ? { val: p, type: oracledb.DB_TYPE_CLOB } : p));
      const r = await conn.execute(numbered(sql, (n) => `:${n}`), binds, {
        outFormat: oracledb.OUT_FORMAT_OBJECT, autoCommit, fetchTypeHandler: (m) => (m.dbType === oracledb.DB_TYPE_CLOB ? { type: oracledb.STRING } : undefined),
      });
      return ((r.rows ?? []) as Record<string, unknown>[]).map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toLowerCase(), v])));
    },
  });
  /** One statement on its own connection, committed. */
  async function once<R>(fn: (conn: OracleDb.Connection) => Promise<R>): Promise<R> {
    const conn = await pool.getConnection();
    try { return await fn(conn); } finally { await conn.close(); }
  }
  const ignore = (codes: number[]) => (err: { errorNum?: number }) => { if (!codes.includes(err.errorNum ?? 0)) throw err; };

  const driver: SqlDriver = {
    describe: `Oracle ${withoutCredentials(url)}`,
    query: (sql, params) => once((c) => on(c, true).query(sql, params)),
    lock: { suffix: 'FOR UPDATE' },
    quote: (t) => `"${t}"`,
    async transaction(fn) {
      return once(async (conn) => {
        try {
          const out = await fn(on(conn, false));
          await conn.commit();
          return out;
        } catch (err) {
          await conn.rollback().catch(() => {});
          throw err;
        }
      });
    },
    async createTable(t) {
      await once(async (c) => {
        // ORA-00955: it exists already. Oracle's unique indexes leave nulls out, so any number may be null.
        await c.execute(`CREATE TABLE "${t}" (id VARCHAR2(200) PRIMARY KEY, app VARCHAR2(200), uniq CHAR(64) UNIQUE, doc CLOB NOT NULL)`).catch(ignore([955]));
        await c.execute(`CREATE INDEX "${t}_app" ON "${t}" (app)`).catch(ignore([955, 1408]));
      });
    },
    async dropTable(t) {
      await once((c) => c.execute(`DROP TABLE "${t}" PURGE`)).catch(ignore([942]));
    },
    isUniqueViolation: (err) => (err as { errorNum?: number }).errorNum === 1,
    async serverInfo() {
      return once(async (c) => `Oracle ${c.oracleServerVersionString}`);
    },
    close: () => pool.close(0),
  };
  return openSql(driver, prefix);
}
