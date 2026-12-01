/**
 * Changing what memory holds without re-recording it: step edits (a repair in
 * one call), `{{variables}}` with defaults (one flow, any pick), and flows
 * that extend another (follow-ups that share its steps by reference).
 * Needs local MongoDB and Playwright's Chromium.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.MONGODB_DB = 'understudy_test_edit';
process.env.EMBED_URL = '';
process.env.EMBED_MODEL = '';
process.env.EMBED_KEY = '';

const { connect, close, collections } = await import('../src/store/db.js');
const { saveFlow, editFlow, proveFlow, proveAndSave, recordingFrom } = await import('../src/flows/save.js');
const { replay } = await import('../src/core/replay.js');
const { buildRecording } = await import('../src/core/recording.js');
const { recall } = await import('../src/memory/recall.js');
const { execute } = await import('../src/flows/execute.js');
const { varsOf, fillText, bindStep, matchTemplate, overridesOf } = await import('../src/core/vars.js');
const { withIds } = await import('../src/core/step-ids.js');
const { applyEdits } = await import('../src/flows/steps.js');
const { alignToBase, rebuild, extendRecording } = await import('../src/flows/extend.js');
import type { Step } from '../src/store/types.js';
import { startFixtureApp, type FixtureApp } from './fixture-app.js';

let shop: FixtureApp;

async function wipe() {
  const d = await connect();
  for (const c of await d.listCollections({}, { nameOnly: true }).toArray()) await d.collection(c.name).drop();
}
before(async () => { shop = await startFixtureApp(); await wipe(); });
after(async () => { try { await wipe(); } finally { await close(); await shop.close(); } });

const step = (action: Step['action'], fields: Partial<Step> = {}): Step => ({ action, url: 'http://x/', resolution: 'accname', ...fields });

/** The intake form: answer Yes, maybe pick a bundle, Continue. */
function intake(origin: string, bundle?: string) {
  const u = `${shop.url}intake`;
  const events = [
    { action: 'goto' as const, value: u, url: u, resolution: 'synthesized' as const },
    { action: 'check' as const, role: 'radio', name: 'Yes', exact: true, url: u, resolution: 'accname' as const },
    ...(bundle ? [{ action: 'select' as const, role: 'combobox', name: 'Which bundle?', value: bundle, url: u, resolution: 'accname' as const }] : []),
    { action: 'click' as const, role: 'button', name: 'Continue', url: u, resolution: 'accname' as const },
  ].map((e, i) => ({ ...e, seq: i, ts: i }));
  return buildRecording({ source: 'live', origin, appSlug: 'shop', startUrl: u }, events);
}

async function saveProven(rec: ReturnType<typeof intake>, title: string, slug: string) {
  const proof = await replay(rec);
  assert.equal(proof.ok, true, `proving ${slug} failed: ${proof.steps.find((s) => !s.ok)?.error}`);
  return saveFlow(rec, proof, { title, slug });
}

test('pure: variables — which a step uses, filling them, and reading them back out of a recording', () => {
  const steps = [step('select', { name: 'Which bundle?', value: '{{bundle}}' }), step('assert', { name: 'Welcome, {{member}} ({{bundle}})' })];
  assert.deepEqual(varsOf(steps), ['bundle', 'member']);
  assert.equal(fillText('Welcome, {{ member }}', { member: 'Ada' }), 'Welcome, Ada', 'spaces inside the braces are fine');
  assert.throws(() => fillText('{{member}}', {}), /no value for \{\{member\}\}/);
  assert.equal(fillText('{{member}}', {}, true), '{{member}}', 'lenient leaves it as written');
  const plain = step('click', { name: 'Next' });
  assert.equal(bindStep(plain, { bundle: 'x' }), plain, 'a step with no variables is the same object');
  assert.deepEqual(bindStep(steps[0]!, { bundle: 'Starter' }).value, 'Starter');

  assert.deepEqual(matchTemplate('{{bundle}} bundle', 'Family bundle'), { bundle: 'Family' });
  assert.deepEqual(matchTemplate('{{a}} and {{a}}', 'x and x'), { a: 'x' }, 'a variable used twice');
  assert.equal(matchTemplate('{{a}} and {{a}}', 'x and y'), null, 'must take one value');
  assert.equal(matchTemplate('Price (1.00)', 'Price (1x00)'), null, 'the rest is literal, not a pattern');
  assert.deepEqual(matchTemplate('Next', 'Next'), {});

  assert.deepEqual(overridesOf(['member', 'bundle'], { bundle: 'Family', member: 'Ada' }, { bundle: 'Starter', member: 'Ada', 'SECRET.password': 'x' }), { bundle: 'Starter' },
    'only what differs from the defaults, and never a login value');
});

test('pure: step ids stay with their steps when a flow is saved again', () => {
  const first = withIds([step('goto', { value: 'http://x/' }), step('click', { name: 'A' }), step('click', { name: 'B' })]);
  assert.equal(new Set(first.map((s) => s.id)).size, 3);
  // Re-recorded, with a step added in the middle: the old steps keep their ids.
  const again = withIds([step('goto', { value: 'http://x/' }), step('click', { name: 'A' }), step('click', { name: 'New' }), step('click', { name: 'B' })], first);
  assert.equal(again[0]!.id, first[0]!.id);
  assert.equal(again[1]!.id, first[1]!.id);
  assert.equal(again[3]!.id, first[2]!.id);
  assert.ok(again[2]!.id && !first.some((s) => s.id === again[2]!.id), 'the new step gets a new id');
  const twice = withIds([{ ...first[1]! }, { ...first[1]! }]);
  assert.notEqual(twice[0]!.id, twice[1]!.id, 'never the same id twice');
});

test('pure: edits — by index or id, all numbered as the flow is now, every problem at once', () => {
  const steps = withIds([step('goto', { value: 'http://x/' }), step('click', { role: 'button', name: 'Old' }), step('click', { name: 'Gone' }), step('fill', { role: 'textbox', name: 'Name', value: 'Ada' })]);
  const wait = step('wait_text', { value: 'Ready', resolution: 'synthesized' });
  const out = applyEdits(steps, [
    { at: 1, set: { name: 'New', exact: true } },
    { at: steps[2]!.id!, remove: true },
    { at: 3, set: { value: '{{member}}' } },
  ], [{ before: 3, step: wait }]);
  assert.deepEqual(out.problems, []);
  assert.deepEqual(out.steps.map((s) => s.name ?? s.action), ['goto', 'New', 'wait_text', 'Name']);
  assert.equal(out.steps[1]!.exact, true);
  assert.equal(out.steps[1]!.id, steps[1]!.id, 'a changed step keeps its id');
  assert.equal(out.steps[3]!.value, '{{member}}');
  assert.deepEqual(out.origin, [0, 1, undefined, 3], 'where each step was before');
  assert.ok(out.steps[2]!.id, 'an added step gets an id');

  const bad = applyEdits(steps, [
    { at: 9, remove: true },
    { at: 1, set: { name: 'x' } }, { at: 1, remove: true },
    { at: 2, set: { role: 'button' }, remove: true },
    { at: 3, set: { valueRef: 'SECRET.x' } },
    { at: 0, set: { url: 'http://elsewhere/' } },
  ]);
  assert.equal(bad.steps, steps, 'nothing changes');
  assert.equal(bad.problems.length, 5);
  assert.match(bad.problems.join('\n'), /no step 9/);
  assert.match(bad.problems.join('\n'), /step 1 is edited twice/);
  assert.match(bad.problems.join('\n'), /set .* or remove: true — one of them/);
  assert.match(bad.problems.join('\n'), /both value and valueRef/);
  assert.match(bad.problems.join('\n'), /can't change url/);

  const secret = applyEdits(withIds([step('fill', { role: 'textbox', name: 'Password', valueRef: 'SECRET.password' })]), [{ at: 0, set: { value: 'hunter2', valueRef: null } }]);
  assert.match(secret.problems[0]!, /looks like a password field/, 'a password never becomes a stored value');
});

test('pure: lining a recording up against the flow it extends, and rebuilding when that flow changes', () => {
  const base = { slug: 'answer', steps: withIds([step('goto', { value: 'http://x/intake' }), step('check', { role: 'radio', name: '{{answer}}' }), step('click', { role: 'button', name: 'Continue' })]), vars: { answer: 'Yes' } };
  const got = [step('goto', { value: 'http://x/intake' }), step('check', { role: 'radio', name: 'Yes' }), step('select', { role: 'combobox', name: 'Which bundle?', value: 'Family' }), step('click', { role: 'button', name: 'Continue' })];
  const a = alignToBase(base, got);
  assert.deepEqual(a.problems, []);
  assert.deepEqual(a.caught, { answer: 'Yes' }, 'the recording says what the base\'s variable was');
  assert.deepEqual(a.steps.map((s) => s.id), [base.steps[0]!.id, base.steps[1]!.id, undefined, base.steps[2]!.id], 'the base\'s own steps, and one of its own');
  assert.equal(a.steps[1]!.name, '{{answer}}', 'the base step as written, variable and all');

  const skips = alignToBase(base, [got[0]!, got[2]!, got[3]!]);
  assert.match(skips.problems[0]!, /doesn't do this step of 'answer': 1 check radio "\{\{answer\}\}"/);

  const child = { steps: withIds(a.steps), extends: { flow: 'answer', inherited: a.inherited } };
  const own = child.steps[2]!;
  // The base gets a check added before Continue: the child's own step stays after "Yes".
  const changed = { steps: withIds([...base.steps.slice(0, 2), step('wait_text', { value: 'Which bundle?' }), base.steps[2]!]), vars: base.vars };
  const next = rebuild(changed, child);
  assert.deepEqual(next.lost, []);
  assert.deepEqual(next.steps.map((s) => s.name ?? s.action), ['goto', '{{answer}}', 'Which bundle?', 'wait_text', 'Continue']);
  assert.equal(next.steps[2], own);
  assert.deepEqual(next.vars, { answer: 'Yes' });
  // The base drops "Yes": the child's step has nowhere to go, and nothing is guessed.
  const without = { steps: [base.steps[0]!, base.steps[2]!] };
  assert.deepEqual(rebuild(without, child).lost, [base.steps[1]!.id]);
});

test('a repair is one edit: the app renamed an answer, the step is changed, and a replay proves it', { timeout: 90_000 }, async () => {
  shop.set({ intakeV2: false });
  await saveProven(intake('repair', 'Family'), 'Answer the intake', 'answer-the-intake');
  shop.set({ intakeV2: true });
  const broken = await proveFlow('shop', 'answer-the-intake');
  assert.equal(broken.result.ok, false, 'the deploy broke it');

  const { flows } = await collections();
  const yes = (await flows.findOne({ app: 'shop', slug: 'answer-the-intake' }))!.steps[1]!;
  const edited = await editFlow('shop', 'answer-the-intake', { edit: [{ at: yes.id!, set: { name: 'Yes, I have one' } }] });
  assert.equal(edited.proven, false);
  assert.match(edited.unprovenBecause!, /edited: 1 step\(s\) changed/);
  assert.equal(edited.steps[1]!.id, yes.id, 'the same step, by id');
  const fixed = await proveFlow('shop', 'answer-the-intake');
  assert.equal(fixed.result.ok, true, fixed.result.steps.find((s) => !s.ok)?.error);
  assert.notEqual(fixed.flow.proven, false, 'proven again');
  shop.set({ intakeV2: false });
});

test('a variable: one flow picks any bundle, the default is what it was proven with, and other picks are their own history', { timeout: 120_000 }, async () => {
  await saveProven(intake('vars', 'Family'), 'Pick a bundle', 'pick-a-bundle');
  await assert.rejects(editFlow('shop', 'pick-a-bundle', { edit: [{ at: 2, set: { value: '{{bundle}}' } }] }), /\{\{bundle\}\} has no default/);
  await assert.rejects(editFlow('shop', 'pick-a-bundle', { vars: { bundel: 'Family' } }), /vars\.bundel: no step uses \{\{bundel\}\}/, 'a misspelt name is caught');

  const flow = await editFlow('shop', 'pick-a-bundle', { edit: [{ at: 2, set: { value: '{{bundle}}' } }], vars: { bundle: 'Family' } });
  assert.deepEqual(flow.vars, { bundle: 'Family' });
  const proved = await proveFlow('shop', 'pick-a-bundle');
  assert.equal(proved.result.ok, true);
  assert.notEqual(proved.flow.proven, false, 'proven with its default');

  const r = await recall('shop', 'pick-a-bundle', { withSteps: true });
  assert.deepEqual(r.vars, { bundle: 'Family' }, 'recall says which values a run may pass');
  assert.equal(r.steps![2]!.value, '{{bundle}}');

  const other = await execute(recordingFrom(flow), { values: { bundle: 'Starter', bundel: 'x' } });
  assert.equal(other.result.ok, true, 'Starter works too');
  assert.deepEqual(other.vars, { bundle: 'Starter' });
  assert.deepEqual(other.unusedValues, ['bundel'], 'a value no step uses is reported, not silently ignored');

  const missing = await execute(recordingFrom(flow), { values: { bundle: 'Premium' } });
  assert.equal(missing.result.ok, false, 'there is no Premium');
  const { recordRun } = await import('../src/flows/runs.js');
  await recordRun({ app: 'shop', flow: 'pick-a-bundle', result: missing.result, steps: flow.steps, vars: missing.vars! });
  const { runs } = await collections();
  assert.deepEqual((await runs.find({ app: 'shop', plan: ['pick-a-bundle'] }).sort({ startedAt: -1 }).limit(1).next())?.vars, { bundle: 'Premium' });
  const stale = await recall('shop', 'pick-a-bundle');
  assert.match(stale.why, /last run with bundle="Premium" failed/, 'which pick broke, not just that something did');
});

test('a flow that extends another: its own steps go between that flow\'s, and follow it when it changes', { timeout: 150_000 }, async () => {
  const { flows } = await collections();
  await saveProven(intake('base'), 'Answer yes', 'answer-yes');

  const missing = intake('skips', 'Starter');
  missing.events.splice(1, 1); // never answers Yes
  await assert.rejects(extendRecording(missing, 'answer-yes', { slug: 'answer-with-bundle' }), /doesn't do this step of 'answer-yes': 1 check radio "Yes"/);

  const ext = await extendRecording(intake('child', 'Starter'), 'answer-yes', { slug: 'answer-with-bundle' });
  const out = await proveAndSave(ext.recording, { title: 'Answer with a bundle', slug: 'answer-with-bundle', extends: ext.extends });
  assert.equal(out.saved, true);
  const child = out.saved ? out.flow : undefined;
  const base = (await flows.findOne({ app: 'shop', slug: 'answer-yes' }))!;
  assert.deepEqual(child!.extends?.inherited, base.steps.map((s) => s.id));
  assert.deepEqual(child!.steps.map((s) => s.name ?? s.action), ['goto', 'Yes', 'Which bundle?', 'Continue']);
  const r = await recall('shop', 'answer-with-bundle', { withSteps: true });
  assert.equal(r.extends, 'answer-yes');
  assert.deepEqual(r.steps!.map((s) => s.from ?? 'own'), ['answer-yes', 'answer-yes', 'own', 'answer-yes']);

  // Cut into segments: when the base changes, they keep their steps.
  const { saveDistilled } = await import('../src/flows/distill.js');
  await saveDistilled('shop', 'answer-with-bundle', {
    intent: 'answer with a bundle', outcome: 'answered', preconditions: [],
    segments: [{ slug: 'say-yes', title: 'Say yes', intent: 'say yes', stepRange: [0, 2] }, { slug: 'pick-and-go-on', title: 'Pick and go on', intent: 'pick', stepRange: [2, 4] }],
  });

  // One level only.
  await assert.rejects(extendRecording(intake('grandchild', 'Starter'), 'answer-with-bundle', { slug: 'deeper' }), /extends 'answer-yes' itself/);
  // Its inherited steps are the base's to change.
  await assert.rejects(editFlow('shop', 'answer-with-bundle', { edit: [{ at: 3, remove: true }] }), /step 3 comes from 'answer-yes'/);

  // The base changes: the child is rebuilt, with its own step still after "Yes", and must be proven again.
  await editFlow('shop', 'answer-yes', { add: [{ before: 2, step: { action: 'assert', role: 'button', name: 'Continue', hints: { assert: 'enabled' } } }] });
  const rebuilt = (await flows.findOne({ app: 'shop', slug: 'answer-with-bundle' }))!;
  assert.deepEqual(rebuilt.steps.map((s) => s.name ?? s.action), ['goto', 'Yes', 'Which bundle?', 'Continue', 'Continue']);
  assert.equal(rebuilt.steps[3]!.action, 'assert');
  assert.equal(rebuilt.proven, false);
  assert.match(rebuilt.unprovenBecause!, /'answer-yes', the flow it extends, changed/);
  const sayYes = (await flows.findOne({ app: 'shop', slug: 'say-yes' }))!;
  const pick = (await flows.findOne({ app: 'shop', slug: 'pick-and-go-on' }))!;
  assert.deepEqual(sayYes.from!.steps, [0, 2]);
  assert.notEqual(sayYes.proven, false, 'nothing changed in it');
  assert.deepEqual(pick.from!.steps, [2, 5], 'the base\'s new check landed inside it');
  assert.deepEqual(pick.steps.map((s) => s.action), ['select', 'assert', 'click']);
  assert.equal(pick.proven, false);
  const proved = await proveFlow('shop', 'answer-with-bundle');
  assert.equal(proved.result.ok, true, proved.result.steps.find((s) => !s.ok)?.error);
  assert.notEqual(proved.flow.proven, false);

  // The base loses the step the child's own step comes after: never guessed.
  await editFlow('shop', 'answer-yes', { edit: [{ at: 1, remove: true }] });
  const orphan = (await flows.findOne({ app: 'shop', slug: 'answer-with-bundle' }))!;
  assert.equal(orphan.extends?.lost?.length, 1);
  assert.match(orphan.unprovenBecause!, /no longer has the step/);
  assert.deepEqual(orphan.steps.map((s) => s.name ?? s.action), rebuilt.steps.map((s) => s.name ?? s.action), 'its last steps are kept, not rebuilt without the anchor');
});

test('script import reads `${name}` as a variable, defaulting to the script\'s own const; export writes it back the same way', async () => {
  const { parseScriptSource } = await import('../src/adapters/recorder/script.js');
  const { emitFlow } = await import('../src/flows/emit.js');
  const code = [
    "const bundle = 'Family';",
    "const member = 'Ada';",
    "await page.goto('http://x/intake');",
    "await page.getByRole('radio', { name: `${bundle} bundle` }).check();",
    "await page.getByRole('textbox', { name: 'Member' }).fill(member);",
    "await page.getByRole('combobox', { name: 'Plan' }).selectOption({ label: `${tier}` });",
    "await expect(page.getByRole('heading', { name: `Welcome, ${member}` })).toBeVisible();",
  ].join('\n');
  const { recording, warnings } = parseScriptSource(code, '/tmp/vars.ts', 'shop');
  assert.deepEqual(warnings, []);
  assert.deepEqual(recording.events.map((e) => e.name ?? e.action), ['goto', '{{bundle}} bundle', 'Member', 'Plan', 'Welcome, {{member}}']);
  assert.equal(recording.events[2]!.value, '{{member}}', 'a bare const is the variable too');
  assert.equal(recording.events[3]!.value, '{{tier}}');
  assert.deepEqual(recording.vars, { bundle: 'Family', member: 'Ada' }, 'tier has no const: its value is asked for when it is saved');

  const scoped = parseScriptSource("await page.getByRole('row').filter({ hasText: `${who}` }).getByRole('button', { name: 'Edit' }).click();", '/tmp/s.ts', 'shop');
  assert.match(scoped.warnings.join('\n'), /can't be a variable/, 'a variable that replay would never fill is refused');

  const flow = {
    app: 'shop', slug: 'pick', title: 'Pick', intent: 'pick', destructive: false, requiresSession: false, vars: { bundle: "Family's" },
    steps: [step('goto', { value: 'http://x/intake' }), step('check', { role: 'radio', name: '{{bundle}} bundle (`best`)' })],
  } as unknown as Parameters<typeof emitFlow>[0];
  const out = emitFlow(flow);
  assert.match(out.code, /const bundle = 'Family\\'s';/);
  assert.match(out.code, /name: `\$\{bundle\} bundle \(\\`best\\`\)`/);
  const back = parseScriptSource(out.code, '/tmp/back.ts', 'shop');
  assert.equal(back.recording.events[1]!.name, '{{bundle}} bundle (`best`)', 'exported and read back, it is the same variable');
  assert.deepEqual(back.recording.vars, { bundle: "Family's" });
});

test('pure: a run with other values expects no particular page from the first step they change', async () => {
  const { unexpectFrom } = await import('../src/flows/execute.js');
  const rec = buildRecording({ source: 'live', origin: 'x', appSlug: 'shop', startUrl: 'http://x/' }, [
    { seq: 0, ts: 0, action: 'goto', value: 'http://x/', url: 'http://x/', resolution: 'synthesized', expectedSig: '/#a' },
    { seq: 1, ts: 1, action: 'select', role: 'combobox', name: 'Plan', value: '{{bundle}}', url: 'http://x/', resolution: 'accname', expectedSig: '/#b' },
    { seq: 2, ts: 2, action: 'click', role: 'button', name: 'Go', url: 'http://x/', resolution: 'accname', expectedSig: '/next#c' },
  ]);
  assert.deepEqual(unexpectFrom(rec, ['bundle']).events.map((e) => e.expectedSig), ['/#a', undefined, undefined]);
  assert.equal(unexpectFrom(rec, ['other']), rec, 'a value no step uses changes nothing');
});
