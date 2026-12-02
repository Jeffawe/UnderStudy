/**
 * MySQL and MariaDB — and what speaks their protocol: PlanetScale, TiDB,
 * Amazon RDS / Aurora MySQL, Google Cloud SQL, Azure Database. The tables and
 * queries are store/sql.ts. Needs the `mysql2` driver, installed on first
 * use (store/drivers.ts).
 *
 *   UNDERSTUDY_DB=mysql://user:password@host:3306/database
 *   UNDERSTUDY_DB=mariadb://user:password@host:3306/database
 */

import type * as MySql from 'mysql2/promise';
import type { Adapter } from './adapter.js';
import { openSql, withoutCredentials, type Sql, type SqlDriver } from './sql.js';
import { driverModule } from './drivers.js';

export async function openMysql(url: string, prefix: string): Promise<Adapter> {
  const mysql = (await driverModule<{ default: typeof MySql }>('mysql2/promise', 'a MySQL or MariaDB URL')).default;
  const pool = mysql.createPool({ uri: url.replace(/^mariadb:/, 'mysql:'), connectionLimit: 5, charset: 'utf8mb4' });
  const on = (c: MySql.Pool | MySql.PoolConnection): Sql => ({
    query: async (sql, params = []) => {
      const [rows] = await c.query(sql, params);
      return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
    },
  });

  const driver: SqlDriver = {
    describe: `${url.startsWith('mariadb:') ? 'MariaDB' : 'MySQL'} ${withoutCredentials(url)}`,
    ...on(pool),
    lock: { suffix: 'FOR UPDATE' },
    quote: (t) => `\`${t}\``,
    async transaction(fn) {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        const out = await fn(on(conn));
        await conn.commit();
        return out;
      } catch (err) {
        await conn.rollback().catch(() => {});
        throw err;
      } finally {
        conn.release();
      }
    },
    async createTable(t) {
      // Binary collation: ids and apps compare exactly, as everywhere else.
      await pool.query(`CREATE TABLE IF NOT EXISTS \`${t}\` (
        id VARCHAR(191) PRIMARY KEY, app VARCHAR(191) NULL, uniq CHAR(64) NULL, doc LONGTEXT NOT NULL,
        UNIQUE KEY uniq (uniq), KEY app (app)
      ) DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_bin`);
    },
    async dropTable(t) {
      await pool.query(`DROP TABLE IF EXISTS \`${t}\``);
    },
    isUniqueViolation: (err) => (err as { code?: string }).code === 'ER_DUP_ENTRY',
    async serverInfo() {
      const [[row]] = (await pool.query('SELECT VERSION() AS v')) as unknown as [{ v: string }[]];
      return /mariadb/i.test(row!.v) ? `MariaDB ${row!.v.split('-')[0]}` : `MySQL ${row!.v}`;
    },
    close: () => pool.end(),
  };
  return openSql(driver, prefix);
}
