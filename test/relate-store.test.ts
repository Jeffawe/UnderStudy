/**
 * The Relate store (store/relatedb.ts): memory worked on in a SQLite copy and
 * kept in a Relate file. What every store does is test/queries.test.ts (run it
 * with UNDERSTUDY_DB=relate); this is what only this one does — the file it
 * writes, rebuilding from it, sharing it between processes, and refusing a
 * file that changed underneath.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, utimesSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const dir = await mkdtemp(join(tmpdir(), 'understudy-relate-store-'));
const rl = join(dir, 'memory.rl');
process.env.UNDERSTUDY_DB = `relate:${rl}`;
const store = await import('../src/store/db.js');
const { workingCopy } = await import('../src/store/relatedb.js');
after(async () => { await store.close(); await rm(dir, { recursive: true, force: true }); });

const TSX = import.meta.resolve('tsx');
const env = () => ({ ...process.env, UNDERSTUDY_DB: `relate:${rl}` });

/** Ask the .rl in another process: opening it here would hold it until this one ends. */
function inFile(cypher: string): Record<string, unknown>[] {
  const out = execFileSync(process.execPath, ['--input-type=module', '-e',
    `import r from '@relate/relate'; console.log(JSON.stringify(r.Database.open(${JSON.stringify(rl)}, { readOnly: true }).connect().query(${JSON.stringify(cypher)}).rows))`], { cwd: resolve('.') }).toString();
  return JSON.parse(out) as Record<string, unknown>[];
}

const cli = (...args: string[]) => execFileSync(process.execPath, ['--import', TSX, resolve('src/entry/cli.ts'), ...args], { cwd: dir, env: env() }).toString();

const now = new Date('2026-12-03T10:00:00Z');
const flow = (slug: string, more: object = {}) => ({
  app: 'shop', slug, title: slug, intent: slug, kind: 'recording' as const, preconditions: [], outcome: '', destructive: false, corrections: [],
  recording: 'r', startUrl: 'https://shop.test/', requiresSession: false, steps: [{ action: 'goto', value: 'https://shop.test/', url: 'https://shop.test/' }],
  searchText: slug, createdAt: now, updatedAt: now, ...more,
});

test('writes reach the .rl when the process closes: every document, and the graph between them', async () => {
  const c = await store.collections();
  await c.flows.insertMany([
    flow('add-to-cart', { establishes: ['cart-has-item'], endState: '/cart#1' }),
    flow('check-out', { requires: ['cart-has-item'], startState: '/cart#1', destructive: true }),
  ]);
  await c.pages.insertOne({ app: 'shop', sig: '/cart#1', urlPattern: '/cart', links: [{ to: '/checkout#1', via: { role: 'link', name: 'Check out' }, source: 'run' }], firstSeen: now, lastSeen: now });
  await store.close();

  assert.ok(existsSync(rl), 'the file was written');
  assert.deepEqual(inFile(`
    MATCH (f:Flow)-[:REQUIRES]->(s:State)<-[:ESTABLISHES]-(m:Flow) RETURN f.slug AS needs, s.name AS state, m.slug AS madeBy
    UNION ALL MATCH (:Flow {slug: 'check-out'})-[:STARTS_ON]->(:Page)-[l:LINKS_TO]->(p:Page) RETURN l.name AS needs, l.source AS state, p.sig AS madeBy`), [
    { needs: 'check-out', state: 'cart-has-item', madeBy: 'add-to-cart' },
    { needs: 'Check out', state: 'run', madeBy: '/checkout#1' },
  ]);
});

test('a write is written to the file on its own, shortly after', async () => {
  const c = await store.collections();
  await c.notes.insertOne({ app: 'shop', kind: 'fact', text: 'Place order charges the card', timesApplied: 0, timesHelped: 0, searchText: 'x', createdAt: now });
  await new Promise((r) => setTimeout(r, 4000)); // 1.5 s quiet, then a child process writes it
  assert.deepEqual(inFile('MATCH (n:Note) RETURN n.text AS text'), [{ text: 'Place order charges the card' }]);
});

test('another process (the CLI) writes while this one has the store open', async () => {
  await store.collections(); // open here, as the MCP server would be
  assert.match(cli('app', 'shop', '--timeout', '20000'), /20000/);
  const app = await (await store.collections()).apps.findOne({ slug: 'shop' });
  assert.equal(app?.timeoutMs, 20000, 'and this process sees it');
});

test('with no working copy (a fresh clone), it is rebuilt from the .rl, exactly', async () => {
  const before = await (await store.collections()).flows.find({ app: 'shop' }).sort({ slug: 1 }).toArray();
  await store.close();
  assert.match(await store.flushStore({ reload: true }), /dropped the working copy/);
  assert.equal(existsSync(workingCopy(rl)), false);

  const after = await (await store.collections()).flows.find({ app: 'shop' }).sort({ slug: 1 }).toArray();
  assert.deepEqual(after, before, 'ids, dates and all');
  assert.ok(existsSync(workingCopy(rl)));
});

test('a .rl changed underneath is refused, until --force or --reload settles it', async () => {
  await store.close();
  const later = new Date(Date.now() + 60_000);
  utimesSync(rl, later, later); // as a git pull would leave it
  await assert.rejects(store.collections(), /changed since this working copy last wrote it.*flush --force.*flush --reload/s);

  assert.match(cli('flush', '--force'), /wrote \d+ documents/);
  const flows = await (await store.collections()).flows.countDocuments({ app: 'shop' });
  assert.equal(flows, 2, 'opens again, working copy kept');
});

test('understudy flush and doctor, on a Relate store', async () => {
  await store.close();
  assert.match(cli('flush'), /wrote \d+ documents|another flush is running/);
  assert.match(cli('doctor'), /^server +Relate file .*memory\.rl — last written .*; working copy .* all written/m);
});
