/** The pure parts of flows: destructive check, drift diff, findings, flow ↔ recording. No browser, no database. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { destructiveReason, flowDestructiveReason } from '../src/flows/destructive.js';
import { compareToHistory, driftFinding } from '../src/flows/drift.js';
import { extractFindings, stable, routeOf } from '../src/flows/findings.js';
import { slugify, stepsFrom, recordingFrom } from '../src/flows/save.js';
import { buildRecording } from '../src/core/recording.js';
import type { ReplayResult } from '../src/core/replay.js';
import type { Flow } from '../src/store/types.js';

const url = 'https://shop.test/';

test('destructive: only a committing action on a committing control', () => {
  assert.match(destructiveReason({ action: 'click', name: 'Place order', url })!, /commit-shaped/);
  assert.equal(destructiveReason({ action: 'fill', name: 'Confirm password', url }), null, 'typing is not committing');
  assert.equal(destructiveReason({ action: 'click', name: 'Add to cart', url }), null);
  assert.match(destructiveReason({ action: 'click', name: 'Next', url: 'https://checkout.stripe.com/pay' })!, /payment site/);
  assert.match(flowDestructiveReason([{ action: 'click', name: 'Log in', url }, { action: 'click', name: 'Buy now', url }])!, /^step 1:/);
});

test('destructive: every commit step is named, and facts count toward the first', async () => {
  const { commitSteps } = await import('../src/flows/destructive.js');
  const steps = [
    { action: 'click', name: 'Reserve', url },
    { action: 'click', name: 'Confirm & Submit', url },
    { action: 'click', name: 'Pay Now', url },
  ];
  assert.equal(flowDestructiveReason(steps), 'step 1: commit-shaped control "Confirm & Submit"; step 2: commit-shaped control "Pay Now"');
  assert.deepEqual(commitSteps(steps).map((c) => c.index), [1, 2]);
  const facts = new Map([['reserve', 'reserving holds a real appointment slot']]);
  assert.deepEqual(commitSteps(steps, facts).map((c) => c.index), [0, 1, 2], 'a fact makes "Reserve" the first');
  assert.match(destructiveReason({ action: 'click', name: 'Book', url })!, /commit-shaped/, 'booking commits a real slot');
  assert.equal(destructiveReason({ action: 'click', name: 'Booking history', url }), null);
});

test('a click option stored as a value by older imports: no login value is asked for, and it still forces', async () => {
  const { valueRefsOf, forced } = await import('../src/core/recording.js');
  const legacy = [
    { action: 'check' as const, valueRef: '{ force: true }' },
    { action: 'fill' as const, valueRef: 'SECRET.password' },
  ];
  assert.deepEqual(valueRefsOf(legacy), ['SECRET.password']);
  assert.equal(forced(legacy[0]!), true);
  assert.equal(forced({ action: 'fill', valueRef: '{ force: true }' }), false, 'only actions that never take a value');
  assert.equal(forced({ action: 'click', hints: { force: true } }), true);

  const { emitFlow } = await import('../src/flows/emit.js');
  const now = new Date();
  const flow = {
    app: 'shop', slug: 'agree', title: 'Agree', intent: 'agree', kind: 'recording', preconditions: [], outcome: '',
    destructive: false, corrections: [], recording: 'x', startUrl: url, requiresSession: false, searchText: '', createdAt: now, updatedAt: now,
    steps: [
      { action: 'check', role: 'checkbox', name: 'I agree', valueRef: '{ force: true }', url, resolution: 'script-literal' },
      { action: 'uncheck', role: 'checkbox', name: 'News', hints: { force: true }, url, resolution: 'script-literal' },
    ],
  } as unknown as Flow;
  const pw = emitFlow(flow);
  assert.match(pw.code, /name: 'I agree' \}\)\.check\(\{ force: true \}\)/);
  assert.match(pw.code, /name: 'News' \}\)\.uncheck\(\{ force: true \}\)/, 'uncheck is no longer emitted as a click');
  assert.deepEqual(pw.requiredValues, []);
});

test('drift: first run, same path, a new page, and alternating paths', () => {
  const base = ['/login#a', '/shop#b', '/cart#c'];
  assert.equal(compareToHistory(base, []).firstRun, true);
  assert.equal(compareToHistory(base, [base]).changed, false);

  const withPromo = compareToHistory(['/login#a', '/shop#b', '/promo#d', '/cart#c'], [base]);
  assert.deepEqual(withPromo.added, ['/promo#d']);
  assert.deepEqual(withPromo.removed, []);

  // Same page in another state is a state change, not "gone + new".
  const state = compareToHistory(['/login#a', '/shop#b', '/cart#X'], [base]);
  assert.deepEqual(state.stateChanged, ['/cart#X']);
  assert.deepEqual(state.added, []);

  // A path seen recently isn't new just because the very last run differed.
  const alt = ['/login#a', '/shop#b', '/promo#d', '/cart#c'];
  assert.equal(compareToHistory(alt, [base, alt]).changed, false);

  const f = driftFinding('buy-a-thing', withPromo)!;
  assert.equal(f.kind, 'flow_drift');
  assert.equal(driftFinding('buy-a-thing', withPromo)!.fingerprint, f.fingerprint, 'same drift → same fingerprint');
});

test('findings: same defect fingerprints the same across runs', () => {
  assert.equal(stable('order 12345 failed for 9f1c2d3e-1111-2222-3333-444455556666'), 'order :n failed for :uuid');
  assert.equal(routeOf('https://shop.test/orders/123?x=1'), 'https://shop.test/orders/:id');

  const run = (orderId: number): Pick<ReplayResult, 'signals' | 'steps'> => ({
    signals: [
      { kind: 'http', duringStep: 2, text: 'GET 500', status: 500, url: `https://shop.test/orders/${orderId}` },
      { kind: 'http', duringStep: 2, text: 'GET 500', status: 500, url: `https://shop.test/orders/${orderId}` },
      { kind: 'console', duringStep: 3, text: `widget ${orderId}000 crashed` },
    ],
    steps: [{ seq: 4, action: 'click', ok: true, durationMs: 1, unexpectedPage: { expected: '/cart#c', observed: '/promo#d' } }],
  });
  const a = extractFindings(run(1), 'g');
  const b = extractFindings(run(2), 'g');
  assert.deepEqual(a.map((f) => f.kind), ['network_error', 'console_error', 'flow_drift'], 'duplicate 500 counted once');
  assert.equal(a[0]!.severity, 'high');
  assert.deepEqual(a.map((f) => f.fingerprint), b.map((f) => f.fingerprint));
});

test('flow ↔ recording round trip keeps the steps and records what each step saw', () => {
  const recording = buildRecording({ source: 'live', origin: 'test', appSlug: 'shop', startUrl: url }, [
    { seq: 0, ts: 0, action: 'goto', url, resolution: 'synthesized' },
    { seq: 1, ts: 5, action: 'fill', role: 'textbox', name: 'Password', valueRef: 'SECRET.password', url, resolution: 'accname' },
    { seq: 2, ts: 9, action: 'click', role: 'button', name: 'Log in', url, resolution: 'accname' },
  ]);
  const steps = stepsFrom(recording, { steps: [{ seq: 2, action: 'click', ok: true, durationMs: 1, sig: '/shop#b' }] } as ReplayResult);
  assert.equal(steps.length, 3);
  assert.equal('seq' in steps[0]!, false, 'recorder bookkeeping is dropped');
  assert.equal(steps[1]!.valueRef, 'SECRET.password');
  assert.equal('value' in steps[1]!, false, 'no credential appears');
  assert.equal(steps[2]!.expectedSig, '/shop#b');

  const now = new Date();
  const flow = { app: 'shop', slug: 'log-in', startUrl: url, recording: recording.hash, requiresSession: false, steps, updatedAt: now } as Flow;
  const back = recordingFrom(flow);
  assert.deepEqual(back.events.map((e) => [e.seq, e.action, e.name]), recording.events.map((e) => [e.seq, e.action, e.name]));

  assert.equal(slugify('Log in as a Member!'), 'log-in-as-a-member');
});

test('emit: Playwright and Cypress, credentials from the environment, positions kept', async () => {
  const { emitFlow } = await import('../src/flows/emit.js');
  const now = new Date();
  const flow = {
    app: 'shop', slug: 'log-in', title: 'Log in', intent: 'sign in', kind: 'recording', preconditions: [], outcome: '',
    destructive: false, corrections: [], recording: 'x', startUrl: url, requiresSession: false, searchText: '', createdAt: now, updatedAt: now,
    steps: [
      { action: 'goto', value: url, url, resolution: 'synthesized' },
      { action: 'fill', role: 'textbox', name: 'Password', valueRef: 'SECRET.password', url, resolution: 'accname' },
      { action: 'fill', css: 'div.code input', value: '5', hints: { nth: 1 }, url, resolution: 'accname' },
      { action: 'click', testId: 'go', testIdAttr: 'data-test', url, resolution: 'accname' },
    ],
  } as unknown as Flow;

  const pw = emitFlow(flow);
  assert.match(pw.code, /await page\.goto\('https:\/\/shop\.test\/'\);/);
  assert.match(pw.code, /getByRole\('textbox', \{ name: 'Password' \}\)\.fill\(SECRET_PASSWORD\)/);
  assert.match(pw.code, /const SECRET_PASSWORD = process\.env\.UNDERSTUDY_SECRET_PASSWORD/, 'the same variable replay reads');
  assert.match(pw.code, /locator\('div\.code input'\)\.nth\(1\)\.fill\('5'\)/, 'which of several matching boxes is kept');
  assert.match(pw.code, /locator\('\[data-test="go"\]'\)\.click\(\)/);
  assert.deepEqual(pw.requiredValues, ['SECRET.password']);

  const cy = emitFlow(flow, 'cypress-js');
  assert.match(cy.code, /cy\.visit\('https:\/\/shop\.test\/'\);/);
  assert.match(cy.code, /cy\.get\('div\.code input'\)\.eq\(1\)\.type\('5'\)/);
  assert.ok(cy.warnings.some((w) => /Cypress can't express/.test(w)), 'role + name loss is said out loud');
});

test('import: a script reading process.env becomes an ENV placeholder, found under that same variable', async () => {
  const { parseScript } = await import('../src/adapters/recorder/script.js');
  const { valueEnvNames } = await import('../src/store/settings.js');
  const { writeFile, mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'understudy-import-'));
  try {
    const file = join(dir, 'login.spec.ts');
    await writeFile(file, `import { test } from '@playwright/test';
test('x', async ({ page }) => {
  await page.goto('https://shop.test/');
  await page.getByRole('textbox', { name: 'A' }).fill(process.env.SHOP_PASSWORD!);
  await page.getByRole('textbox', { name: 'B' }).fill(process.env['SHOP_USER'] ?? '');
  await page.getByRole('textbox', { name: 'C' }).fill(MEMBER.email);
});`);
    const { recording } = await parseScript(file, 'shop');
    assert.deepEqual(recording.events.filter((e) => e.valueRef).map((e) => e.valueRef), ['ENV.SHOP_PASSWORD', 'ENV.SHOP_USER', 'MEMBER.email']);
    assert.deepEqual(valueEnvNames('ENV.SHOP_PASSWORD'), ['UNDERSTUDY_ENV_SHOP_PASSWORD', 'SHOP_PASSWORD'], "the script's own variable works too");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a missing login value stops the run before any browser opens', async () => {
  const { execute } = await import('../src/flows/execute.js');
  const recording = buildRecording({ source: 'live', origin: 'test', appSlug: 'shop', startUrl: url }, [
    { seq: 0, ts: 0, action: 'goto', url, resolution: 'synthesized' },
    { seq: 1, ts: 1, action: 'fill', role: 'textbox', name: 'Password', valueRef: 'SECRET.nobody_sets_this', url, resolution: 'accname' },
  ]);
  const t0 = Date.now();
  await assert.rejects(execute(recording), /nothing was run[\s\S]*UNDERSTUDY_SECRET_NOBODY_SETS_THIS/);
  assert.ok(Date.now() - t0 < 1000, 'refused at once — no browser was launched');
});

test('findings keep port numbers, and list the most severe first', async () => {
  assert.equal(stable('GET http://localhost:3000/api/orders/12345 failed'), 'GET http://localhost:3000/api/orders/:n failed');
  const { listFindings } = await import('../src/flows/findings.js');
  const rows = [
    { severity: 'low', occurrences: 8, lastSeen: new Date(2), statement: 'image warning' },
    { severity: 'high', occurrences: 1, lastSeen: new Date(1), statement: 'regression' },
    { severity: 'medium', occurrences: 3, lastSeen: new Date(1), statement: 'a 404' },
  ];
  const coll = { find: () => ({ toArray: async () => [...rows] }) } as never;
  assert.deepEqual((await listFindings(coll, 'shop')).map((f) => f.statement), ['regression', 'a 404', 'image warning'], 'most severe first');
});

test('adding steps by hand: an end check needs role, name and a known kind; a person\'s step needs what they do', async () => {
  const { checkAdditions } = await import('../src/flows/save.js');
  const flow = { startUrl: url, steps: [{ action: 'goto', url, resolution: 'synthesized' }] } as Pick<Flow, 'steps' | 'startUrl'>;
  const ok = checkAdditions(flow, [
    { before: 1, step: { action: 'assert', role: 'checkbox', name: 'Extended care', hints: { assert: 'checked' } } },
    { before: 1, step: { action: 'assert', role: 'status', name: 'Visit', value: 'Waiting', hints: { assert: 'contains' } } },
  ]);
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.steps[0]!.step, { action: 'assert', role: 'checkbox', name: 'Extended care', url, resolution: 'synthesized', hints: { assert: 'checked' } });
  const bad = checkAdditions(flow, [
    { before: 1, step: { action: 'assert', hints: { assert: 'shiny' } } },
    { before: 1, step: { action: 'assert', role: 'heading', name: 'Done', hints: { assert: 'text' } } },
    { before: 1, step: { action: 'human' } },
  ]);
  assert.equal(bad.problems.length, 4, bad.problems.join('\n'));
  assert.match(bad.problems.join('\n'), /needs role and name.*\n.*hints\.assert must be.*\n.*value is required: the text to expect.*\n.*value is required: what the person does/s);
});

test('recall: on a near tie, proven first, then a flow a person recorded ahead of one an agent made', async () => {
  const { rank } = await import('../src/memory/recall.js');
  const m = (slug: string, score: number, madeBy: 'user' | 'agent', proven = true) =>
    ({ slug, title: slug, kind: 'recording', madeBy, proven, score, destructive: false, requiresSession: false }) as const;
  assert.deepEqual(rank([m('agent', 0.801, 'agent'), m('user', 0.8, 'user')]).map((f) => f.slug), ['user', 'agent']);
  assert.deepEqual(rank([m('user', 0.8, 'user', false), m('agent', 0.8, 'agent')]).map((f) => f.slug), ['agent', 'user'], 'proven still comes first');
  assert.deepEqual(rank([m('agent', 0.9, 'agent'), m('user', 0.8, 'user')]).map((f) => f.slug), ['agent', 'user'], 'a clearly better match still wins');
});

test('an old select step that stored its option as a value reference: no login value is asked for, and it picks that option', async () => {
  const { valueRefsOf, literalValue } = await import('../src/core/recording.js');
  const { briefStep } = await import('../src/memory/recall.js');
  const old = { action: 'select' as const, role: 'combobox', name: 'Size', valueRef: "{ label: 'Large' }", url, resolution: 'script-literal' as const };
  assert.deepEqual(valueRefsOf([old]), []);
  assert.equal(literalValue(old), 'Large');
  assert.equal(literalValue({ ...old, valueRef: '{ value: "l" }' }), 'l');
  assert.equal(literalValue({ ...old, valueRef: 'USER.size' }), undefined, 'a real reference stays one');
  assert.equal(briefStep(old, 0).value, 'Large');
});
