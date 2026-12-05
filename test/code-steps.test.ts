/**
 * Code steps and app handlers. A script's loop, branch, mock, call to the
 * server or dialog handler is kept as code and run as written, instead of
 * becoming a different test; a file with two tests is refused, not merged.
 * Things that pop up on their own (a cookie banner, a confirm()) are a code
 * step too, as in a Playwright test: registered once, on for the whole run.
 * Needs Playwright's Chromium; no database.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { parseScriptSource } from '../src/adapters/recorder/script.js';
import { replay } from '../src/core/replay.js';
import { buildRecording } from '../src/core/recording.js';
import { emitFlow } from '../src/flows/emit.js';
import { checkStep } from '../src/flows/save.js';
import type { Flow, Step } from '../src/store/types.js';

const wrap = (body: string, outer = '') => `import { test, expect } from '@playwright/test';\n${outer}\ntest('t', async ({ page, request }) => {\n${body}\n});\n`;
const parse = (src: string) => parseScriptSource(src, '/tmp/x.spec.ts', 'shop', 'https://shop.test/');

test('a script\'s loop, branch, mock, server call and dialog handler are kept as code, whole', async () => {
  const loop = await parse(wrap(`await page.goto('/shop');\nfor (const name of ['Mug', 'Notebook']) {\n  await page.getByRole('link', { name }).click();\n  await page.goBack();\n}`));
  assert.deepEqual(loop.recording.events.map((e) => e.action), ['goto', 'code']);
  assert.match(loop.recording.events[1]!.value!, /^for \(const name of \['Mug', 'Notebook'\]\)/, 'the loop as written, both items');

  const branch = await parse(wrap(`await page.goto('/');\nif (await page.getByRole('button', { name: 'Accept cookies' }).isVisible()) {\n  await page.getByRole('button', { name: 'Accept cookies' }).click();\n}\nawait page.getByRole('link', { name: 'Shop' }).click();`));
  assert.deepEqual(branch.recording.events.map((e) => e.action), ['goto', 'code', 'click'], 'the branch decides as it runs; the click after it is a step');

  const other = await parse(wrap(`page.on('dialog', (d) => d.accept());\nawait page.addLocatorHandler(page.getByRole('button', { name: 'Accept cookies' }), async (b) => { await b.click(); });\nawait request.post('/api/orders', { data: { item: 1 } });\nawait page.route('**/api/stock', (r) => r.fulfill({ json: { left: 0 } }));\nawait page.goto('/');\nawait page.getByText('Menu').hover();\nawait page.reload();`));
  assert.deepEqual(other.recording.events.map((e) => e.action), ['code', 'code', 'code', 'code', 'goto', 'code', 'code']);
  assert.deepEqual(other.warnings, [], 'nothing it used to drop or warn about is lost');

  // A literal const it reads comes with it; anything else from outside can't, and says so.
  const withConst = await parse(wrap(`for (let i = 0; i < 2; i++) await page.getByRole('button', { name: label }).click();`, `const label = 'More';`));
  assert.match(withConst.recording.events[0]!.value!, /^const label = "More";\nfor/);
  const outside = await parse(wrap(`const items = await page.locator('li').count();\nfor (let i = 0; i < items; i++) await page.getByRole('button', { name: 'More' }).click();`));
  assert.match(outside.warnings.join('\n'), /kept as code, but it reads "items"/);

  await assert.rejects(parse(wrap(`await page.goto('/a');`, `test('second', async ({ page }) => { await page.goto('/b'); });`)), /has 2 tests \("second", "t"\) — one flow is one test/);
});

test('replay: code runs with page, request and expect at the app\'s address; code steps accept a dialog and click a banner away for the whole run', { timeout: 60_000 }, async () => {
  let posted = 0;
  const server = createServer((req, res) => {
    if (req.url === '/api/orders' && req.method === 'POST') { posted++; res.writeHead(201, { 'content-type': 'application/json' }).end('{"ok":true}'); return; }
    // A banner that covers the page a moment after it loads, and a Delete that asks first.
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>t</title><h1>Orders</h1>
      <div id="banner" hidden style="position:fixed;inset:0;background:#fff"><button onclick="this.parentElement.remove()">Accept cookies</button></div>
      <script>setTimeout(() => document.getElementById('banner').hidden = false, 150)</script>
      <button onclick="if (confirm('Sure?')) document.getElementById('done').textContent = 'Deleted'">Delete</button><p id="done" role="status"></p>`);
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const ev = (seq: number, e: Partial<Step>) => ({ seq, ts: seq, url: `${base}/`, resolution: 'script-literal', ...e }) as never;
    const rec = buildRecording({ source: 'script', origin: 'test', appSlug: 'shop', startUrl: `${base}/` }, [
      ev(0, { action: 'code', value: "page.on('dialog', (d) => d.accept());\nawait page.addLocatorHandler(page.getByRole('button', { name: 'Accept cookies' }), async (b) => { await b.click(); });" }),
      ev(1, { action: 'goto', value: `${base}/` }),
      ev(2, { action: 'code', value: "const r = await request.post('/api/orders', { data: { item: 1 } });\nexpect(r.status()).toBe(201);" }),
      ev(3, { action: 'click', role: 'button', name: 'Delete' }),
      ev(4, { action: 'assert', role: 'status', name: '', value: 'Deleted', hints: { assert: 'text' } as never }),
    ]);
    const handled = await replay(rec, { timeoutMs: 5000 });
    assert.equal(handled.ok, true, JSON.stringify(handled.steps.filter((s) => !s.ok)));
    assert.equal(posted, 1, 'the code step called the server once, at a relative address');

    const failing = buildRecording({ source: 'script', origin: 'test', appSlug: 'shop', startUrl: `${base}/` }, [
      ev(0, { action: 'goto', value: `${base}/` }),
      ev(1, { action: 'code', value: "await expect(page.getByRole('heading', { name: 'Nope' })).toBeVisible({ timeout: 300 });" }),
    ]);
    const r = await replay(failing, { timeoutMs: 3000 });
    assert.equal(r.ok, false);
    assert.match(r.steps[1]!.error!, /toBeVisible/, 'a code step fails with its own error');
  } finally {
    server.close();
  }
});

test('emit writes code as it is; a code step is checked before it is added', () => {
  const now = new Date();
  const flow = {
    app: 'shop', slug: 'f', title: 'F', intent: 'f', kind: 'recording', preconditions: [], outcome: '', destructive: false,
    recording: 'x', startUrl: 'https://shop.test/', requiresSession: false, searchText: '', createdAt: now, updatedAt: now,
    steps: [{ action: 'goto', value: 'https://shop.test/', url: 'https://shop.test/', resolution: 'script-literal' }, { action: 'code', value: "await page.reload();\nawait page.goBack();", url: 'https://shop.test/', resolution: 'script-literal' }],
  } as unknown as Flow;
  const { code } = emitFlow(flow, 'playwright-ts');
  const body = code.split('\n').map((l) => l.trim());
  const at = (s: string) => body.findIndex((l) => l.startsWith(s));
  assert.ok(at('await page.reload();') > at('await page.goto') && at('await page.goBack();') > at('await page.reload();'));

  assert.ok(checkStep({ action: 'code', value: "await page.reload();" }, 'add[0].step', 'https://shop.test/').step);
  assert.match(checkStep({ action: 'code', value: 'await page.reload(' }, 'add[0].step', 'u').problems.join(), /doesn't parse as code/);
  assert.match(checkStep({ action: 'code' }, 'add[0].step', 'u').problems.join(), /value is required: the code/);
});

test('emit-only code: emit writes it with no warning, a run skips it, and it is not an action a response wait counts from', { timeout: 60_000 }, async () => {
  const now = new Date();
  const own = { url: 'https://shop.test/', resolution: 'script-literal' };
  const flow = {
    app: 'shop', slug: 'f', title: 'F', intent: 'f', kind: 'recording', preconditions: [], outcome: '', destructive: false,
    recording: 'x', startUrl: 'https://shop.test/', requiresSession: false, searchText: '', createdAt: now, updatedAt: now,
    steps: [
      { action: 'goto', value: 'https://shop.test/', ...own },
      { action: 'code', value: "await say('Open the shop.');", hints: { emitOnly: true }, ...own },
      { action: 'click', role: 'link', name: 'Shop', ...own },
      { action: 'code', value: "await say('Now the cart.');", hints: { emitOnly: true }, ...own },
      { action: 'wait_response', value: 'https://shop.test/api/cart', hints: { method: 'GET', status: 200, fromActionsBack: 1 }, ...own },
    ],
  } as unknown as Flow;
  const out = emitFlow(flow, 'playwright-ts');
  assert.deepEqual(out.warnings, [], 'a code step has no locator to warn about');
  const lines = out.code.split('\n').map((l) => l.trim());
  const at = (s: string) => lines.findIndex((l) => l.startsWith(s));
  assert.ok(at("await say('Open the shop.');") === at('await page.goto') + 1, 'in its place in the flow');
  assert.ok(at('const response') < at("await page.getByRole('link', { name: 'Shop' }).click()") && at('const response') > at("await say('Open the shop.');"), 'the wait is set up before the click it answers, not before the narration');

  // Checked before it is added: only code takes it, and only as true.
  assert.ok(checkStep({ action: 'code', value: "await say('x');", hints: { emitOnly: true } }, 'add[0].step', 'u').step);
  assert.match(checkStep({ action: 'code', value: "await say('x');", hints: { emitOnly: 'yes' } }, 'add[0].step', 'u').problems.join(), /emitOnly must be true/);
  assert.match(checkStep({ action: 'click', role: 'link', name: 'Cart', hints: { emitOnly: true } }, 'add[0].step', 'u').problems.join(), /hints can't have emitOnly/);

  // A run: the same code, which names something only the exported test has, fails — unless it is marked.
  const server = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>t</title><h1>Shop</h1>'));
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const ev = (seq: number, e: Partial<Step>) => ({ seq, ts: seq, url: `${base}/`, resolution: 'script-literal', ...e }) as never;
    const recording = (hints?: Record<string, unknown>) => buildRecording({ source: 'script', origin: 'test', appSlug: 'shop', startUrl: `${base}/` }, [
      ev(0, { action: 'goto', value: `${base}/` }),
      ev(1, { action: 'code', value: "await say('Open the shop.');", ...(hints ? { hints } : {}) }),
      ev(2, { action: 'assert', role: 'heading', name: 'Shop', hints: { assert: 'visible' } as never }),
    ]);
    const skipped = await replay(recording({ emitOnly: true }), { timeoutMs: 3000 });
    assert.equal(skipped.ok, true, JSON.stringify(skipped.steps.filter((s) => !s.ok)));
    assert.equal(skipped.steps.length, 3, 'it is still a step of the flow');
    const run = await replay(recording(), { timeoutMs: 3000 });
    assert.equal(run.ok, false, 'unmarked, it runs, and `say` is not defined in a run');
    assert.match(run.steps[1]!.error!, /say is not defined/);
  } finally {
    server.close();
  }
});
