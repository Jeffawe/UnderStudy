/**
 * The graph questions planning asks (plan/graph.ts), as cases every engine
 * must answer the same way — a new engine joins `engines` and passes these.
 * Then the seam wiring: what resolveSeam builds from a route.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gapsOf, plainGraph, type Graph, type GraphData } from '../src/plan/graph.js';
import { relateGraph } from '../src/plan/relate.js';
import { resolveSeam } from '../src/plan/seams.js';
import { mergeLinks } from '../src/memory/pages.js';
import type { Flow } from '../src/store/types.js';

const engines: [string, (data: GraphData) => Graph | Promise<Graph>][] = [['plain', plainGraph], ['relate', (d) => relateGraph(d)]];

const flow = (slug: string, more: Partial<GraphData['flows'][number]> = {}): GraphData['flows'][number] => ({ slug, title: slug, destructive: false, ...more });
const link = (to: string, name: string, source?: 'run' | 'agent') => ({ to, via: { role: 'link', name }, ...(source ? { source } : {}) });

// A gym: log in; buy a bundle (makes the member have one); book a class (needs one).
const gym: GraphData = {
  flows: [
    flow('log-in', { establishes: ['authenticated'], startState: '/login#1', endState: '/dashboard#1' }),
    flow('buy-bundle', { requires: ['authenticated'], establishes: ['has-bundle'], destructive: true, startState: '/shop#1', endState: '/receipt#1' }),
    flow('gift-bundle', { establishes: ['has-bundle'], proven: false, startState: '/gift#1', endState: '/receipt#1' }),
    flow('book-class', { requires: ['authenticated', 'has-bundle'], establishes: ['has-booking'], startState: '/schedule#1' }),
    flow('refer-friend', { requires: ['has-referral-code'] }),
  ],
  pages: [
    { sig: '/dashboard#1', links: [link('/classes#1', 'Classes', 'run'), link('/shop#1', 'Shop'), link('/help#1', 'Help', 'agent')] },
    { sig: '/classes#1', links: [link('/schedule#1', 'Schedule', 'run')] },
    { sig: '/help#1', links: [link('/schedule#1', 'Timetable', 'run')] },
    { sig: '/shop#1', links: [link('/schedule#1', 'Book now')] },
    { sig: '/schedule#1', links: [link('/dashboard#1', 'Home', 'run')] },
  ],
};

for (const [engine, make] of engines) {
  const g = () => make(gym);

  test(`${engine}: needsFor — a state nothing earlier makes true is needed, with who makes it`, async () => {
    const needs = (await g()).needsFor(['log-in', 'book-class'], []);
    assert.deepEqual(needs, [{
      state: 'has-bundle', at: 1, neededBy: 'book-class',
      establishedBy: [{ slug: 'buy-bundle', title: 'buy-bundle', destructive: true }, { slug: 'gift-bundle', title: 'gift-bundle', unproven: true }],
    }]);
  });

  test(`${engine}: needsFor — made true earlier in the chain, or said to hold, is not needed`, async () => {
    const graph = await g();
    assert.deepEqual(graph.needsFor(['log-in', 'buy-bundle', 'book-class'], []), []);
    assert.deepEqual(graph.needsFor(['log-in', 'book-class'], ['has-bundle']), []);
  });

  test(`${engine}: needsFor — in chain order, each state once; one nobody makes has no makers`, async () => {
    const needs = (await g()).needsFor(['book-class', 'refer-friend', 'buy-bundle'], []);
    assert.deepEqual(needs.map((n) => [n.state, n.at, n.neededBy, n.establishedBy.map((m) => m.slug)]), [
      ['authenticated', 0, 'book-class', ['log-in']],
      ['has-bundle', 0, 'book-class', ['buy-bundle', 'gift-bundle']],
      ['has-referral-code', 1, 'refer-friend', []],
    ]);
  });

  test(`${engine}: route — one click may use any link`, async () => {
    const graph = await g();
    assert.deepEqual(graph.route('/shop#1', '/schedule#1', { maxHops: 4 }), [{ from: '/shop#1', to: '/schedule#1', role: 'link', name: 'Book now' }]);
    assert.deepEqual(graph.route('/dashboard#1', '/help#1', { maxHops: 1 })?.map((c) => c.name), ['Help']);
  });

  test(`${engine}: route — longer routes only through links a run walked`, async () => {
    const graph = await g();
    // Dashboard → Classes → Schedule (both walked). Not via Shop (never walked) or Help (an agent's answer).
    assert.deepEqual(graph.route('/dashboard#1', '/schedule#1', { maxHops: 4 })?.map((c) => [c.from, c.name]), [
      ['/dashboard#1', 'Classes'], ['/classes#1', 'Schedule'],
    ]);
    assert.equal(graph.route('/dashboard#1', '/receipt#1', { maxHops: 4 }), undefined, 'no link reaches it');
  });

  test(`${engine}: route — no further than maxHops`, async () => {
    const graph = await g();
    assert.equal(graph.route('/dashboard#1', '/schedule#1', { maxHops: 1 }), undefined);
    assert.equal(graph.route('/classes#1', '/classes#1', { maxHops: 4 }), undefined, 'already there is not a route');
  });

  test(`${engine}: gaps — unmade states, unused states, flows without pages`, async () => {
    const gaps = (await g()).gaps();
    assert.deepEqual(gaps.unmadeStates, [{ state: 'has-referral-code', neededBy: ['refer-friend'] }]);
    assert.deepEqual(gaps.unusedStates, [{ state: 'has-booking', establishedBy: ['book-class'] }]);
    assert.deepEqual(gaps.flowsWithoutPages, [{ slug: 'book-class', missing: ['end'] }, { slug: 'refer-friend', missing: ['start', 'end'] }]);
  });
}

test('gapsOf: only what affects one flow', () => {
  const gaps = plainGraph(gym).gaps();
  assert.deepEqual(gapsOf(gaps, 'refer-friend'), {
    unmadeStates: [{ state: 'has-referral-code', neededBy: ['refer-friend'] }], unusedStates: [],
    flowsWithoutPages: [{ slug: 'refer-friend', missing: ['start', 'end'] }],
  });
  assert.deepEqual(gapsOf(gaps, 'log-in'), { unmadeStates: [], unusedStates: [], flowsWithoutPages: [] });
});

// --- seams: what a route becomes -------------------------------------------------

const full = (slug: string, more: Partial<Flow>): Flow => ({
  app: 'gym', slug, title: slug, intent: slug, kind: 'recording', preconditions: [], outcome: '', destructive: false, corrections: [],
  recording: 'r', startUrl: 'https://gym.test/login', requiresSession: false, steps: [], searchText: slug, createdAt: new Date(), updatedAt: new Date(), ...more,
});

test('seam: a route of walked links becomes one click per page, each on its own page', async () => {
  const from = full('log-in', { endState: '/dashboard#1', steps: [{ action: 'click', role: 'button', name: 'Sign in', url: 'https://gym.test/login' }] });
  const to = full('book-class', { startState: '/schedule#1', steps: [{ action: 'click', role: 'button', name: 'Yoga', url: 'https://gym.test/schedule' }] });
  const seam = await resolveSeam('gym', from, to, plainGraph(gym));
  assert.ok(seam.resolved);
  assert.deepEqual(seam.steps.map((s) => [s.action, s.name, s.url]), [
    ['click', 'Classes', 'https://gym.test/login'],
    ['click', 'Schedule', 'https://gym.test/classes'],
  ]);
  assert.match(seam.how, /"Classes" → "Schedule" leads from \/dashboard to \/schedule, each click walked by a run/);
});

test('seam: a one-click route keeps the old wording', async () => {
  const from = full('buy-bundle', { endState: '/shop#1', steps: [{ action: 'click', role: 'button', name: 'Pay', url: 'https://gym.test/shop' }] });
  const to = full('book-class', { startState: '/schedule#1', steps: [{ action: 'click', role: 'button', name: 'Yoga', url: 'https://gym.test/schedule' }] });
  const seam = await resolveSeam('gym', from, to, plainGraph(gym));
  assert.ok(seam.resolved);
  assert.equal(seam.how, 'the page map: "Book now" leads from /shop to /schedule');
});

// --- the engines agree on memories nobody wrote by hand --------------------------

/** A small seeded generator, so a failure names a memory that can be rebuilt. */
function rng(seed: number) {
  return () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
}

function randomMemory(seed: number): GraphData {
  const r = rng(seed);
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
  const states = ['a', 'b', 'c', 'd', 'e', 'f'];
  const sigs = Array.from({ length: 14 }, (_, i) => `/p${i}#1`);
  const some = () => states.filter(() => r() < 0.25);
  return {
    flows: Array.from({ length: 12 }, (_, i) => flow(`f${i}`, {
      requires: some(), establishes: some(), destructive: r() < 0.2, ...(r() < 0.2 ? { proven: false } : {}),
      ...(r() < 0.8 ? { startState: pick(sigs) } : {}), ...(r() < 0.8 ? { endState: pick(sigs) } : {}),
    })),
    pages: sigs.map((sig) => ({
      sig,
      links: Array.from({ length: 1 + Math.floor(r() * 4) }, (_, k) => link(pick(sigs), `${sig}-${k}`, pick(['run', 'run', 'agent', undefined] as const))),
    })),
  };
}

test('plain and relate give the same answers on 25 random memories', async () => {
  for (let seed = 1; seed <= 25; seed++) {
    const data = randomMemory(seed);
    const [plain, relate] = [plainGraph(data), await relateGraph(data)];
    const r = rng(seed * 7);
    const slugs = data.flows.map((f) => f.slug);
    const sigs = data.pages.map((p) => p.sig);
    assert.deepEqual(relate.gaps(), plain.gaps(), `gaps, seed ${seed}`);
    for (let n = 0; n < 15; n++) {
      const chain = slugs.filter(() => r() < 0.3);
      const holds = ['a', 'b', 'c', 'd', 'e', 'f'].filter(() => r() < 0.2);
      assert.deepEqual(relate.needsFor(chain, holds), plain.needsFor(chain, holds), `needsFor ${JSON.stringify(chain)} holds ${holds}, seed ${seed}`);
      const [from, to] = [sigs[Math.floor(r() * sigs.length)]!, sigs[Math.floor(r() * sigs.length)]!];
      const maxHops = 1 + Math.floor(r() * 4);
      assert.deepEqual(relate.route(from, to, { maxHops }), plain.route(from, to, { maxHops }), `route ${from} → ${to} in ${maxHops}, seed ${seed}`);
    }
  }
});

// --- one link, stored once per kind of evidence ----------------------------------

test('mergeLinks: one link per destination and control, with the strongest evidence', () => {
  const via = (name: string) => ({ role: 'link', name });
  assert.deepEqual(mergeLinks([
    { to: '/b', via: via('B') },
    { to: '/c', via: via('C'), source: 'agent' },
    { to: '/b', via: via('B'), source: 'agent' },
    { to: '/b', via: via('B'), source: 'run' },
    { to: '/c', via: via('C') },
    { to: '/b', via: via('Other way to B') },
  ]), [
    { to: '/b', via: via('B'), source: 'run' },
    { to: '/c', via: via('C'), source: 'agent' },
    { to: '/b', via: via('Other way to B') },
  ]);
});
