/** recall's verdict rule and word matching. The meaning cases are real scores from the 2026-11-18 calibration. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { briefStep, stepLine, withWarnings, judge, wordScore, MEANING, WORDS } from '../src/memory/recall.js';
import type { Step } from '../src/store/types.js';

// Scores are from a real calibration; the goals are reworded generically.
test('meaning: real goals from the calibration land on the right side', () => {
  // [top score, runner-up] for goals the corpus DOES know — all must run.
  const known: [string, number, number][] = [
    ['sign in', 0.73, 0.633],
    ['log into my account', 0.756, 0.619],
    ['where should we deliver', 0.755, 0.61],
    ['calculate my order total', 0.776, 0.686],
    ['choose a subscription plan', 0.884, 0.862], // strong, even though the next is close
  ];
  for (const [goal, a, b] of known) assert.equal(judge([a, b], MEANING).verdict, 'known', goal);

  // Goals the corpus does NOT know, that still land near something. None may run.
  const unknown: [string, number, number][] = [
    ['download my invoices', 0.735, 0.709], // scores higher than "sign in" — the margin catches it
    ['message support', 0.72, 0.696],
    ['reorder my last purchase', 0.684, 0.683],
    ['change my password', 0.668, 0.636],
  ];
  for (const [goal, a, b] of unknown) assert.notEqual(judge([a, b], MEANING).verdict, 'known', goal);
});

test('meaning: edge cases', () => {
  assert.equal(judge([], MEANING).verdict, 'unknown');
  assert.equal(judge([0.75], MEANING).verdict, 'unsure', 'one flow and no runner-up: only a strong match counts');
  assert.equal(judge([0.8], MEANING).verdict, 'known');
  assert.equal(judge([0.6, 0.3], MEANING).verdict, 'unknown');
});

test('words: share of the goal found in the flow', () => {
  const cart = { slug: 'open-the-cart', title: 'Open the cart', intent: 'Open the cart' };
  assert.equal(wordScore('open the cart', cart), 1);
  assert.equal(wordScore('open cart', cart), 1, 'little words ignored');
  assert.equal(wordScore('open the basket', cart), 0.5);
  assert.equal(wordScore('change password', cart), 0);
  assert.equal(judge([1, 0.5], WORDS).verdict, 'known');
  assert.equal(judge([0.5], WORDS).verdict, 'unknown');
});

const step = (s: Partial<Step> & Pick<Step, 'action'>): Step => ({ url: 'http://app.test/', resolution: 'script-literal', ...s });

test('steps for an agent keep what changes the element meant, or what passes', () => {
  assert.deepEqual(
    briefStep(step({ action: 'fill', name: 'Email', exact: true, value: 'a', frameHint: 'pay', hints: { by: 'placeholder', nth: 1, inputType: 'email' } }), 0),
    { n: 0, action: 'fill', name: 'Email', exact: true, frameHint: 'pay', nth: 1, value: 'a', hints: { by: 'placeholder' } },
  );
  assert.deepEqual(
    briefStep(step({ action: 'assert', role: 'checkbox', name: 'Terms', hints: { assert: 'unchecked' } }), 1).hints,
    { assert: 'unchecked' },
  );
  assert.deepEqual(
    briefStep(step({ action: 'human', value: 'approve it', hints: { untilText: 'Approved' } }), 2).hints,
    { untilText: 'Approved' },
  );
});

test('steps for an agent: a test id comes along with role and name, css does not', () => {
  const b = briefStep(step({ action: 'click', role: 'button', name: 'Add to cart', testId: 'add-bag', testIdAttr: 'data-test', css: 'div > button' }), 0);
  assert.equal(b.testId, 'add-bag');
  assert.equal(b.testIdAttr, 'data-test');
  assert.equal(b.css, undefined);
});

test('steps for an agent: an old forced click is not a login value', () => {
  const b = briefStep(step({ action: 'click', css: 'label', valueRef: '{ force: true }' }), 0);
  assert.equal(b.placeholder, undefined);
  assert.deepEqual(b.hints, { force: true });
});

test('recall --steps shows what changes the element meant, or what passes', () => {
  const line = (s: Partial<Step> & Pick<Step, 'action'>) => stepLine(briefStep(step(s), 0)).replace(/^\s*0\s+\S+\s*/, '');
  assert.equal(
    line({ action: 'fill', name: 'Email', exact: true, valueRef: 'USER.email', frameHint: 'pay', hints: { by: 'placeholder', nth: 1 } }),
    'placeholder "Email" in frame pay (#1) (exact) = <USER.email>',
  );
  assert.equal(line({ action: 'assert', role: 'checkbox', name: 'Terms', hints: { assert: 'unchecked' } }), 'checkbox "Terms" unchecked');
  assert.equal(
    line({ action: 'assert', role: 'heading', name: 'Order', value: 'paid', hints: { assert: 'contains', valueRegex: true, valueFlags: 'i', scope: ['role=main'] } }),
    'heading "Order" inside role=main contains = /paid/i',
  );
  assert.equal(line({ action: 'human', value: 'approve it', hints: { untilText: 'Approved' } }), '= "approve it" until the page shows "Approved"');
  assert.equal(line({ action: 'wait_response', value: '/api/visits', hints: { method: 'POST', status: 201 } }), 'POST /api/visits → 201');
});

test('a known flow whose last run failed says so, instead of sounding sure', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  const base = { slug: 'book-a-visit', title: 'Book a visit', kind: 'recording' as const, madeBy: 'user' as const, proven: true, score: 0.9, destructive: false, requiresSession: false };
  assert.equal(withWarnings('strong match', { ...base, lastPassed: '2026-11-29T12:00:00Z' }, now), 'strong match');
  const stale = withWarnings('strong match', { ...base, lastPassed: '2026-11-20T12:00:00Z', lastFailed: { at: '2026-11-30T09:00:00Z', step: 4, error: 'matched no elements' } }, now);
  assert.match(stale, /last run failed 3 hours ago, at its step 4 \(matched no elements\); it last passed 10 days ago/);
  assert.equal(withWarnings('m', { ...base, lastPassed: '2026-11-30T10:00:00Z', lastFailed: { at: '2026-11-29T10:00:00Z', step: 1 } }, now), 'm', 'a pass since the failure clears it');
  assert.match(withWarnings('m', { ...base, lastPassed: '2026-11-30T10:00:00Z', pathNotAccepted: true }, now), /changed path/);
});
