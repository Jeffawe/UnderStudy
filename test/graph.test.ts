/**
 * The graph questions memory is asked (plan/graph.ts), answered by Relate,
 * then the bridge wiring: what a route becomes in a flow built from parts.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gapsOf, type GraphData } from '../src/plan/graph.js';
import { relateGraph } from '../src/plan/relate.js';
import { findBridge } from '../src/flows/bridge.js';
import { mergeLinks } from '../src/memory/pages.js';
import type { Flow } from '../src/store/types.js';

const flow = (slug: string, more: Partial<GraphData['flows'][number]> = {}): GraphData['flows'][number] => ({ slug, ...more });
const link = (to: string, name: string, source?: 'run' | 'agent') => ({ to, via: { role: 'link', name }, ...(source ? { source } : {}) });

// A gym: log in; buy a bundle (makes the member have one); book a class (needs one).
const gym: GraphData = {
  flows: [
    flow('log-in', { establishes: ['authenticated'], startState: '/login#1', endState: '/dashboard#1' }),
    flow('buy-bundle', { requires: ['authenticated'], establishes: ['has-bundle'], startState: '/shop#1', endState: '/receipt#1' }),
    flow('gift-bundle', { establishes: ['has-bundle'], startState: '/gift#1', endState: '/receipt#1' }),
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

const graphOf = () => relateGraph(gym);

test(`needsFor — a state nothing earlier makes true is needed, with who makes it`, async () => {
  const needs = (await graphOf()).needsFor(['log-in', 'book-class']);
  assert.deepEqual(needs, [{
    state: 'has-bundle', at: 1, neededBy: 'book-class',
    establishedBy: ['buy-bundle', 'gift-bundle'],
  }]);
});

test(`needsFor — made true earlier in the chain is not needed`, async () => {
  assert.deepEqual((await graphOf()).needsFor(['log-in', 'buy-bundle', 'book-class']), []);
});

test(`needsFor — in chain order, each state once; one nobody makes has no makers`, async () => {
  const needs = (await graphOf()).needsFor(['book-class', 'refer-friend', 'buy-bundle']);
  assert.deepEqual(needs.map((n) => [n.state, n.at, n.neededBy, n.establishedBy]), [
    ['authenticated', 0, 'book-class', ['log-in']],
    ['has-bundle', 0, 'book-class', ['buy-bundle', 'gift-bundle']],
    ['has-referral-code', 1, 'refer-friend', []],
  ]);
});

test(`route — one click may use any link`, async () => {
  const graph = await graphOf();
  assert.deepEqual(graph.route('/shop#1', '/schedule#1'), [{ from: '/shop#1', to: '/schedule#1', role: 'link', name: 'Book now' }]);
  assert.deepEqual(graph.route('/dashboard#1', '/help#1')?.map((c) => c.name), ['Help']);
});

test(`route — longer routes only through links a run walked`, async () => {
  const graph = await graphOf();
  // Dashboard → Classes → Schedule (both walked). Not via Shop (never walked) or Help (an agent's answer).
  assert.deepEqual(graph.route('/dashboard#1', '/schedule#1')?.map((c) => [c.from, c.name]), [
    ['/dashboard#1', 'Classes'], ['/classes#1', 'Schedule'],
  ]);
  assert.equal(graph.route('/dashboard#1', '/receipt#1'), undefined, 'no link reaches it');
});

test(`route — no further than four clicks`, async () => {
  const walked = (n: number) => ({ sig: `/p${n}#1`, links: [link(`/p${n + 1}#1`, `Next ${n}`, 'run')] });
  const chain = await relateGraph({ flows: [], pages: [0, 1, 2, 3, 4, 5].map(walked) });
  assert.equal(chain.route('/p0#1', '/p4#1')?.length, 4);
  assert.equal(chain.route('/p0#1', '/p5#1'), undefined, 'five clicks is too far');
  assert.equal((await graphOf()).route('/classes#1', '/classes#1'), undefined, 'already there is not a route');
});

test(`gaps — unmade states, unused states, flows without pages`, async () => {
  const gaps = (await graphOf()).gaps();
  assert.deepEqual(gaps.unmadeStates, [{ state: 'has-referral-code', neededBy: ['refer-friend'] }]);
  assert.deepEqual(gaps.unusedStates, [{ state: 'has-booking', establishedBy: ['book-class'] }]);
  assert.deepEqual(gaps.flowsWithoutPages, [{ slug: 'book-class', missing: ['end'] }, { slug: 'refer-friend', missing: ['start', 'end'] }]);
});

test('gapsOf: only what affects one flow', async () => {
  const gaps = (await relateGraph(gym)).gaps();
  assert.deepEqual(gapsOf(gaps, 'refer-friend'), {
    unmadeStates: [{ state: 'has-referral-code', neededBy: ['refer-friend'] }], unusedStates: [],
    flowsWithoutPages: [{ slug: 'refer-friend', missing: ['start', 'end'] }],
  });
  assert.deepEqual(gapsOf(gaps, 'log-in'), { unmadeStates: [], unusedStates: [], flowsWithoutPages: [] });
});

// --- bridges: what a route becomes -----------------------------------------------

const full = (slug: string, more: Partial<Flow>): Flow => ({
  app: 'gym', slug, title: slug, intent: slug, kind: 'recording', preconditions: [], outcome: '', destructive: false,
  recording: 'r', startUrl: 'https://gym.test/login', requiresSession: false, steps: [], searchText: slug, createdAt: new Date(), updatedAt: new Date(), ...more,
});

test('bridge: a route of walked links becomes one click per page, each on its own page', async () => {
  const from = full('log-in', { endState: '/dashboard#1', steps: [{ action: 'click', role: 'button', name: 'Sign in', url: 'https://gym.test/login' }] });
  const to = full('book-class', { startState: '/schedule#1', steps: [{ action: 'click', role: 'button', name: 'Yoga', url: 'https://gym.test/schedule' }] });
  const seam = await findBridge('gym', from, to, await relateGraph(gym));
  assert.ok(seam.found);
  assert.deepEqual(seam.steps.map((s) => [s.action, s.name, s.url]), [
    ['click', 'Classes', 'https://gym.test/login'],
    ['click', 'Schedule', 'https://gym.test/classes'],
  ]);
  assert.match(seam.how, /"Classes" → "Schedule" leads from \/dashboard to \/schedule, each click walked by a run/);
});

test('bridge: a one-click route names its one link', async () => {
  const from = full('buy-bundle', { endState: '/shop#1', steps: [{ action: 'click', role: 'button', name: 'Pay', url: 'https://gym.test/shop' }] });
  const to = full('book-class', { startState: '/schedule#1', steps: [{ action: 'click', role: 'button', name: 'Yoga', url: 'https://gym.test/schedule' }] });
  const seam = await findBridge('gym', from, to, await relateGraph(gym));
  assert.ok(seam.found);
  assert.equal(seam.how, 'the page map: "Book now" leads from /shop to /schedule');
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
