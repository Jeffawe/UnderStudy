/**
 * Variants: a branch's copy of a flow, beside the main one — saving it never
 * touches the main flow, runs with it use it, and promoting it makes it main.
 * Needs local MongoDB and Playwright's Chromium.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.UNDERSTUDY_DB_NAME = 'understudy_test_variants';
process.env.EMBED_URL = '';
process.env.EMBED_MODEL = '';
process.env.EMBED_KEY = '';

const { dropAll, dbChoice, close, collections, ensureSchema } = await import('../src/store/db.js');
const { saveFlow } = await import('../src/flows/save.js');
const { replay } = await import('../src/core/replay.js');
const { buildRecording, rebase } = await import('../src/core/recording.js');
const { recall } = await import('../src/memory/recall.js');
const { start, runGoal } = await import('../src/flows/run-goal.js');
const { pickVariant, checkVariant, promoteVariant, resolveFlow, diffFromMain, dropVariant, nameOldCopies, copyName, mainName } = await import('../src/flows/variants.js');
const { distillRequest } = await import('../src/flows/distill.js');
import { startFixtureApp, type FixtureApp } from './fixture-app.js';

let shop: FixtureApp;
let preview: FixtureApp;
const values = { 'SECRET.password': 'not-a-real-password' };

const wipe = () => dropAll();
before(async () => { shop = await startFixtureApp(); preview = await startFixtureApp(); await wipe(); });
after(async () => { try { await wipe(); } finally { await close(); await shop.close(); await preview.close(); } });

/** Sign in, then click one link on the shop page. */
function recordingTo(link: string) {
  const u = shop.url;
  return buildRecording({ source: 'live', origin: `test-${link}`, appSlug: 'shop', startUrl: u }, [
    { seq: 0, ts: 0, action: 'goto', url: u, resolution: 'synthesized' },
    { seq: 1, ts: 1, action: 'fill', role: 'textbox', name: 'Username', value: 'demo', url: u, resolution: 'accname' },
    { seq: 2, ts: 2, action: 'fill', role: 'textbox', name: 'Password', valueRef: 'SECRET.password', url: u, resolution: 'accname' },
    { seq: 3, ts: 3, action: 'click', role: 'button', name: 'Log in', url: u, resolution: 'accname' },
    { seq: 4, ts: 4, action: 'click', role: 'link', name: link, url: `${u}shop`, resolution: 'accname' },
  ]);
}

async function save(link: string, variant?: string) {
  const rec = recordingTo(link);
  const proof = await replay(rec, { values });
  assert.equal(proof.ok, true, `proving the ${link} flow failed`);
  return saveFlow(rec, proof, { title: 'Open my page', slug: 'open-my-page', ...(variant ? { variant } : {}) });
}

test('pure: which flows a variant sees, names a variant can have, and moving a recording to another address', () => {
  const a1 = { slug: 'a@pr-1', variant: 'pr-1', variantOf: 'a' };
  const found = [{ slug: 'a' }, a1, { slug: 'b' }, { slug: 'b@pr-2', variant: 'pr-2', variantOf: 'b' }];
  assert.deepEqual(pickVariant(found), [{ slug: 'a' }, { slug: 'b' }], 'no variant: main flows only');
  assert.deepEqual(pickVariant(found, 'pr-1'), [a1, { slug: 'b' }], 'its own copy in place of the main one, and no other variant');
  assert.equal(copyName('a', 'feature/x'), 'a@feature/x');
  assert.equal(copyName('a@feature/x', 'feature/x'), 'a@feature/x', 'given the copy\'s own name');
  assert.equal(mainName('a@feature/x', 'feature/x'), 'a');
  assert.equal(checkVariant(' feature/new-intake '), 'feature/new-intake');
  assert.equal(checkVariant(''), undefined);
  assert.throws(() => checkVariant('has space'), /use letters, digits/);

  const rec = buildRecording({ source: 'live', origin: 't', appSlug: 'x', startUrl: 'https://app.test/' }, [
    { seq: 0, ts: 0, action: 'goto', value: 'https://app.test/login', url: 'https://app.test/login', resolution: 'synthesized' },
    { seq: 1, ts: 1, action: 'click', name: 'Pay', url: 'https://checkout.stripe.com/pay', resolution: 'accname' },
    { seq: 2, ts: 2, action: 'wait_url', value: 'https://app.testing.io/x', url: 'https://app.test/done', resolution: 'accname' },
  ]);
  const moved = rebase(rec, 'https://pr-412.preview.dev/anything');
  assert.equal(moved.startUrl, 'https://pr-412.preview.dev/');
  assert.equal(moved.events[0]!.value, 'https://pr-412.preview.dev/login');
  assert.equal(moved.events[1]!.url, 'https://checkout.stripe.com/pay', 'another site stays where it is');
  assert.equal(moved.events[2]!.value, 'https://app.testing.io/x', 'a longer host that starts the same is not the same origin');
  assert.equal(moved.events[2]!.url, 'https://pr-412.preview.dev/done');
});

test('pure: a variant against its main flow — a changed step, an added one, a removed one', () => {
  const step = (action: string, name: string, value?: string) => ({ action, role: 'button', name, ...(value ? { value } : {}), url: 'u', resolution: 'accname' }) as never;
  const main = { steps: [step('click', 'Log in'), step('click', 'Yes'), step('click', 'Next'), step('click', 'Done')] };
  assert.deepEqual(diffFromMain(main, main), []);
  assert.deepEqual(diffFromMain(main, { steps: [step('click', 'Log in'), step('click', 'Yes, I have one'), step('click', 'Next'), step('click', 'Done')] }),
    ['step 1: click button "Yes" → click button "Yes, I have one"']);
  assert.deepEqual(diffFromMain(main, { steps: [step('click', 'Log in'), step('click', 'Yes'), step('click', 'Accept cookies'), step('click', 'Next'), step('click', 'Done')] }),
    ['step 2 added: click button "Accept cookies"'], 'an insertion is one line, not every later step');
  assert.deepEqual(diffFromMain(main, { steps: [step('click', 'Log in'), step('click', 'Next'), step('click', 'Done')] }),
    ['main\'s step 1 removed: click button "Yes"']);
});

test('the old one-flow-per-name index is replaced, so a variant can be saved', { skip: dbChoice().kind !== 'mongodb' && 'MongoDB only' }, async () => {
  const { MongoClient } = await import('mongodb');
  const { target, name } = dbChoice();
  const mongo = new MongoClient(target);
  try {
    const d = mongo.db(name);
    await d.createCollection('flows');
    await d.collection('flows').createIndex({ app: 1, slug: 1 }, { unique: true });
    await ensureSchema();
    assert.equal(await d.collection('flows').indexExists('app_1_slug_1'), false);
    assert.equal(await d.collection('flows').indexExists('app_1_slug_1_variant_1'), true);
  } finally {
    await mongo.close();
  }
});

test('a variant is saved beside the main flow, never over it; recall and runs with the variant use it', { timeout: 120_000 }, async () => {
  const main = await save('Profile');
  const copy = await save('Cart', 'feature/cart');
  assert.equal(copy.variant, 'feature/cart');
  assert.equal(copy.slug, 'open-my-page@feature/cart', 'a copy is a flow with its own name');
  assert.equal(copy.variantOf, 'open-my-page');
  const { flows } = await collections();
  assert.equal((await flows.findOne({ _id: main._id! }))!.steps[4]!.name, 'Profile', 'the main flow is untouched');

  const plain = await recall('shop', 'open-my-page', { withSteps: true });
  assert.equal(plain.best?.variant, undefined);
  assert.deepEqual(plain.best?.variants, ['feature/cart'], 'without asking, it says a branch has its own copy');
  assert.equal(plain.steps?.[4]?.name, 'Profile');
  const onBranch = await recall('shop', 'open-my-page', { withSteps: true, variant: 'feature/cart' });
  assert.equal(onBranch.best?.variant, 'feature/cart');
  assert.equal(onBranch.best?.variants, undefined, 'the copy asked for is not listed again');
  assert.equal(onBranch.steps?.[4]?.name, 'Cart');
  assert.equal((await resolveFlow('shop', 'open-my-page', 'pr-999'))?.variant, undefined, 'a variant with no copy gets the main flow');

  const planned = await start({ app: 'shop', goal: 'open my page', flow: 'open-my-page', variant: 'feature/cart' });
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  const out = await runGoal(planned.runId, { values });
  assert.equal(out.executed.result.ok, true, JSON.stringify(out.executed.result.steps.filter((s) => !s.ok)));
  assert.ok(out.executed.result.sigSequence.at(-1)!.startsWith('/cart'), 'it ran the variant\'s copy');
  const { runs } = await collections();
  const ran = (await runs.findOne({ _id: out.recorded.runId }))!;
  assert.equal(ran.variant, 'feature/cart');
  assert.deepEqual(ran.plan, ['open-my-page@feature/cart'], 'its history is the copy\'s own');
  const byName = await start({ app: 'shop', goal: 'open my page', flow: 'open-my-page@feature/cart', dryRun: true });
  assert.equal(byName.status === 'planned' && byName.flow, 'open-my-page@feature/cart', 'a copy can be run by its own name');

  // History is per variant: the branch's runs don't count for the main flow.
  const mainNow = await recall('shop', 'open-my-page');
  const branchNow = await recall('shop', 'open-my-page', { variant: 'feature/cart' });
  assert.ok(branchNow.best!.lastPassed, 'the branch\'s run is its history');
  assert.equal(mainNow.best!.lastPassed, undefined, 'the main flow has never run — the branch\'s run is not its history');

  await assert.rejects(distillRequest('shop', 'nothing-here'), /no flow/);
  assert.deepEqual(onBranch.differsFromMain, ['step 4: click link "Profile" → click link "Cart"'], 'recall says what the branch changed');
});

test('a copy saved before copies had their own names gets one, and so do its runs', async () => {
  const { flows, runs } = await collections();
  const main = (await flows.findOne({ app: 'shop', slug: 'open-my-page' }))!;
  const { _id, ...rest } = main;
  await flows.insertOne({ ...rest, variant: 'old-branch' });
  await runs.insertOne({ app: 'shop', goal: 'g', mode: 'replay', status: 'passed', variant: 'old-branch', plan: ['open-my-page'], steps: [], sigSequence: [], events: [], findings: [], durationMs: 1, startedAt: new Date() });
  await nameOldCopies();
  const renamed = await flows.findOne({ app: 'shop', variant: 'old-branch' });
  assert.equal(renamed?.slug, 'open-my-page@old-branch');
  assert.equal(renamed?.variantOf, 'open-my-page');
  assert.deepEqual((await runs.findOne({ app: 'shop', variant: 'old-branch' }))?.plan, ['open-my-page@old-branch']);
  await dropVariant('shop', 'open-my-page', 'old-branch');
});

test('drop: the copy is deleted, and the variant uses the main flow again', async () => {
  await save('Cart', 'pr-9');
  assert.equal((await recall('shop', 'open-my-page', { variant: 'pr-9' })).best?.variant, 'pr-9');
  assert.deepEqual(await dropVariant('shop', 'open-my-page', 'pr-9'), { flow: 'open-my-page', variant: 'pr-9', dropped: true });
  const after = await recall('shop', 'open-my-page', { variant: 'pr-9' });
  assert.equal(after.best?.variant, undefined);
  assert.equal(after.differsFromMain, undefined);
  await assert.rejects(dropVariant('shop', 'open-my-page', 'pr-9'), /no variant "pr-9"/);
});

test('baseUrl: the same flows, run against the app at another address', { timeout: 60_000 }, async () => {
  const planned = await start({ app: 'shop', goal: 'open my page', flow: 'open-my-page', baseUrl: preview.url });
  assert.equal(planned.status, 'planned', JSON.stringify(planned));
  const out = await runGoal(planned.runId, { values });
  assert.equal(out.executed.result.ok, true, JSON.stringify(out.executed.result.steps.filter((s) => !s.ok)));
  assert.ok(out.executed.result.steps.slice(1).every((s) => s.at?.startsWith(preview.url)), 'every step ran on the preview');
  await assert.rejects(start({ app: 'shop', goal: 'x', flow: 'open-my-page', baseUrl: 'pr-412' }), /http\(s\) address/);
});

test('promote: the branch merged, so its copy becomes the main flow', async () => {
  const p = await promoteVariant('shop', 'open-my-page', 'feature/cart');
  assert.deepEqual(p, { flow: 'open-my-page', variant: 'feature/cart', replaced: true, staleSegments: [] });
  const { flows } = await collections();
  const all = await flows.find({ app: 'shop', slug: 'open-my-page' }).toArray();
  assert.equal(all.length, 1, 'one flow left');
  assert.equal(await flows.countDocuments({ app: 'shop', variantOf: 'open-my-page' }), 0, 'and no copy');
  assert.equal(all[0]!.variant, undefined);
  assert.equal(all[0]!.variantOf, undefined);
  assert.equal(all[0]!.steps[4]!.name, 'Cart');
  await assert.rejects(promoteVariant('shop', 'open-my-page', 'feature/cart'), /no variant/);
  const segOnly = await distillRequest('shop', 'open-my-page');
  assert.equal(segOnly.flow, 'open-my-page', 'the promoted flow can be distilled');
});
