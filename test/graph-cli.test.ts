/**
 * Choosing the graph engine (UNDERSTUDY_GRAPH), and `understudy graph`: the
 * command run as a user runs it, against a memory of its own, then its file
 * opened with Relate.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const dir = await mkdtemp(join(tmpdir(), 'understudy-graph-'));
process.env.UNDERSTUDY_DB = `sqlite:${join(dir, 'memory.db')}`;
const { collections, close } = await import('../src/store/db.js');
const { engineSetting, makeGraph } = await import('../src/plan/graph.js');
const { recall } = await import('../src/memory/recall.js');
after(async () => { await close(); await rm(dir, { recursive: true, force: true }); });

const TSX = import.meta.resolve('tsx');

/** Run the CLI as a user would, against this file's memory. */
function cli(...args: string[]): string {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(MONGODB_|EMBED_|UNDERSTUDY_)/.test(k)));
  return execFileSync(process.execPath, ['--import', TSX, resolve('src/entry/cli.ts'), ...args], {
    cwd: dir, env: { ...clean, UNDERSTUDY_DB: process.env.UNDERSTUDY_DB!, UNDERSTUDY_HOME: join(dir, 'home') },
  }).toString();
}

test('UNDERSTUDY_GRAPH picks the engine: relate by default on this branch, plain when asked', async () => {
  assert.equal(engineSetting({}), 'relate');
  assert.equal(engineSetting({ UNDERSTUDY_GRAPH: 'Plain ' }), 'plain');
  assert.throws(() => engineSetting({ UNDERSTUDY_GRAPH: 'neo4j' }), /must be "relate" or "plain"/);
  const data = { flows: [], pages: [] };
  assert.equal((await makeGraph(data, 'plain')).engine, 'plain');
  assert.equal((await makeGraph(data, 'relate')).engine, 'relate');
});

test('understudy graph: writes a Relate file of the app, and lists its gaps', async () => {
  const now = new Date();
  const base = { app: 'gym', kind: 'recording' as const, preconditions: [], outcome: '', destructive: false, corrections: [], recording: 'r', startUrl: 'https://gym.test/', requiresSession: false, steps: [], createdAt: now, updatedAt: now };
  const { flows, pages } = await collections();
  await flows.insertMany([
    { ...base, slug: 'log-in', title: 'Log in', intent: 'log in', searchText: 'log in', startState: '/login#1', endState: '/home#1' },
    { ...base, slug: 'book-class', title: 'Book a class', intent: 'book', searchText: 'book', requires: ['has-bundle'], startState: '/schedule#1', endState: '/booked#1' },
  ]);
  await pages.insertOne({ app: 'gym', sig: '/home#1', urlPattern: '/home', links: [{ to: '/schedule#1', via: { role: 'link', name: 'Schedule' }, source: 'run' }], firstSeen: now, lastSeen: now });

  const out = join(dir, 'gym.rl');
  const printed = cli('graph', 'gym', '--out', out);
  assert.match(printed, /2 flows, 1 states, 1 pages, 1 links/);
  assert.match(printed, /state "has-bundle" is needed by book-class, but no flow establishes it/);

  const { Database } = (await import('@relate/relate')).default;
  const rows = Database.open(out, { readOnly: true }).connect().query(`
    MATCH (f:Flow)-[:REQUIRES]->(s:State) RETURN f.slug AS flow, s.name AS state
    UNION ALL
    MATCH (:Page {sig: '/home#1'})-[r:LINKS_TO]->(p:Page) RETURN r.name AS flow, p.sig AS state`).rows;
  assert.deepEqual(rows, [{ flow: 'book-class', state: 'has-bundle' }, { flow: 'Schedule', state: '/schedule#1' }]);
});

test('recall (as the MCP tool calls it) says what memory is missing around the flow it found', async () => {
  const r = await recall('gym', 'book-class', { withSteps: true });
  assert.equal(r.best?.slug, 'book-class');
  assert.deepEqual(r.gaps, ['state "has-bundle" is needed by book-class, but no flow establishes it — ask whether it holds, or record a flow that makes it true']);
  assert.match(r.why, /it needs has-bundle, which no flow establishes/);
  assert.equal((await recall('gym', 'log-in', { withSteps: true })).gaps, undefined, 'nothing missing around log-in');
  assert.equal((await recall('gym', 'book-class')).gaps, undefined, 'recall without steps skips it');
});

test('understudy recall and doctor print the gaps', () => {
  assert.match(cli('recall', 'gym', 'book-class'), /^gap {6}state "has-bundle" is needed by book-class/m);
  const doctor = cli('doctor');
  assert.match(doctor, /^graph {6}Relate, embedded$/m);
  assert.match(doctor, /^gap {8}gym: state "has-bundle" is needed by book-class/m);
});

test('building from parts: the page map bridges the gap, and a state no earlier part makes true is named', async () => {
  const { buildFromParts } = await import('../src/flows/parts.js');
  const { checkStep } = await import('../src/flows/save.js');
  const built = await buildFromParts('gym', ['log-in', 'book-class'], { slug: 'log-in-and-book', ownStep: checkStep });
  assert.deepEqual(built.parts, ['log-in', 'book-class']);
  assert.deepEqual(built.bridges, ['before \'book-class\': the page map: "Schedule" leads from /home to /schedule']);
  assert.deepEqual(built.unmet, ['\'book-class\' needs "has-bundle", which no part before it makes true']);
});
