/**
 * Agent sessions: exploring through Understudy, one step at a time, and keeping
 * what worked as a flow. Needs local MongoDB and Playwright's Chromium.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.MONGODB_DB = 'understudy_test_session';
process.env.EMBED_URL = '';
process.env.EMBED_MODEL = '';
process.env.EMBED_KEY = '';

const { connect, close, collections } = await import('../src/store/db.js');
const { startSession, step, look, saveSession, closeSession, closeAllSessions, suggest } = await import('../src/flows/session.js');
const { parseOutline, diffOutline } = await import('../src/core/outline.js');
const { recall } = await import('../src/memory/recall.js');
import { startFixtureApp, type FixtureApp } from './fixture-app.js';

let shop: FixtureApp;
const values = { 'SECRET.password': 'not-a-real-password' };

async function wipe() {
  const d = await connect();
  for (const c of await d.listCollections({}, { nameOnly: true }).toArray()) await d.collection(c.name).drop();
}
before(async () => { shop = await startFixtureApp(); await wipe(); });
after(async () => { try { await closeAllSessions(); await wipe(); } finally { await close(); await shop.close(); } });

test('outline: controls with their group, state and options — never what was typed', () => {
  const tree = [
    '- heading "Intake" [level=1]',
    '- textbox "Name": Jane Doe',
    '- radiogroup "Do you have an active bundle?":',
    '  - radio "Yes" [checked]',
    '  - radio "No"',
    '- combobox "Which bundle?":',
    '  - option "Starter"',
    '  - option "Family" [selected]',
    '- button "Continue" [disabled]',
    '- status: Saved',
  ].join('\n');
  const o = parseOutline(tree);
  assert.deepEqual(o, [
    { role: 'heading', name: 'Intake' },
    { role: 'textbox', name: 'Name' },
    { role: 'radio', name: 'Yes', group: 'Do you have an active bundle?', state: ['checked'] },
    { role: 'radio', name: 'No', group: 'Do you have an active bundle?' },
    { role: 'combobox', name: 'Which bundle?', options: ['Starter', 'Family*'] },
    { role: 'button', name: 'Continue', state: ['disabled'] },
    { role: 'status', text: 'Saved' },
  ]);
  assert.ok(!JSON.stringify(o).includes('Jane'), 'a field value is never kept');

  const d = diffOutline(o.slice(0, 4), [...o.slice(0, 2), { ...o[2]!, state: [] }, o[3]!, o[4]!]);
  assert.deepEqual(d.appeared, ['combobox "Which bundle?" options: "Starter", "Family*"']);
  assert.deepEqual(d.changed, ['radio "Yes" in "Do you have an active bundle?": now no state']);
  assert.deepEqual(d.gone, []);
});

test('explore, then keep what worked: a follow-up question shows up as a change, failed attempts are never saved', { timeout: 120_000 }, async () => {
  const started = await startSession({ app: 'shop', url: shop.url, values });
  const id = started.session;
  try {
    assert.ok(started.page.controls.includes('textbox "Username"'), started.page.controls.join('\n'));

    await assert.rejects(step(id, { action: 'fill', role: 'textbox', name: 'Password', value: 'hunter2' }), /looks like a password field — pass valueRef "SECRET.password"/);
    assert.equal((await step(id, { action: 'fill', role: 'textbox', name: 'Username', value: 'demo' })).ok, true);
    assert.equal((await step(id, { action: 'fill', role: 'textbox', name: 'Password', valueRef: 'SECRET.password' })).ok, true);
    const signedIn = await step(id, { action: 'click', role: 'button', name: 'Log in' });
    assert.equal(signedIn.ok, true, JSON.stringify(signedIn));
    assert.equal(signedIn.newPage, true);
    assert.ok(signedIn.appeared?.includes('heading "Shop"'), JSON.stringify(signedIn));

    const wrong = await step(id, { action: 'click', role: 'link', name: 'Wishlist' });
    assert.equal(wrong.ok, false, 'a step that does not work says so');
    assert.match(wrong.error!, /matched no elements/);

    await step(id, { action: 'goto', value: `${shop.url}intake` });
    const yes = await step(id, { action: 'check', role: 'radio', name: 'Yes' });
    assert.equal(yes.ok, true, JSON.stringify(yes));
    assert.ok(yes.appeared?.some((c) => c.startsWith('combobox "Which bundle?"')), `the follow-up question: ${JSON.stringify(yes)}`);
    assert.ok(yes.changed?.some((c) => c.startsWith('button "Continue"')), 'Continue is no longer disabled');
    assert.equal((await step(id, { action: 'select', role: 'combobox', name: 'Which bundle?', value: 'Family' })).ok, true);

    const only = await look(id, 'bundle');
    assert.ok(only.controls.every((c) => /bundle/i.test(c)), only.controls.join('\n'));
    assert.match(only.steps.join('\n'), /4 FAILED click/);

    await step(id, { action: 'goto', value: `${shop.url}book` });
    const book = await step(id, { action: 'click', role: 'button', name: 'Book' });
    assert.equal(book.ok, false);
    assert.match(String(book.refused), /commit-shaped control "Book"/);

    // Keep up to the bundle choice: the failed click and the booking page are left out.
    const { out, suggestions } = await saveSession(id, { name: 'Answer the intake', keep: [0, 1, 2, 3, 5, 6, 7] });
    assert.ok(suggestions?.facts?.some((f) => /check radio "Yes" shows: combobox "Which bundle\?"/.test(f.text)), JSON.stringify(suggestions));
    assert.equal(out.saved, true, JSON.stringify(out.saved ? {} : out.proven.result.steps.filter((s) => !s.ok)));
    if (!out.saved) return;
    assert.equal(out.verified, true, 'proven by a replay in a fresh browser');
    assert.equal(out.flow.madeBy, 'agent');
    assert.deepEqual(out.flow.steps.map((s) => s.action), ['goto', 'fill', 'fill', 'click', 'goto', 'check', 'select']);
    assert.equal(out.flow.steps[2]!.valueRef, 'SECRET.password');
    assert.equal(out.flow.steps[2]!.value, undefined, 'no password in memory');

    await assert.rejects(saveSession(id, { name: 'x', keep: [4] }), /step 4 failed in the session/);
  } finally {
    await closeSession(id);
  }
});

test('start along a saved flow: its steps run first — and where one fails, that is the step to repair', { timeout: 120_000 }, async () => {
  const along = await startSession({ app: 'shop', flow: 'answer-the-intake', upTo: 4, values });
  try {
    assert.equal(along.ran, 4);
    assert.equal(along.stoppedAt, undefined);
    assert.ok(along.page.controls.includes('heading "Shop"'), 'signed in, on the shop');
  } finally {
    await closeSession(along.session);
  }

  // The app changed: the radio is gone from the flow's point of view.
  const { flows } = await collections();
  await flows.updateOne({ app: 'shop', slug: 'answer-the-intake' }, { $set: { 'steps.5.name': 'Yes please' } });
  const broken = await startSession({ app: 'shop', flow: 'answer-the-intake', values });
  try {
    assert.equal(broken.stoppedAt?.n, 5);
    assert.equal(broken.stoppedAt?.ok, false);
    assert.match(String(broken.how), /step to repair/);
    // Repair it here, and save it again.
    assert.equal((await step(broken.session, { action: 'check', role: 'radio', name: 'Yes' })).ok, true);
    assert.equal((await step(broken.session, { action: 'select', role: 'combobox', name: 'Which bundle?', value: 'Family' })).ok, true);
    const { out } = await saveSession(broken.session, { name: 'Answer the intake' });
    assert.equal(out.saved, true);
    if (out.saved) assert.equal(out.flow.steps[5]!.name, 'Yes', 'the repaired step replaced the broken one');
  } finally {
    await closeSession(broken.session);
  }

  await assert.rejects(step('nope', { action: 'click', name: 'x' }), /no session nope/);
});

test('nth: taken beside the other fields, as recall shows it, and saved where replay reads it', { timeout: 120_000 }, async () => {
  const s = await startSession({ app: 'shop', url: `${shop.url}intake` });
  try {
    await assert.rejects(step(s.session, { action: 'check', role: 'radio', nth: '1' }), /nth must be a whole number/);
    await assert.rejects(step(s.session, { action: 'check', role: 'radio', nth: 0, hints: { nth: 1 } }), /nth and hints\.nth differ/);
    const second = await step(s.session, { action: 'check', role: 'radio', nth: 1 });
    assert.equal(second.ok, true, JSON.stringify(second));
    const { steps } = await look(s.session);
    assert.match(steps.at(-1)!, /\.nth\(1\)/);
    assert.equal(steps.length, 2, 'the refused steps were never run');
    const { out } = await saveSession(s.session, { name: 'Pick the second answer' });
    assert.equal(out.saved, true, JSON.stringify(out.saved ? {} : out.proven.result.steps.filter((x) => !x.ok)));
    if (out.saved) assert.equal(out.flow.steps[1]!.hints?.nth, 1);
    assert.equal((await recall('shop', 'pick-the-second-answer', { withSteps: true })).steps?.[1]?.nth, 1);
  } finally {
    await closeSession(s.session);
  }
});

test('a step as recall shows it can be sent as it is, login and all', { timeout: 120_000 }, async () => {
  const { steps } = await recall('shop', 'answer-the-intake', { withSteps: true });
  const login = steps!.find((x) => x.placeholder)!;
  assert.equal(login.placeholder, 'SECRET.password');
  const s = await startSession({ app: 'shop', url: shop.url, values });
  try {
    await assert.rejects(step(s.session, { ...login, valueRef: 'SECRET.other' }), /placeholder and valueRef differ/);
    for (const recalled of steps!) {
      const r = await step(s.session, { ...recalled });
      assert.equal(r.ok, true, `${JSON.stringify(recalled)} → ${JSON.stringify(r)}`);
    }
    const { out } = await saveSession(s.session, { name: 'Intake from recall', keep: steps!.map((_, i) => i + 1) });
    assert.equal(out.saved, true, JSON.stringify(out.saved ? {} : out.proven.result.steps.filter((x) => !x.ok)));
    if (!out.saved) return;
    const kept = out.flow.steps.find((x) => x.valueRef)!;
    assert.equal(kept.valueRef, 'SECRET.password');
    assert.ok(out.flow.steps.every((x) => !('placeholder' in x) && !('n' in x)), 'stored in the stored shape');
  } finally {
    await closeSession(s.session);
  }
});

test('a session started with a variant saves to that variant, and the main flow stays as it was', { timeout: 120_000 }, async () => {
  const { flows } = await collections();
  const mainBefore = await flows.findOne({ app: 'shop', slug: 'answer-the-intake', variant: { $exists: false } });
  const s = await startSession({ app: 'shop', flow: 'answer-the-intake', upTo: 5, values, variant: 'pr-7' });
  try {
    assert.equal(s.stoppedAt, undefined);
    assert.equal((await step(s.session, { action: 'check', role: 'radio', name: 'No' })).ok, true);
    const { out } = await saveSession(s.session, { name: 'Answer the intake' });
    assert.equal(out.saved, true);
    if (out.saved) assert.equal(out.flow.variant, 'pr-7');
  } finally {
    await closeSession(s.session);
  }
  const mainAfter = await flows.findOne({ app: 'shop', slug: 'answer-the-intake', variant: { $exists: false } });
  assert.deepEqual(mainAfter!.steps, mainBefore!.steps, 'the main flow is untouched');
  assert.equal((await flows.findOne({ app: 'shop', slug: 'answer-the-intake', variant: 'pr-7' }))!.steps[5]!.name, 'No');
});

test('a page that changed since it was last seen: a session says how, and recall warns about the flow that uses it', { timeout: 120_000 }, async () => {
  assert.equal((await recall('shop', 'answer-the-intake')).pagesChanged, undefined, 'nothing has changed yet');
  shop.set({ intakeV2: true });
  try {
    const s = await startSession({ app: 'shop', url: `${shop.url}intake` });
    try {
      assert.ok(s.sinceLastSeen, 'the session says the page looks different from last time');
      assert.ok(s.sinceLastSeen!.appeared.some((c) => c.includes('Yes, I have one')), JSON.stringify(s.sinceLastSeen));
      assert.ok(s.sinceLastSeen!.gone.some((c) => c.startsWith('radio "Yes" ')), JSON.stringify(s.sinceLastSeen));
    } finally {
      await closeSession(s.session);
    }
    const r = await recall('shop', 'answer-the-intake');
    assert.equal(r.pagesChanged?.[0]?.page, '/intake', JSON.stringify(r.pagesChanged));
    assert.match(r.why, /\/intake has been seen looking different/);
  } finally {
    shop.set({ intakeV2: false });
  }
});

test('suggestions at save: a step that worked on the second try gets a wait, a reveal becomes a fact, a control that stayed disabled may be a state', () => {
  const st = (action: string, name: string, extra: Record<string, unknown> = {}) => ({ action, role: 'button', name, url: 'http://app.test/intake', resolution: 'script-literal', ...extra }) as never;
  const tried = [
    { n: 0, step: st('goto', '', { role: undefined, name: undefined, value: 'http://app.test/' }), ok: true },
    { n: 1, step: st('click', 'Sign in'), ok: false, error: "locator.click: element is not enabled" },
    { n: 2, step: st('click', 'Sign in'), ok: true },
    { n: 3, step: st('check', 'Yes', { role: 'radio', expectedSig: '/intake#abcd1234' }), ok: true, revealed: ['combobox "Which bundle?" options: "Starter", "Family"'] },
    { n: 4, step: st('click', 'Buy bundle'), ok: false, error: 'locator.click: element is not enabled' },
    { n: 5, step: st('click', 'Next'), ok: true },
  ];
  const kept = [tried[0]!, tried[2]!, tried[3]!, tried[5]!];
  const out = suggest(tried as never, kept as never, 0, [{ seq: 3, durationMs: 7200 }], 10_000)!;
  assert.deepEqual(out.waits, [
    { before: 1, step: { action: 'assert', role: 'button', name: 'Sign in', hints: { assert: 'enabled', timeoutMs: 20000 } }, why: out.waits![0]!.why },
    { before: 3, step: { action: 'assert', role: 'button', name: 'Next', hints: { assert: 'enabled', timeoutMs: 15000 } }, why: out.waits![1]!.why },
  ]);
  assert.match(out.waits![0]!.why, /failed at first .* worked when tried again/);
  assert.match(out.waits![1]!.why, /took 7\.2 s of the 10 s/);
  assert.deepEqual(out.facts?.map((f) => f.text), ['On /intake, check radio "Yes" shows: combobox "Which bundle?" options: "Starter", "Family"']);
  assert.deepEqual(out.states?.map((x) => x.control), ['button "Buy bundle"']);

  // Two controls with one name: failing on the first says nothing about the second,
  // and a suggested wait looks at the one the step uses.
  const twins = [
    { n: 0, step: st('click', 'Add', { hints: { nth: 0 } }), ok: false, error: 'locator.click: element is not enabled' },
    { n: 1, step: st('click', 'Add', { hints: { nth: 1 } }), ok: true },
  ];
  assert.equal(suggest(twins as never, [twins[1]!] as never, 0, [], 10_000)?.waits, undefined);
  const slow = suggest(twins as never, [twins[1]!] as never, 0, [{ seq: 0, durationMs: 7200 }], 10_000)!;
  assert.equal((slow.waits![0]!.step.hints as { nth?: number }).nth, 1);
  assert.match(out.how, /Nothing here was written/);
  assert.equal(suggest([tried[0]!] as never, [tried[0]!] as never, 0, [], 10_000), undefined, 'nothing to say: no suggestions at all');
});
