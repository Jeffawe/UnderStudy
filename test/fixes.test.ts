/**
 * Fixes from the 2026-12 agent experiment and an agent's field notes: outlines
 * with ": " in a name, links that aren't commits, emit/save round trips,
 * response waits set up before several actions, pages a step passes through,
 * and recall not trusting an unproven flow on a sliver of score.
 * Needs Playwright's Chromium (for the aria snapshot and replay); no database.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { parseOutline } from '../src/core/outline.js';
import { commitSteps, destructiveReason } from '../src/flows/destructive.js';
import { emitFlow } from '../src/flows/emit.js';
import { parseScript } from '../src/adapters/recorder/script.js';
import { passedThrough } from '../src/core/replay.js';
import { rank, type FlowMatch } from '../src/memory/recall.js';
import type { Flow, Step } from '../src/store/types.js';

let dir: string;
before(async () => { dir = await mkdtemp(join(tmpdir(), 'understudy-fixes-')); });
after(async () => { await rm(dir, { recursive: true, force: true }); });

const url = 'https://shop.test/cart';
const flowOf = (steps: Partial<Step>[], vars?: Record<string, string>) => {
  const now = new Date();
  return {
    app: 'shop', slug: 'f', title: 'F', intent: 'f', kind: 'recording', preconditions: [], outcome: '', destructive: false,
    corrections: [], recording: 'x', startUrl: url, requiresSession: false, searchText: '', createdAt: now, updatedAt: now,
    steps: steps.map((s) => ({ url, resolution: 'script-literal', ...s })), ...(vars ? { vars } : {}),
  } as unknown as Flow;
};

async function importCode(code: string) {
  const file = join(dir, `s${Math.random().toString(36).slice(2)}.spec.ts`);
  await writeFile(file, code);
  return parseScript(file, 'shop', 'https://shop.test/');
}

test('an outline keeps controls whose names hold ": " (Playwright quotes those lines)', async () => {
  const b = await chromium.launch();
  try {
    const p = await b.newPage();
    await p.setContent(`<h2>Step 2: Review</h2>
      <label>Temp <select><option>Normal: 98.6 - 100.4 F</option><option selected>Fever: 100.5+</option></select></label>
      <fieldset><legend>Q: pick one</legend><label><input type=radio name=a checked> Yes: always</label></fieldset>
      <p role="status">Saved: yes</p>`);
    const controls = parseOutline(await p.locator('body').ariaSnapshot());
    const temp = controls.find((c) => c.role === 'combobox');
    assert.deepEqual(temp?.options, ['Normal: 98.6 - 100.4 F', 'Fever: 100.5+*'], JSON.stringify(controls));
    assert.ok(controls.some((c) => c.role === 'heading' && c.name === 'Step 2: Review'));
    assert.ok(controls.some((c) => c.role === 'radio' && c.name === 'Yes: always' && c.group === 'Q: pick one' && c.state?.includes('checked')));
    assert.ok(controls.some((c) => c.role === 'status' && c.text === 'Saved: yes'), 'a quoted value comes back unquoted');
  } finally {
    await b.close();
  }
});

test('a link is never a commit by its words, and "Check out" never is: "Place order" is the commit', () => {
  assert.equal(destructiveReason({ action: 'click', role: 'link', name: 'Check out', url }), null);
  assert.equal(destructiveReason({ action: 'click', role: 'button', name: 'Checkout', url }), null);
  assert.equal(destructiveReason({ action: 'click', role: 'link', name: 'Buy now', url }), null, 'a link goes to the page that buys');
  assert.match(destructiveReason({ action: 'click', role: 'button', name: 'Buy now', url })!, /commit-shaped/);
  assert.match(destructiveReason({ action: 'click', role: 'link', name: 'Next', url: 'https://checkout.stripe.com/pay' })!, /payment site/, 'reaching a payment site still counts');
  const steps = [
    { action: 'click', role: 'link', name: 'Cart' },
    { action: 'click', role: 'link', name: 'Check out' },
    { action: 'fill', role: 'textbox', name: 'Full name' },
    { action: 'click', role: 'button', name: 'Place order' },
  ].map((s) => ({ ...s, url })) as Step[];
  assert.deepEqual(commitSteps(steps).map((c) => c.index), [3]);
});

test('emit writes a regex name as a regex, and it imports back the same', async () => {
  const flow = flowOf([
    { action: 'goto', value: url },
    { action: 'click', role: 'link', name: '^Cart', hints: { nameRegex: true, nameFlags: '' } },
    { action: 'click', name: 'check out', hints: { nameRegex: true, nameFlags: 'i' } },
  ]);
  const { code } = emitFlow(flow);
  assert.match(code, /getByRole\('link', \{ name: \/\^Cart\/ \}\)/);
  assert.match(code, /getByText\(\/check out\/i\)/);
  const back = (await importCode(code)).recording.events;
  assert.equal(back[1]!.name, '^Cart');
  assert.equal(back[1]!.hints?.nameRegex, true);
});

test('emit and save agree: login consts, regex and field response checks, and a wait set up before two clicks', async () => {
  const flow = flowOf([
    { action: 'goto', value: url },
    { action: 'fill', role: 'textbox', name: 'Password', valueRef: 'ENV.MEMBER_PASSWORD' },
    { action: 'click', role: 'button', name: 'Pay' },
    { action: 'click', role: 'button', name: 'Confirm' },
    { action: 'wait_response', value: '\\/api\\/visits', hints: { urlRegex: true, urlFlags: 'i', status: 201, fromActionsBack: 2 } },
    { action: 'click', role: 'button', name: 'Refresh' },
    { action: 'wait_response', value: '/api/visits/*', hints: { field: 'items.0.id', equals: 3 } },
  ]);
  const { code } = emitFlow(flow);
  assert.match(code, /const MEMBER_PASSWORD = process\.env\.MEMBER_PASSWORD/);
  // The first wait is set up before "Pay", two actions back.
  const lines = code.split('\n').map((l) => l.trim());
  const setup = lines.findIndex((l) => l.startsWith('const response4'));
  assert.ok(setup >= 0 && setup < lines.findIndex((l) => l.includes("name: 'Pay'")), code);

  const { recording, warnings, dropped } = await importCode(code);
  assert.deepEqual(dropped, [], JSON.stringify({ dropped, warnings }));
  const ev = recording.events;
  assert.equal(ev.find((e) => e.action === 'fill')!.valueRef, 'ENV.MEMBER_PASSWORD', 'reads the same variable the test did');
  const waits = ev.filter((e) => e.action === 'wait_response');
  assert.equal(waits.length, 2, JSON.stringify(ev));
  assert.equal(waits[0]!.value, '\\/api\\/visits');
  assert.equal(waits[0]!.hints?.urlRegex, true);
  assert.equal(waits[0]!.hints?.status, 201);
  assert.equal(waits[0]!.hints?.fromActionsBack, 2);
  assert.equal(waits[1]!.hints?.field, 'items.0.id');
  assert.equal(waits[1]!.hints?.equals, 3);
  assert.equal(waits[1]!.hints?.fromActionsBack, undefined, 'set up just before its own click');
});

test('a page a step only passes through is part of its path', () => {
  assert.deepEqual(passedThrough('https://shop.test/cart', ['https://shop.test/offer', 'https://shop.test/checkout'], '/checkout'), ['/offer']);
  assert.deepEqual(passedThrough('https://shop.test/login', ['https://shop.test/'], '/'), [], 'one hop is just where it landed');
  assert.deepEqual(passedThrough('about:blank', ['https://shop.test/orders/12', 'https://shop.test/orders/12?x=1'], '/orders/:id'), []);
});

test('replay: a page passed through is in the path, and a wait set up two clicks back sees the first click\'s answer', { timeout: 60_000 }, async () => {
  const { createServer } = await import('node:http');
  const { replay } = await import('../src/core/replay.js');
  const { buildRecording } = await import('../src/core/recording.js');
  const pages: Record<string, string> = {
    '/cart': `<h1>Cart</h1><a href="/offer">Check out</a>
      <button id="a" onclick="fetch('/api/fast',{method:'POST'})">Save</button><button onclick="">Next</button>
      <label>Size <select><option>Small: 8 oz</option><option>Large: 16 oz</option></select></label>`,
    '/offer': `<h1>Before you go</h1><script>setTimeout(() => location.replace('/checkout'), 300)</script>`,
    '/checkout': `<h1>Checkout</h1>`,
  };
  const server = createServer((req, res) => {
    if (req.url === '/api/fast') { res.writeHead(201, { 'content-type': 'application/json' }).end('{"ok":true}'); return; }
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>t</title>${pages[req.url ?? ''] ?? '<h1>404</h1>'}`);
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const cart = `${base}/cart`;
    const ev = (seq: number, e: Partial<Step>) => ({ seq, ts: seq, url: cart, resolution: 'script-literal', ...e }) as never;
    const rec = buildRecording({ source: 'script', origin: 'test', appSlug: 'shop', startUrl: cart }, [
      ev(0, { action: 'goto', value: cart }),
      ev(1, { action: 'click', role: 'button', name: 'Save' }),
      ev(2, { action: 'click', role: 'button', name: 'Next' }),
      ev(3, { action: 'wait_response', value: '/api/fast', hints: { status: 201, fromActionsBack: 2 } as never }),
      ev(4, { action: 'select', role: 'combobox', name: 'Size', value: 'Large: 16 oz' }),
      ev(5, { action: 'click', role: 'link', name: 'Check out' }),
      ev(6, { action: 'assert', role: 'heading', name: 'Checkout', hints: { assert: 'visible' } as never }),
    ]);
    const r = await replay(rec, { timeoutMs: 5000 });
    assert.equal(r.ok, true, JSON.stringify(r.steps.filter((s) => !s.ok)));
    assert.deepEqual(r.steps.find((s) => s.seq === 5)?.passedThrough, ['/offer']);
    const at = r.sigSequence.findIndex((s) => s === '/offer#passed');
    assert.ok(at > 0 && r.sigSequence[at + 1]!.startsWith('/checkout#'), r.sigSequence.join(' '));
    const size = r.steps.find((s) => s.seq === 4)?.outline?.find((c) => c.role === 'combobox');
    assert.ok(size?.options?.includes('Large: 16 oz*'), JSON.stringify(size));
  } finally {
    server.close();
  }
});

test('an unproven flow needs a clearly better match to rank above a proven one', () => {
  const m = (slug: string, score: number, proven: boolean) => ({ slug, title: slug, kind: 'recording', madeBy: 'user', proven, score }) as unknown as FlowMatch;
  assert.deepEqual(rank([m('never-run', 0.83, false), m('works', 0.81, true)]).map((x) => x.slug), ['works', 'never-run']);
  assert.deepEqual(rank([m('never-run', 0.9, false), m('works', 0.81, true)]).map((x) => x.slug), ['never-run', 'works']);
});
