/**
 * Distilling makes a flow into its segments (references, not copies), and a
 * segment name that's already taken is checked: the same steps are one
 * segment, close ones replace it (and the flows using it must be proven
 * again), other values or a different piece of the app are refused.
 * Recordings distilled when segments were copies are converted once.
 * No browser: flows are saved without a replay.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.UNDERSTUDY_DB_NAME = 'understudy_test_distill_parts';
process.env.EMBED_URL = '';
process.env.EMBED_MODEL = '';
process.env.EMBED_KEY = '';

const { dropAll, close, collections } = await import('../src/store/db.js');
const { saveFlow } = await import('../src/flows/save.js');
const { saveDistilled, segmentMatch, recipeOfSegments, distilledToParts } = await import('../src/flows/distill.js');
const { assemble } = await import('../src/flows/assemble.js');
const { buildRecording } = await import('../src/core/recording.js');
const { withIds } = await import('../src/core/step-ids.js');
import type { Step } from '../src/store/types.js';

before(async () => { await dropAll(); });
after(async () => { try { await dropAll(); } finally { await close(); } });

const u = 'https://shop.test/';
const step = (action: string, name?: string, value?: string): Step => ({ action, ...(name ? { role: 'button', name } : {}), ...(value ? { value } : {}), url: u, resolution: 'accname' }) as Step;
const fake = { ok: true, steps: [], sigSequence: [], signals: [], durationMs: 0 } as never;
async function saveSteps(title: string, steps: Step[]) {
  const rec = buildRecording({ source: 'script', origin: title, appSlug: 'shop', startUrl: u }, steps.map((s, i) => ({ ...s, seq: i, ts: i })) as never);
  return saveFlow(rec, fake, { title });
}
const distill = (flow: string, segments: { slug: string; stepRange: [number, number] }[]) =>
  saveDistilled('shop', flow, { intent: flow, outcome: 'done', preconditions: [], segments: segments.map((s) => ({ ...s, title: s.slug, intent: s.slug })) });

test('pure: is it the same segment? same, other values, close, far', () => {
  const login = withIds([step('goto', undefined, u), step('fill', 'Email', 'a@b.c'), step('click', 'Log in')]);
  const at = { startState: '/login#1', endState: '/#2' };
  assert.equal(segmentMatch({ ...at, steps: login }, { ...at, steps: login.map(({ id: _i, ...s }) => s) }).kind, 'same');
  const other = login.map((s) => (s.name === 'Email' ? { ...s, value: 'x@y.z' } : s));
  const values = segmentMatch({ ...at, steps: login }, { ...at, steps: other });
  assert.equal(values.kind, 'values');
  assert.deepEqual(values.diff, ['step 1: "a@b.c" → "x@y.z"']);
  const five = withIds([...login, step('click', 'Remember me'), step('click', 'Continue')]);
  const changed = [...five.slice(0, 4), step('click', 'Go on')];
  assert.equal(segmentMatch({ ...at, steps: five }, { ...at, steps: changed }).kind, 'close', '4 of 5 line up, same pages');
  const far = segmentMatch({ ...at, steps: five }, { startState: '/signup#9', endState: '/#2', steps: changed });
  assert.equal(far.kind, 'far');
  assert.match(far.why!, /starts or ends on another page/);
  assert.equal(segmentMatch({ ...at, steps: five }, { ...at, steps: [step('click', 'Other'), step('click', 'Things')] }).kind, 'far');

  const steps = withIds([step('goto', undefined, u), step('click', 'A'), step('click', 'B'), step('click', 'C')]);
  assert.deepEqual(recipeOfSegments(steps, [{ slug: 'b', range: [2, 3] }, { slug: 'a', range: [0, 2] }]).map((p) => ('flow' in p ? p.flow : p.steps.map((s) => s.name))), ['a', 'b', ['C']], 'in order, the rest between as its own');
});

test('a distilled flow is made of its segments; overlapping ones are refused; a taken name is the same segment, replaced, or refused', async () => {
  const steps = [step('goto', undefined, u), step('click', 'Log in'), step('click', 'Shop'), step('click', 'Cart')];
  await saveSteps('Buy one', steps);
  await assert.rejects(distill('buy-one', [{ slug: 'log-in', stepRange: [0, 2] }, { slug: 'shop', stepRange: [1, 3] }]), /overlap — a step can be in one segment only/);
  const one = await distill('buy-one', [{ slug: 'log-in', stepRange: [0, 2] }, { slug: 'to-cart', stepRange: [2, 4] }]);
  assert.deepEqual(one.segments.map((s) => s.status), ['new', 'new']);
  const { flows } = await collections();
  const parent = (await flows.findOne({ app: 'shop', slug: 'buy-one' }))!;
  assert.deepEqual(parent.parts, [{ flow: 'log-in' }, { flow: 'to-cart' }]);
  assert.deepEqual((await assemble(parent)).steps.map((s) => s.name ?? s.action), ['goto', 'Log in', 'Shop', 'Cart']);

  // A second recording with the same log-in: one segment, used by both.
  await saveSteps('Buy two', [step('goto', undefined, u), step('click', 'Log in'), step('click', 'Orders')]);
  const two = await distill('buy-two', [{ slug: 'log-in', stepRange: [0, 2] }]);
  assert.equal(two.segments[0]!.status, 'same');

  // A log-in that types another value: not replaced — that's a variable.
  await saveSteps('Typed', [step('goto', undefined, 'https://shop.test/?from=mail'), step('click', 'Log in')]);
  await assert.rejects(distill('typed', [{ slug: 'log-in', stepRange: [0, 2] }]), /does the same steps with other values .*make those values variables/);

  // Something else under the same name: refused.
  await saveSteps('Elsewhere', [step('goto', undefined, 'https://shop.test/signup'), step('click', 'Sign up'), step('click', 'Agree')]);
  await assert.rejects(distill('elsewhere', [{ slug: 'to-cart', stepRange: [0, 3] }]), /already exists and is a different piece of the app/);

  // A changed log-in, close to the old one: replaced, and the flows using it — but not this one — must be proven again.
  const longer = [step('goto', undefined, u), step('click', 'Log in'), step('click', 'Shop'), step('click', 'Cart'), step('click', 'Mugs')];
  await saveSteps('Long cart', longer);
  const replaced = await distill('long-cart', [{ slug: 'to-cart', stepRange: [2, 5] }]);
  assert.equal(replaced.segments[0]!.status, 'replaced');
  assert.deepEqual(replaced.segments[0]!.diff, ['step 2 added: click button "Mugs"']);
  assert.deepEqual(replaced.unproven, ['buy-one']);
  assert.match((await flows.findOne({ app: 'shop', slug: 'buy-one' }))!.unprovenBecause!, /'to-cart', which it is built from, changed/);
  assert.deepEqual((await assemble((await flows.findOne({ app: 'shop', slug: 'buy-one' }))!)).steps.map((s) => s.name ?? s.action), ['goto', 'Log in', 'Shop', 'Cart', 'Mugs'], 'it runs the new to-cart');
});

test('a recording distilled when segments were copies is made into its segments — unless they overlap or no longer match it', async () => {
  const { flows } = await collections();
  const now = new Date();
  const old = async (slug: string, steps: Step[], segs: { slug: string; range: [number, number]; steps?: Step[] }[]) => {
    const ids = withIds(steps);
    await saveSteps(slug, ids);
    for (const s of segs) {
      await flows.insertOne({
        app: 'shop', slug: s.slug, title: s.slug, intent: s.slug, kind: 'segment', from: { flow: slug, steps: s.range }, preconditions: [], outcome: '',
        destructive: false, corrections: [], recording: 'x', startUrl: u, requiresSession: false, steps: s.steps ?? ids.slice(...s.range), searchText: s.slug, createdAt: now, updatedAt: now,
      });
    }
  };
  const three = [step('goto', undefined, u), step('click', 'A'), step('click', 'B'), step('click', 'C')];
  await old('tiled', three, [{ slug: 'tiled-a', range: [0, 2] }, { slug: 'tiled-c', range: [3, 4] }]);
  await old('overlapping', three, [{ slug: 'ov-a', range: [0, 3] }, { slug: 'ov-b', range: [2, 4] }]);
  await old('drifted', three, [{ slug: 'dr-a', range: [0, 2], steps: [step('goto', undefined, u), step('click', 'Z')] }]);
  await distilledToParts();
  const tiled = (await flows.findOne({ app: 'shop', slug: 'tiled' }))!;
  assert.deepEqual(tiled.parts!.map((p) => ('flow' in p ? p.flow : p.steps.map((s) => s.name))), ['tiled-a', ['B'], 'tiled-c']);
  assert.deepEqual(tiled.steps, []);
  for (const slug of ['overlapping', 'drifted']) {
    const f = (await flows.findOne({ app: 'shop', slug }))!;
    assert.equal(f.parts, undefined, `${slug} keeps its own steps`);
    assert.equal(f.steps.length, 4);
  }
});
