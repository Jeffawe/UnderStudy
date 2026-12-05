/**
 * Changing what memory holds without re-recording it: step edits (a repair in
 * one call), `{{variables}}` with defaults (one flow, any pick), and flows
 * that extend another (follow-ups that share its steps by reference).
 * Needs local MongoDB and Playwright's Chromium.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.UNDERSTUDY_DB_NAME = 'understudy_test_edit';
process.env.EMBED_URL = '';
process.env.EMBED_MODEL = '';
process.env.EMBED_KEY = '';

const { dropAll, close, collections } = await import('../src/store/db.js');
const { saveFlow, editFlow, proveFlow, proveAndSave, recordingFrom } = await import('../src/flows/save.js');
const { replay } = await import('../src/core/replay.js');
const { buildRecording } = await import('../src/core/recording.js');
const { recall } = await import('../src/memory/recall.js');
const { execute } = await import('../src/flows/execute.js');
const { varsOf, fillText, bindStep, matchTemplate, overridesOf } = await import('../src/core/vars.js');
const { withIds } = await import('../src/core/step-ids.js');
const { applyEdits } = await import('../src/flows/steps.js');
const { alignToParts, recipeFrom, alignRecording, convertExtends } = await import('../src/flows/parts.js');
const { assemble } = await import('../src/flows/assemble.js');
import type { Step } from '../src/store/types.js';
import { startFixtureApp, type FixtureApp } from './fixture-app.js';

let shop: FixtureApp;

const wipe = () => dropAll();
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

test('pure: lining a recording up against the flows it is built from: each whole, its own steps between, never inside', () => {
  const base = { slug: 'answer', steps: withIds([step('goto', { value: 'http://x/intake' }), step('check', { role: 'radio', name: '{{answer}}' }), step('click', { role: 'button', name: 'Continue' })]), vars: { answer: 'Yes' } };
  const after = [step('goto', { value: 'http://x/intake' }), step('check', { role: 'radio', name: 'Yes' }), step('click', { role: 'button', name: 'Continue' }), step('select', { role: 'combobox', name: 'Which bundle?', value: 'Family' })];
  const a = alignToParts([base], after);
  assert.deepEqual(a.problems, []);
  assert.deepEqual(a.caught, { answer: 'Yes' }, 'the recording says what the part\'s variable was');
  assert.deepEqual(a.steps.map((s) => s.part ?? 'own'), [0, 0, 0, 'own']);
  assert.equal(a.steps[1]!.name, '{{answer}}', 'the part\'s step as written, variable and all');
  const recipe = recipeFrom(a.steps, ['answer']);
  assert.deepEqual(recipe.map((p) => ('flow' in p ? p.flow : p.steps.map((s) => s.name))), ['answer', ['Which bundle?']], 'stored: the part by name, then its own step');

  // Its own step inside the part: a part is used whole.
  const inside = alignToParts([base], [after[0]!, after[1]!, after[3]!, after[2]!]);
  assert.match(inside.problems.join(), /inside 'answer' \(select combobox "Which bundle\?"\) — a part is used whole: distill 'answer' finer/);
  const skips = alignToParts([base], [after[0]!, after[2]!]);
  assert.match(skips.problems[0]!, /doesn't do this step of 'answer': 1 check radio "\{\{answer\}\}"/);
});

test('pure: two parts that share steps (a login in both) are told apart by which part they came from', () => {
  const login = { slug: 'log-in', steps: withIds([step('goto', { value: 'http://x/' }), step('click', { role: 'button', name: 'Log in' })]) };
  const buy = { slug: 'buy', steps: withIds([step('goto', { value: 'http://x/' }), step('click', { role: 'button', name: 'Log in' }), step('click', { role: 'button', name: 'Buy' })]) };
  const got = [...login.steps, step('click', { role: 'link', name: 'Home' }), ...buy.steps].map(({ id: _i, ...s }) => s);
  const a = alignToParts([login, buy], got);
  assert.deepEqual(a.problems, []);
  assert.deepEqual(a.steps.map((s) => s.part ?? 'own'), [0, 0, 'own', 1, 1, 1]);
  assert.deepEqual(recipeFrom(a.steps, ['log-in', 'buy']).map((p) => ('flow' in p ? p.flow : 'own')), ['log-in', 'own', 'buy']);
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

test('a flow built from another stores the recipe; a change to the part runs in it at once, and it and flows built on it must be proven again', { timeout: 200_000 }, async () => {
  const { flows } = await collections();
  await saveProven(intake('base'), 'Answer yes', 'answer-yes');

  // The whole path, recorded: the part's steps, then one of its own.
  const rec = intake('child', 'Starter');
  const pick = rec.events.splice(2, 1)[0]!; // the select, moved after Continue
  rec.events.push({ ...pick, seq: rec.events.length, ts: rec.events.length });
  rec.events.forEach((e, i) => { e.seq = i; e.ts = i; });
  const inside = intake('inside', 'Starter'); // the select between Yes and Continue: inside the part
  await assert.rejects(alignRecording(inside, ['answer-yes'], { slug: 'answer-with-bundle' }), /inside 'answer-yes'/);

  const ext = await alignRecording(rec, ['answer-yes'], { slug: 'answer-with-bundle' });
  const out = await proveAndSave(ext.recording, { title: 'Answer with a bundle', slug: 'answer-with-bundle', parts: ext.parts });
  assert.equal(out.saved, true, JSON.stringify(out.proven?.result.steps.filter((s) => !s.ok)));
  const stored = (await flows.findOne({ app: 'shop', slug: 'answer-with-bundle' }))!;
  assert.deepEqual(stored.steps, [], 'no copies: the recipe is stored');
  assert.deepEqual(stored.parts!.map((p) => ('flow' in p ? p.flow : p.steps.map((s) => s.name))), ['answer-yes', ['Which bundle?']]);
  const r = await recall('shop', 'answer-with-bundle', { withSteps: true });
  assert.deepEqual(r.builtOn, ['answer-yes']);
  assert.deepEqual(r.steps!.map((s) => s.from ?? 'own'), ['answer-yes', 'answer-yes', 'answer-yes', 'own']);

  // Any depth: a flow built on the child, with a check of its own.
  const { buildFromParts } = await import('../src/flows/parts.js');
  const { checkStep } = await import('../src/flows/save.js');
  const grand = await buildFromParts('shop', ['answer-with-bundle', { action: 'assert', role: 'button', name: 'Continue', hints: { assert: 'visible' } }], { slug: 'answer-and-check', ownStep: checkStep });
  assert.equal((await proveAndSave(grand.recording, { title: 'Answer and check', slug: 'answer-and-check', parts: grand.parts })).saved, true);
  // Never built on itself, however far down.
  await assert.rejects(alignRecording(intake('loop'), ['answer-and-check'], { slug: 'answer-yes' }), /can't be built on itself/);
  // Its part's steps are the part's to change.
  await assert.rejects(editFlow('shop', 'answer-with-bundle', { edit: [{ at: 2, remove: true }] }), /step 2 comes from 'answer-yes'/);

  // The part changes: nothing is rebuilt, the flows built on it run the new step at once, and must be proven again.
  await editFlow('shop', 'answer-yes', { add: [{ before: 2, step: { action: 'assert', role: 'button', name: 'Continue', hints: { assert: 'enabled' } } }] });
  for (const slug of ['answer-with-bundle', 'answer-and-check']) {
    const f = (await flows.findOne({ app: 'shop', slug }))!;
    assert.equal(f.proven, false, slug);
    assert.match(f.unprovenBecause!, /which it is built from, changed/);
    assert.deepEqual(f.steps, [], 'still no copies');
  }
  const whole = await assemble((await flows.findOne({ app: 'shop', slug: 'answer-and-check' }))!);
  assert.deepEqual(whole.steps.map((s) => s.name ?? s.action), ['goto', 'Yes', 'Continue', 'Continue', 'Which bundle?', 'Continue'], 'the part\'s new check, two levels up');
  const proved = await proveFlow('shop', 'answer-with-bundle');
  assert.equal(proved.result.ok, true, proved.result.steps.find((s) => !s.ok)?.error);
  assert.notEqual(proved.flow.proven, false);
  // Its own step, edited, stays in its recipe; the part is untouched.
  await editFlow('shop', 'answer-with-bundle', { edit: [{ at: 4, set: { value: 'Family' } }] });
  const edited = (await flows.findOne({ app: 'shop', slug: 'answer-with-bundle' }))!;
  assert.equal(edited.parts!.length, 2);
  assert.equal((await flows.findOne({ app: 'shop', slug: 'answer-yes' }))!.steps.length, 4);
});

test('on a branch, a flow built from parts uses the branch\'s copy of each part that has one — nothing saved twice', async () => {
  const { flows } = await collections();
  const main = (await flows.findOne({ app: 'shop', slug: 'answer-yes' }))!;
  const fake = { ok: true, steps: [], sigSequence: [], signals: [], durationMs: 0 } as never;
  const copy = recordingFrom({ ...main, steps: main.steps.map((s) => (s.name === 'Yes' ? { ...s, name: 'Yes, I have one' } : s)) });
  await saveFlow(copy, fake, { title: 'Answer yes', slug: 'answer-yes', variant: 'pr-1', unproven: 'test copy' });
  const built = (await flows.findOne({ app: 'shop', slug: 'answer-with-bundle' }))!;
  const onMain = await assemble(built);
  const onBranch = await assemble(built, 'pr-1');
  assert.ok(onMain.steps.some((s) => s.name === 'Yes'));
  assert.ok(onBranch.steps.some((s) => s.name === 'Yes, I have one'), 'the branch copy of the part, without a branch copy of the flow');
  assert.ok(onBranch.steps.some((s) => s.name === 'Which bundle?'), 'and its own steps as they are');
  await flows.deleteOne({ app: 'shop', slug: 'answer-yes@pr-1' });
});

test('a flow saved to extend one other before parts existed: built from it now, or (own steps inside it) kept as it was and says so', async () => {
  const { flows } = await collections();
  const base = (await flows.findOne({ app: 'shop', slug: 'answer-yes' }))!;
  const inherited = base.steps.map((s) => s.id!);
  const now = new Date();
  const doc = (slug: string, steps: typeof base.steps) => ({ ...base, _id: undefined, slug, steps, extends: { flow: 'answer-yes', inherited }, createdAt: now }) as never;
  const own = { action: 'wait_text', value: 'Done', url: base.startUrl, resolution: 'synthesized', id: 'own1' } as never;
  const { _id: _a, ...b } = doc('old-after', [...base.steps, own]) as { _id?: unknown };
  const { _id: _c, ...c } = doc('old-inside', [base.steps[0]!, own, ...base.steps.slice(1)]) as { _id?: unknown };
  await flows.insertOne(b as never);
  await flows.insertOne(c as never);
  await convertExtends();
  const after = (await flows.findOne({ app: 'shop', slug: 'old-after' }))!;
  assert.deepEqual(after.parts?.map((p) => ('flow' in p ? p.flow : 'own')), ['answer-yes', 'own']);
  assert.deepEqual(after.steps, []);
  const kept = (await flows.findOne({ app: 'shop', slug: 'old-inside' }))!;
  assert.equal(kept.parts, undefined);
  assert.equal(kept.steps.length, base.steps.length + 1, 'its own steps, kept');
  assert.match(kept.unprovenBecause!, /no longer follows that flow/);
  for (const slug of ['old-after', 'old-inside']) assert.equal((await flows.findOne({ app: 'shop', slug }) as unknown as { extends?: unknown }).extends, undefined);
  for (const slug of ['old-after', 'old-inside']) await flows.deleteOne({ app: 'shop', slug });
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
  const { recording, warnings } = await parseScriptSource(code, '/tmp/vars.ts', 'shop');
  assert.deepEqual(warnings, []);
  assert.deepEqual(recording.events.map((e) => e.name ?? e.action), ['goto', '{{bundle}} bundle', 'Member', 'Plan', 'Welcome, {{member}}']);
  assert.equal(recording.events[2]!.value, '{{member}}', 'a bare const is the variable too');
  assert.equal(recording.events[3]!.value, '{{tier}}');
  assert.deepEqual(recording.vars, { bundle: 'Family', member: 'Ada' }, 'tier has no const: its value is asked for when it is saved');

  const scoped = await parseScriptSource("await page.getByRole('row').filter({ hasText: `${who}` }).getByRole('button', { name: 'Edit' }).click();", '/tmp/s.ts', 'shop');
  assert.match(scoped.warnings.join('\n'), /can't be a variable/, 'a variable that replay would never fill is refused');

  const flow = {
    app: 'shop', slug: 'pick', title: 'Pick', intent: 'pick', destructive: false, requiresSession: false, vars: { bundle: "Family's" },
    steps: [step('goto', { value: 'http://x/intake' }), step('check', { role: 'radio', name: '{{bundle}} bundle (`best`)' })],
  } as unknown as Parameters<typeof emitFlow>[0];
  const out = emitFlow(flow);
  assert.match(out.code, /const bundle = 'Family\\'s';/);
  assert.match(out.code, /name: `\$\{bundle\} bundle \(\\`best\\`\)`/);
  const back = await parseScriptSource(out.code, '/tmp/back.ts', 'shop');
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
