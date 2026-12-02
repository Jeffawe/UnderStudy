/**
 * Microsoft SQL Server and Azure SQL. The tables and queries are
 * store/sql.ts. Needs the `mssql` driver, installed on first use (store/drivers.ts).
 *
 *   UNDERSTUDY_DB=sqlserver://user:password@host:1433/database
 *   (mssql:// too; add ?trustServerCertificate=true for a local server's own certificate)
 */

import type * as MsSql from 'mssql';
import type { Adapter } from './adapter.js';
import { numbered, openSql, withoutCredentials, type Sql, type SqlDriver } from './sql.js';
import { driverModule } from './drivers.js';

export async function openMssql(url: string, prefix: string): Promise<Adapter> {
  const mssql = (await driverModule<{ default: typeof MsSql }>('mssql', 'a SQL Server URL')).default;
  const u = new URL(url.replace(/^(mssql|sqlserver):/, 'http:'));
  const flag = (k: string, dflt: boolean) => (u.searchParams.has(k) ? u.searchParams.get(k) === 'true' : dflt);
  const pool = await new mssql.ConnectionPool({
    server: u.hostname,
    port: u.port ? Number(u.port) : 1433,
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: decodeURIComponent(u.pathname.slice(1)) || undefined,
    options: { encrypt: flag('encrypt', true), trustServerCertificate: flag('trustServerCertificate', false) },
    pool: { max: 5 },
  } as MsSql.config).connect();

  const on = (make: () => MsSql.Request): Sql => ({
    query: async (sql, params = []) => {
      const req = make();
      params.forEach((p, i) => req.input(`p${i + 1}`, mssql.NVarChar(mssql.MAX), p));
      return ((await req.query(numbered(sql, (n) => `@p${n}`))).recordset ?? []) as Record<string, unknown>[];
    },
  });
  const exec = (sql: string) => pool.request().batch(sql);

  const driver: SqlDriver = {
    describe: `SQL Server ${withoutCredentials(url)}`,
    ...on(() => pool.request()),
    lock: { hint: 'WITH (UPDLOCK, HOLDLOCK)' },
    quote: (t) => `[${t}]`,
    async transaction(fn) {
      const tx = new mssql.Transaction(pool);
      await tx.begin();
      try {
        const out = await fn(on(() => new mssql.Request(tx)));
        await tx.commit();
        return out;
      } catch (err) {
        await tx.rollback().catch(() => {});
        throw err;
      }
    },
    async createTable(t) {
      // A unique index counts null once, unless filtered to the rows that have a key.
      await exec(`IF OBJECT_ID(N'[${t}]', N'U') IS NULL BEGIN
        CREATE TABLE [${t}] (id NVARCHAR(200) NOT NULL PRIMARY KEY, app NVARCHAR(200) NULL, uniq CHAR(64) NULL, doc NVARCHAR(MAX) NOT NULL);
        CREATE INDEX [${t}_app] ON [${t}] (app);
        CREATE UNIQUE INDEX [${t}_uniq] ON [${t}] (uniq) WHERE uniq IS NOT NULL;
      END`).catch((err: { number?: number }) => { if (err.number !== 2714) throw err; });
    },
    async dropTable(t) {
      await exec(`DROP TABLE IF EXISTS [${t}]`);
    },
    isUniqueViolation: (err) => [2601, 2627].includes((err as { number?: number }).number ?? 0),
    async serverInfo() {
      const { recordset } = await pool.request().query<{ v: string }>(`SELECT CAST(SERVERPROPERTY('ProductVersion') AS NVARCHAR(50)) AS v`);
      return `SQL Server ${recordset[0]!.v}`;
    },
    close: () => pool.close(),
  };
  return openSql(driver, prefix);
}
