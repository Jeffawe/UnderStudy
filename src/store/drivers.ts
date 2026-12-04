/**
 * Loading a database's driver (or the TypeScript reader), and installing it the
 * first time it's needed.
 *
 * Understudy ships with SQLite's (built into Node). MongoDB, Postgres,
 * MySQL/MariaDB, SQL Server and Oracle each need a driver most users never
 * will, so they aren't installed with it — nor is `typescript` (23 MB), which only
 * reading a Playwright script needs. The first time a database needs one, it is installed into
 * ~/.understudy/drivers (no sudo, nothing global) and loaded from there.
 *
 * Only these six packages, and only the versions Understudy's package.json
 * names — never a package or version from a setting. It says what it installs.
 * UNDERSTUDY_NO_INSTALL=1 turns this off: a missing driver then stops with the
 * command to install it yourself.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { HOME } from './settings.js';

/** The drivers there are, by package. */
const DRIVERS = ['mongodb', 'pg', 'mysql2', 'mssql', 'oracledb', 'typescript'] as const;

export const DRIVERS_DIR = () => join(HOME, 'drivers');

/** The version range package.json gives a driver (peerDependencies). */
function wantedRange(name: string): string {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { peerDependencies?: Record<string, string> };
  const range = pkg.peerDependencies?.[name];
  if (!range) throw new Error(`no version of ${name} in package.json`);
  return range;
}

const notFound = (err: unknown) => ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes((err as { code?: string }).code ?? '');

/** The driver from ~/.understudy/drivers, if it's there. */
async function fromDrivers<T>(pkg: string): Promise<T | undefined> {
  try {
    const path = createRequire(join(DRIVERS_DIR(), 'package.json')).resolve(pkg);
    return (await import(pathToFileURL(path).href)) as T;
  } catch (err) {
    if (notFound(err)) return undefined;
    throw err;
  }
}

/** npm install the driver into ~/.understudy/drivers. */
export async function installDriver(name: string): Promise<void> {
  if (!(DRIVERS as readonly string[]).includes(name)) throw new Error(`${name} is not a package Understudy installs`);
  const spec = `${name}@${wantedRange(name)}`;
  const dir = DRIVERS_DIR();
  await mkdir(dir, { recursive: true });
  // stderr: stdout is the MCP server's channel to the agent.
  console.error(`understudy: installing ${spec} into ${dir} (once)…`);
  try {
    await promisify(execFile)('npm', ['install', '--prefix', dir, '--no-audit', '--no-fund', '--omit=dev', '--loglevel=error', spec], {
      shell: process.platform === 'win32', // npm is npm.cmd there
      timeout: 300_000,
    });
  } catch (err) {
    const why = String((err as { stderr?: string }).stderr || (err as Error).message).trim().split('\n').slice(-3).join(' ');
    throw new Error(`couldn't install ${spec} (${why}). Install it yourself: npm install -g ${name}`);
  }
}

/**
 * Load a driver: from beside Understudy (installed with it, or globally), else
 * from ~/.understudy/drivers — installing it there first, unless
 * UNDERSTUDY_NO_INSTALL is set.
 */
export async function driverModule<T>(pkg: string, what: string, reason?: string): Promise<T> {
  const name = pkg.split('/')[0]!;
  try {
    return (await import(pkg)) as T;
  } catch (err) {
    if (!(notFound(err) && String((err as Error).message).includes(`'${name}'`))) throw err;
  }
  const found = await fromDrivers<T>(pkg);
  if (found) return found;
  if (process.env.UNDERSTUDY_NO_INSTALL?.trim()) {
    throw new Error(`${reason ?? `UNDERSTUDY_DB is ${what}, which needs its driver`}: npm install -g ${name} (UNDERSTUDY_NO_INSTALL is set, so Understudy won't install it)`);
  }
  await installDriver(name);
  const installed = await fromDrivers<T>(pkg);
  if (!installed) throw new Error(`installed ${name}, but couldn't load it from ${DRIVERS_DIR()}`);
  return installed;
}
