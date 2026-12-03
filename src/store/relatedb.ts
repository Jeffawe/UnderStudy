/**
 * Memory in a Relate file (relatedb.ai): `UNDERSTUDY_DB=relate:<path>.rl`.
 *
 * A Relate file opens in one process at a time — readers too — and stays
 * locked until that process ends. Understudy is several processes sharing one
 * memory (the MCP server for hours, a CLI command for seconds), so the file
 * can't be what they read and write. Instead:
 *
 *   working copy  a SQLite file (~/.understudy/relate/<hash>.db), which many
 *                 processes share safely; every read and write goes here
 *   the .rl       rewritten from the working copy shortly after writes stop,
 *                 and when a process closes — by a child process, which ends
 *                 and so lets go of it (store/relate-sync.ts)
 *
 * Like a git working tree and its last commit: the .rl is what you keep and
 * share, the working copy what you work in. With no working copy yet (a fresh
 * clone), one is built from the .rl first. If the .rl changes some other way
 * (a `git pull`), nothing guesses which wins: opening stops and says so, and
 * `understudy flush --force` (keep the working copy) or `--reload` (take the
 * file) decides.
 *
 * Nothing outside store/ knows any of this: it's an Adapter like the others.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Adapter, Collection, Document } from './adapter.js';
import { openSqlite } from './sqlite.js';
import { HOME } from './settings.js';
import { fileStamp, type SyncState } from './relate-sync.js';

/** How long after the last write a flush starts. */
const QUIET_MS = 1500;
const WRITES = ['insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'bulkWrite'] as const;

/** The working copy for a .rl file: one per file, whoever opens it. */
export function workingCopy(rl: string): string {
  return join(HOME, 'relate', `${createHash('sha256').update(resolve(rl)).digest('hex').slice(0, 16)}.db`);
}

type ChildResult = { code: number; out: string; err: string };

/** Run relate-sync in a child process, which lets go of the .rl when it ends. */
function child(mode: 'flush' | 'hydrate', rl: string, work: string, prefix: string, flags: string[] = []): Promise<ChildResult> {
  const script = fileURLToPath(new URL(`./relate-sync${extname(fileURLToPath(import.meta.url))}`, import.meta.url));
  const args = [...process.execArgv.filter((a) => !a.startsWith('--test')), script, mode, rl, work, prefix, ...flags];
  return new Promise((done, fail) => {
    const p = spawn(process.execPath, args, { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', fail);
    p.on('close', (code) => done({ code: code ?? 1, out, err: err.trim() }));
  });
}

const changedMessage = (rl: string, dirty: boolean) =>
  `${rl} changed since this working copy last wrote it (another machine, or a git pull?)` +
  `${dirty ? ', and the working copy has changes not in it' : ''}. ` +
  'Keep the working copy and overwrite the file: understudy flush --force. ' +
  'Take the file and drop the working copy: understudy flush --reload (with no other Understudy running).';

export async function openRelate(rl: string, prefix: string): Promise<Adapter> {
  rl = resolve(rl);
  const work = workingCopy(rl);
  mkdirSync(join(HOME, 'relate'), { recursive: true });
  if (!existsSync(work)) {
    const r = await child('hydrate', rl, work, prefix);
    if (r.code !== 0 && !existsSync(work)) throw new Error(`couldn't read ${rl}: ${r.err || `exit ${r.code}`}`);
  }

  const inner = await openSqlite(work, prefix);
  const sync = inner.collection<SyncState>('relate_sync');
  const state = async () => (await sync.findOne({ _id: 'sync' })) ?? { _id: 'sync' as const, writes: 0, flushedWrites: 0 };
  const dirty = async () => { const s = await state(); return s.writes > s.flushedWrites; };

  const first = await state();
  const now = fileStamp(rl);
  if (first.rl && now && (now.size !== first.rl.size || now.mtimeMs !== first.rl.mtimeMs)) {
    await inner.close();
    throw new Error(changedMessage(rl, first.writes > first.flushedWrites));
  }

  let timer: NodeJS.Timeout | undefined;
  let running: Promise<string> | undefined;
  let warned = false;

  /** One flush at a time from this process; another process's flush means try again shortly. */
  function flushNow(force = false): Promise<string> {
    running ??= (async () => {
      try {
        const r = await child('flush', rl, work, prefix, force ? ['--force'] : []);
        if (r.code === 0) {
          const { documents } = JSON.parse(r.out) as { documents: number };
          if (await dirty()) schedule(); // written to while it flushed
          return `wrote ${documents} documents to ${rl}`;
        }
        if (r.code === 3) { schedule(); return 'another flush is running — this one will follow it'; }
        const why = r.code === 4 ? changedMessage(rl, true) : r.err || `exit ${r.code}`;
        if (!warned) { warned = true; process.stderr.write(`understudy: not written to ${rl}: ${why}\n`); }
        return `not written: ${why}`;
      } finally {
        running = undefined;
      }
    })();
    return running;
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; void flushNow(); }, QUIET_MS);
    timer.unref();
  }

  async function wrote() {
    await sync.updateOne({ _id: 'sync' }, { $inc: { writes: 1 } }, { upsert: true });
    schedule();
  }

  if (await dirty()) schedule(); // left unflushed last time

  return {
    describe: `Relate ${rl} (working copy ${work})`,

    collection<T extends Document>(name: string): Collection<T> {
      const c = inner.collection<T>(name);
      const wrapped = Object.create(c) as Record<string, unknown>;
      for (const m of WRITES) {
        wrapped[m] = async (...args: unknown[]) => {
          const out = await (c[m] as (...a: unknown[]) => Promise<unknown>).apply(c, args);
          await wrote();
          return out;
        };
      }
      return wrapped as unknown as Collection<T>;
    },
    ensureSchema: (dims) => inner.ensureSchema(dims),
    vectorSearch: (collection, app, vector, opts) => inner.vectorSearch(collection, app, vector, opts),
    vectorIndexStates: () => inner.vectorIndexStates(),

    async serverInfo() {
      const s = await state();
      const pending = s.writes - s.flushedWrites;
      const file = fileStamp(rl);
      return `Relate file ${rl} — ${file ? `last written ${new Date(file.mtimeMs).toISOString().slice(0, 19).replace('T', ' ')}` : 'not written yet'}; ` +
        `working copy ${work} (${await inner.serverInfo()}), ${pending > 0 ? `${pending} change${pending === 1 ? '' : 's'} not yet written` : 'all written'}`;
    },

    async dropAll() {
      const before = await state();
      await inner.dropAll();
      await sync.insertOne({ ...before, writes: before.writes + 1 } as never);
      schedule();
    },

    flush: () => flushNow(),

    async close() {
      clearTimeout(timer);
      timer = undefined;
      await running;
      // Before this process ends: what it wrote goes into the file. Another
      // process flushing at the same moment is waited for, briefly.
      for (let tries = 0; tries < 10 && (await dirty()); tries++) {
        const said = await flushNow();
        if (!said.startsWith('another flush')) break;
        clearTimeout(timer);
        await new Promise((r) => setTimeout(r, 500));
      }
      clearTimeout(timer);
      await inner.close();
    },
  };
}

/**
 * `understudy flush` for a Relate store, without opening it — opening refuses
 * when the file changed underneath. `force`: overwrite the file from the
 * working copy. `reload`: drop the working copy; the next open rebuilds it
 * from the file.
 */
export async function maintain(rl: string, prefix: string, opts: { force?: boolean; reload?: boolean }): Promise<string> {
  rl = resolve(rl);
  const work = workingCopy(rl);
  if (opts.reload) {
    for (const end of ['', '-wal', '-shm']) rmSync(work + end, { force: true });
    return `dropped the working copy; the next command rebuilds it from ${rl}`;
  }
  if (!existsSync(work)) return `nothing to write: no working copy for ${rl} yet`;
  const r = await child('flush', rl, work, prefix, opts.force ? ['--force'] : []);
  if (r.code === 0) return `wrote ${(JSON.parse(r.out) as { documents: number }).documents} documents to ${rl}`;
  if (r.code === 3) return 'another flush is running — try again in a moment';
  if (r.code === 4) throw new Error(changedMessage(rl, true));
  throw new Error(r.err || `flush failed (exit ${r.code})`);
}
