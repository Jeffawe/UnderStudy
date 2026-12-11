/** The MCP server, spoken to over stdio by a real MCP client — the way an agent's client would. */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFixtureApp, type FixtureApp } from './fixture-app.js';

const DB = 'understudy_test_mcp';
let client: Client;
let shop: FixtureApp;
let recordings: string;
let home: string;

before(async () => {
  shop = await startFixtureApp();
  recordings = await mkdtemp(join(tmpdir(), 'understudy-recordings-'));
  home = await mkdtemp(join(tmpdir(), 'understudy-home-'));
  client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', 'src/entry/mcp.ts'],
    env: {
      ...process.env, UNDERSTUDY_DB_NAME: DB, EMBED_URL: '', EMBED_MODEL: '', EMBED_KEY: '',
      UNDERSTUDY_RECORDINGS_DIR: recordings,
      UNDERSTUDY_HOME: home, // anything it writes to an env file goes here, not your real one
      // A login value from settings, the way a user would set it — never through the chat.
      UNDERSTUDY_SECRET_PASSWORD: 'not-a-real-password',
      // An agent's own script reads its own variable; that works too.
      AGENT_SHOP_PASSWORD: 'also-not-real',
      // A run with a step for a person opens a visible browser; not in a test.
      UNDERSTUDY_HEADLESS: '1',
    } as Record<string, string>,
  }));
});
after(async () => {
  await shop.close();
  await rm(recordings, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
  process.env.UNDERSTUDY_DB_NAME = DB;
  const { dropAll, close } = await import('../src/store/db.js');
  await dropAll();
  await close();
  await client.close();
});

const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]!.text);

test('eight tools and short instructions — every session pays for them', async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'understudy_app', 'understudy_distill', 'understudy_findings', 'understudy_recall',
    'understudy_remember', 'understudy_run', 'understudy_save', 'understudy_session',
  ]);
  const total = tools.reduce((n, t) => n + (t.description?.length ?? 0) + JSON.stringify(t.inputSchema).length, 0);
  assert.ok(total < 10500, `tool definitions are ${total} chars — keep them lean`);
  const instructions = client.getInstructions() ?? '';
  assert.match(instructions, /Start with understudy_recall/, 'an agent is told where to start');
  assert.match(instructions, /Never ask for a password in chat/);
  assert.ok(instructions.length < 1200, `instructions are ${instructions.length} chars — every session pays for them; put the rest on a tool`);
});

test('recall on an empty app says it does not know', async () => {
  const r = JSON.parse(text(await client.callTool({ name: 'understudy_recall', arguments: { app: 'nothing', goal: 'log in' } })));
  assert.equal(r.verdict, 'unknown');
  assert.match(r.why, /no app 'nothing' in memory/);
});

test('a bad remember batch comes back as a readable error, not a crash', async () => {
  const r = await client.callTool({ name: 'understudy_remember', arguments: { app: 'x', lessons: [{ title: 't', text: 'b', kind: 'wait', trigger: {} }] } });
  assert.equal(r.isError, true);
  assert.match(text(r), /trigger is empty/);
});

test('a goal on an app with no flows says so, instead of asking how to plan it', async () => {
  const r = JSON.parse(text(await client.callTool({ name: 'understudy_run', arguments: { app: 'x', goal: 'buy a thing' } })));
  assert.equal(r.status, 'blocked');
  assert.match(r.why, /no saved flows yet/);
});

test('ask the user to record, then save it — the whole path over MCP', { timeout: 120_000 }, async () => {
  const started = JSON.parse(text(await client.callTool({ name: 'understudy_session', arguments: { do: 'record', app: 'shop', port: 0 } })));
  assert.equal(started.status, 'waiting for the user');
  assert.ok(started.tellTheUser.some((l: string) => /Record from this page/.test(l)));

  const early = await client.callTool({ name: 'understudy_save', arguments: { app: 'shop', name: 'Open the cart' } });
  assert.equal(early.isError, true);
  assert.match(text(early), /still recording/);

  // Play the extension's side: what it sends while the user clicks through the shop.
  const url = started.listening as string;
  const { token } = await (await fetch(`${url}/hello`)).json();
  const post = (path: string, body: object) => fetch(`${url}${path}`, { method: 'POST', body: JSON.stringify({ token, ...body }) });
  const wire = (action: string, role: string, name: string, extra: object = {}) =>
    ({ seq: 0, stamp: 0, action, url: shop.url, hintRole: role, hintName: name, resolvedBy: 'accname', ...extra });
  await post('/start', { url: shop.url });
  await post('/event', { event: wire('fill', 'textbox', 'Username', { value: 'demo' }) });
  await post('/event', { event: wire('fill', 'textbox', 'Password', { value: 'typed-by-user', inputType: 'password' }) });
  await post('/event', { event: wire('click', 'button', 'Log in') });
  await post('/event', { event: { ...wire('click', 'link', 'Cart'), url: `${shop.url}shop` } });
  await post('/stop', {});
  await new Promise((r) => setTimeout(r, 300));

  const saved = JSON.parse(text(await client.callTool({ name: 'understudy_save', arguments: { app: 'shop', name: 'Open the cart' } })));
  assert.equal(saved.saved, true, JSON.stringify(saved));
  assert.equal(saved.flow, 'open-the-cart');
  assert.equal(saved.steps, 5);
  assert.equal(saved.missingValues, undefined, 'the password came from UNDERSTUDY_SECRET_PASSWORD');

  const recall = JSON.parse(text(await client.callTool({ name: 'understudy_recall', arguments: { app: 'shop', goal: 'open-the-cart' } })));
  assert.equal(recall.verdict, 'known');

  // What was written down comes with a flow named exactly, or matched by words:
  // an agent is about to run it. Even a note sharing no word with the goal.
  await client.callTool({ name: 'understudy_remember', arguments: { app: 'shop', facts: [{ text: 'Sign-in allows five tries an hour' }] } });
  for (const goal of ['open-the-cart', 'open my cart']) {
    const r = JSON.parse(text(await client.callTool({ name: 'understudy_recall', arguments: { app: 'shop', goal } })));
    assert.deepEqual(r.notes.map((n: { text: string }) => n.text), ['Sign-in allows five tries an hour'], goal);
  }

  // A mistyped app is named as the problem, with the apps there are.
  const wrong = JSON.parse(text(await client.callTool({ name: 'understudy_recall', arguments: { app: 'shp', goal: 'open-the-cart' } })));
  assert.match(wrong.why, /no app 'shp' in memory .*shop/);
  const unmatched = JSON.parse(text(await client.callTool({ name: 'understudy_recall', arguments: { app: 'shop', goal: 'zzz qqq' } })));
  assert.doesNotMatch(unmatched.why, /no app/);
});

test('an agent saves a flow it drove itself, as a script — proven, and marked as made by an agent', { timeout: 120_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'understudy-agent-script-'));
  try {
    const { writeFile } = await import('node:fs/promises');
    const good = join(dir, 'profile.spec.ts');
    await writeFile(good, `import { test } from '@playwright/test';
test('view the profile', async ({ page }) => {
  await page.goto('${shop.url}');
  await page.getByRole('textbox', { name: 'Username' }).fill('demo');
  await page.getByRole('textbox', { name: 'Password' }).fill(process.env.AGENT_SHOP_PASSWORD!);
  await page.getByRole('button', { name: 'Log in' }).click();
  await page.getByRole('link', { name: 'Profile' }).click();
  await expect(page.getByRole('heading', { name: 'Your profile' })).toBeVisible();
  await expect(page.getByRole('list')).toHaveCount(2);
});`);
    const saved = JSON.parse(text(await client.callTool({ name: 'understudy_save', arguments: { app: 'shop', name: 'View the profile', script: good } })));
    assert.equal(saved.saved, true, JSON.stringify(saved));
    assert.equal(saved.madeBy, 'agent');
    assert.equal(saved.steps, 6, 'the visibility check is a step');
    assert.ok((await import('node:fs')).existsSync(saved.recordingFile), 'says where the recording is');
    assert.equal(saved.droppedAssertions.length, 1, 'the check it could not keep is reported');
    assert.match(saved.droppedAssertions[0], /toHaveCount/);

    const recall = JSON.parse(text(await client.callTool({ name: 'understudy_recall', arguments: { app: 'shop', goal: 'view-the-profile' } })));
    assert.equal(recall.best.madeBy, 'agent');
    assert.deepEqual(recall.needs, [{ placeholder: 'ENV.AGENT_SHOP_PASSWORD', readFrom: ['UNDERSTUDY_SHOP_ENV_AGENT_SHOP_PASSWORD', 'UNDERSTUDY_ENV_AGENT_SHOP_PASSWORD', 'AGENT_SHOP_PASSWORD'], set: true }]);

    // What no step can say is kept as code and run as written: here, clearing storage first.
    const withCode = join(dir, 'code.spec.ts');
    await writeFile(withCode, `import { test } from '@playwright/test';
test('x', async ({ page }) => {
  await page.goto('${shop.url}');
  await page.evaluate(() => localStorage.clear());
  await page.getByRole('textbox', { name: 'Username' }).fill('demo');
});`);
    const kept = JSON.parse(text(await client.callTool({ name: 'understudy_save', arguments: { app: 'shop', name: 'Clear storage then type', script: withCode } })));
    assert.equal(kept.saved, true, JSON.stringify(kept));
    const keptSteps = JSON.parse(text(await client.callTool({ name: 'understudy_recall', arguments: { app: 'shop', goal: kept.flow } }))).steps;
    assert.equal(keptSteps[1].action, 'code');

    // A step that can't be replayed is refused outright, not saved with a hole in it.
    const bad = join(dir, 'bad.spec.ts');
    await writeFile(bad, `import { test } from '@playwright/test';
test('x', async ({ page }) => {
  await page.goto('${shop.url}');
  await page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Log in' }).click();
});`);
    const refused = await client.callTool({ name: 'understudy_save', arguments: { app: 'shop', name: 'Bad', script: bad } });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /can't be replayed/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an agent turns on email placeholders; a flow saved afterwards keeps its address out of memory', { timeout: 120_000 }, async () => {
  const set = JSON.parse(text(await client.callTool({ name: 'understudy_app', arguments: { app: 'shop', placeholders: ['email'] } })));
  assert.deepEqual(set.placeholders, ['email']);
  const shown = JSON.parse(text(await client.callTool({ name: 'understudy_app', arguments: { app: 'shop' } })));
  assert.deepEqual(shown.placeholders, ['email']);

  const dir = await mkdtemp(join(tmpdir(), 'understudy-agent-script-'));
  try {
    const { writeFile } = await import('node:fs/promises');
    const script = join(dir, 'with-email.spec.ts');
    // The shop ignores what's typed as the username — an email works as well as 'demo'.
    await writeFile(script, `import { test } from '@playwright/test';
test('log in by email', async ({ page }) => {
  await page.goto('${shop.url}');
  await page.getByRole('textbox', { name: 'Username' }).fill('tester@shop.test');
  await page.getByRole('textbox', { name: 'Password' }).fill(process.env.AGENT_SHOP_PASSWORD!);
  await page.getByRole('button', { name: 'Log in' }).click();
});`);
    const saved = JSON.parse(text(await client.callTool({ name: 'understudy_save', arguments: { app: 'shop', name: 'Log in by email', script } })));
    assert.equal(saved.saved, true, JSON.stringify(saved));
    assert.equal(saved.placeholders?.[0]?.placeholder, 'USER.email', 'converted after it was proven');

    const recall = JSON.parse(text(await client.callTool({ name: 'understudy_recall', arguments: { app: 'shop', goal: 'log-in-by-email' } })));
    assert.equal(JSON.stringify(recall).includes('tester@shop.test'), false, 'the address is no longer in memory');
    assert.ok(recall.needs.some((n: { placeholder: string; set: boolean }) => n.placeholder === 'USER.email' && n.set), 'and replay can find it');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an agent can skip the replay with verify: false — saved, but recall says it is unproven', { timeout: 120_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'understudy-agent-noverify-'));
  try {
    const { writeFile } = await import('node:fs/promises');
    const script = join(dir, 'missing.spec.ts');
    // Would fail a replay: the shop has no such link. Skipping the replay keeps it anyway.
    await writeFile(script, `import { test } from '@playwright/test';
test('open help', async ({ page }) => {
  await page.goto('${shop.url}');
  await page.getByRole('link', { name: 'Help' }).click();
});`);
    const saved = JSON.parse(text(await client.callTool({
      name: 'understudy_save',
      arguments: { app: 'shop', name: 'Open help', script, verify: false, note: 'help link is behind a feature flag' },
    })));
    assert.equal(saved.saved, true, JSON.stringify(saved));
    assert.equal(saved.replayed, false);
    assert.ok(saved.unproven, 'the answer says so');
    const recall = JSON.parse(text(await client.callTool({ name: 'understudy_recall', arguments: { app: 'shop', goal: 'open-help' } })));
    assert.equal(recall.best.proven, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a missing login value: nothing runs, the agent is told which line goes in which file, and a retry after the user adds it works', { timeout: 120_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'understudy-agent-missing-'));
  try {
    const { writeFile } = await import('node:fs/promises');
    const script = join(dir, 'late.spec.ts');
    await writeFile(script, `import { test } from '@playwright/test';
test('log in late', async ({ page }) => {
  await page.goto('${shop.url}');
  await page.getByRole('textbox', { name: 'Username' }).fill('demo');
  await page.getByRole('textbox', { name: 'Password' }).fill(process.env.MCP_LATE_PASSWORD!);
  await page.getByRole('button', { name: 'Log in' }).click();
});`);
    const first = await client.callTool({ name: 'understudy_save', arguments: { app: 'shop', name: 'Log in late', script } });
    assert.notEqual(first.isError, true, 'an answer to act on, not an error');
    const r = JSON.parse(text(first));
    assert.equal(r.saved, false);
    assert.equal(r.ran, false);
    assert.deepEqual(r.missingLoginValues, [{ placeholder: 'ENV.MCP_LATE_PASSWORD', setOneOf: ['UNDERSTUDY_SHOP_ENV_MCP_LATE_PASSWORD', 'UNDERSTUDY_ENV_MCP_LATE_PASSWORD', 'MCP_LATE_PASSWORD'] }]);
    assert.equal(r.envFile, join(home, 'understudy.env'));
    assert.match(r.next, /never to paste it into chat/);
    assert.ok(r.retry.hash);

    // The user adds the line to the file; the running server picks it up.
    await writeFile(r.envFile, "UNDERSTUDY_SHOP_ENV_MCP_LATE_PASSWORD='not-a-real-password'\n");
    const again = JSON.parse(text(await client.callTool({ name: 'understudy_save', arguments: { app: 'shop', name: 'Log in late', hash: r.retry.hash } })));
    assert.equal(again.saved, true, JSON.stringify(again));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an agent proves an unproven flow by running it: understudy_run with the flow named', { timeout: 120_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'understudy-agent-prove-'));
  try {
    const { writeFile } = await import('node:fs/promises');
    const script = join(dir, 'cart.spec.ts');
    await writeFile(script, `import { test } from '@playwright/test';
test('see the cart', async ({ page }) => {
  await page.goto('${shop.url}');
  await page.getByRole('textbox', { name: 'Username' }).fill('demo');
  await page.getByRole('textbox', { name: 'Password' }).fill(process.env.AGENT_SHOP_PASSWORD!);
  await page.getByRole('button', { name: 'Log in' }).click();
  await page.getByRole('link', { name: 'Cart' }).click();
});`);
    const saved = JSON.parse(text(await client.callTool({ name: 'understudy_save', arguments: { app: 'shop', name: 'See the cart', script, verify: false } })));
    assert.ok(saved.unproven);
    assert.match(saved.proveIt, /flow "see-the-cart"/, 'the answer says how to prove it');
    const ran = JSON.parse(text(await client.callTool({ name: 'understudy_run', arguments: { app: 'shop', goal: 'see the cart', flow: 'see-the-cart' } })));
    assert.equal(ran.status, 'passed', JSON.stringify(ran));
    assert.deepEqual(ran.nowProven, ['see-the-cart']);
    const recall = JSON.parse(text(await client.callTool({ name: 'understudy_recall', arguments: { app: 'shop', goal: 'see-the-cart' } })));
    assert.equal(recall.best.proven, true);

    // Built from it over MCP, with a check of its own: no script, proven by replay.
    const save = async (args: Record<string, unknown>) => JSON.parse(text(await client.callTool({ name: 'understudy_save', arguments: { app: 'shop', ...args } })));
    const built = await save({ name: 'See the cart, then the profile', from: ['see-the-cart', { action: 'assert', role: 'heading', name: 'Your cart', hints: { assert: 'visible' } }] });
    assert.equal(built.saved, true, JSON.stringify(built));
    assert.deepEqual(built.builtOn, ['see-the-cart']);
    // Then a goto and a check added to it: clicks and gotos can be added now, not only waits.
    const added = await save({ flow: built.flow, add: [
      { before: built.steps, step: { action: 'goto', value: `${shop.url}profile` } },
      { before: built.steps, step: { action: 'assert', role: 'heading', name: 'Your profile', hints: { assert: 'visible' } } },
    ] });
    assert.equal(added.passed, true, JSON.stringify(added));
    const steps = JSON.parse(text(await client.callTool({ name: 'understudy_recall', arguments: { app: 'shop', goal: built.flow } }))).steps;
    assert.deepEqual(steps.map((s: { from?: string }) => s.from ?? 'own'), ['see-the-cart', 'see-the-cart', 'see-the-cart', 'see-the-cart', 'see-the-cart', 'own', 'own', 'own']);
    const bad = await client.callTool({ name: 'understudy_save', arguments: { app: 'shop', name: 'x', from: ['no-such-flow'] } });
    assert.equal(bad.isError, true);
    assert.match(text(bad), /no flow or segment 'no-such-flow'/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('code only the exported test needs is added over MCP, proven, and run', { timeout: 120_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'understudy-agent-emitonly-'));
  try {
    const { writeFile } = await import('node:fs/promises');
    const script = join(dir, 'home.spec.ts');
    await writeFile(script, `import { test } from '@playwright/test';
test('open the shop', async ({ page }) => {
  await page.goto('${shop.url}');
  await page.getByRole('textbox', { name: 'Username' }).fill('demo');
});`);
    const save = async (args: Record<string, unknown>) => JSON.parse(text(await client.callTool({ name: 'understudy_save', arguments: { app: 'shop', ...args } })));
    const saved = await save({ name: 'Open the shop', script });
    assert.equal(saved.saved, true, JSON.stringify(saved));
    // Narration for a video: code the exported test supplies `say` for. A run has no `say`, so it must skip it.
    const added = await save({ flow: saved.flow, add: [{ before: 1, step: { action: 'code', value: "await say('Here is the shop.');", hints: { emitOnly: true } } }] });
    assert.equal(added.passed, true, JSON.stringify(added));
    const unmarked = await client.callTool({ name: 'understudy_save', arguments: { app: 'shop', flow: saved.flow, add: [{ before: 1, step: { action: 'code', value: "await say('x');", hints: { emitOnly: 'yes' } } }] } });
    assert.equal(unmarked.isError, true, 'emitOnly is checked like the rest of a step');
    assert.match(text(unmarked), /emitOnly must be true/);
    const ran = JSON.parse(text(await client.callTool({ name: 'understudy_run', arguments: { app: 'shop', goal: 'open the shop', flow: saved.flow } })));
    assert.equal(ran.status, 'passed', JSON.stringify(ran));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a flow kept whole: saved with whole, refused by understudy_distill, allowed again — over MCP', { timeout: 120_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'understudy-agent-whole-'));
  try {
    const { writeFile } = await import('node:fs/promises');
    const script = join(dir, 'tour.spec.ts');
    await writeFile(script, `import { test } from '@playwright/test';
test('tour the shop', async ({ page }) => {
  await page.goto('${shop.url}');
  await page.getByRole('textbox', { name: 'Username' }).fill('demo');
});`);
    const save = async (args: Record<string, unknown>) => JSON.parse(text(await client.callTool({ name: 'understudy_save', arguments: { app: 'shop', ...args } })));
    const saved = await save({ name: 'Tour the shop', script, whole: true });
    assert.equal(saved.saved, true, JSON.stringify(saved));
    const refused = await client.callTool({ name: 'understudy_distill', arguments: { app: 'shop', flow: saved.flow } });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /kept whole/);

    // Only the mark changes: nothing replays, and the flow stays proven.
    const off = await save({ flow: saved.flow, whole: false });
    assert.deepEqual(off, { flow: saved.flow, whole: false, note: 'can be distilled again' });
    const request = JSON.parse(text(await client.callTool({ name: 'understudy_distill', arguments: { app: 'shop', flow: saved.flow } })));
    assert.equal(request.flow, saved.flow, 'now it can be distilled');
    assert.equal((await save({ flow: saved.flow, whole: true })).whole, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a step only a person can do: saved from human(), the run asks mid-way, and finishes once they say it is done', { timeout: 120_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'understudy-agent-human-'));
  shop.set({ approved: false });
  try {
    const { writeFile } = await import('node:fs/promises');
    const script = join(dir, 'visit.spec.ts');
    await writeFile(script, `import { test, expect } from '@playwright/test';
test('wait for the visit', async ({ page }) => {
  await page.goto('${shop.url}approval');
  human('Accept the visit in the provider portal', { untilText: 'Visit accepted' });
  await expect(page.getByRole('heading', { name: 'Visit accepted' })).toBeVisible();
});`);
    const saved = JSON.parse(text(await client.callTool({ name: 'understudy_save', arguments: { app: 'shop', name: 'Have the provider accept the visit', script } })));
    assert.equal(saved.saved, true, JSON.stringify(saved));
    assert.equal(saved.provenUpTo, 1, 'proven up to the person\'s step; nobody was asked while saving');

    const ran = JSON.parse(text(await client.callTool({ name: 'understudy_run', arguments: { app: 'shop', goal: 'visit accepted', flow: 'have-the-provider-accept-the-visit' } })));
    assert.equal(ran.status, 'waiting', JSON.stringify(ran));
    assert.equal(ran.question.kind, 'human');
    assert.equal(ran.question.ask, 'Accept the visit in the provider portal');

    const bad = await client.callTool({ name: 'understudy_run', arguments: { runId: ran.runId, answer: { ok: 'sure' } } });
    assert.equal(bad.isError, true, 'a non-answer is refused, and the run keeps waiting');

    shop.set({ approved: true }); // the person does it
    const done = JSON.parse(text(await client.callTool({ name: 'understudy_run', arguments: { runId: ran.runId, answer: { done: true } } })));
    assert.equal(done.status, 'passed', JSON.stringify(done));
    assert.equal(done.doneByAPerson.length, 1);
    assert.deepEqual(done.nowProven, ['have-the-provider-accept-the-visit'], 'a full pass proves the rest');
  } finally {
    shop.set({ approved: false });
    await rm(dir, { recursive: true, force: true });
  }
});

test('a session over MCP: start, a step that says what changed, look, close', { timeout: 60_000 }, async () => {
  const call = async (args: Record<string, unknown>) => {
    const r = await client.callTool({ name: 'understudy_session', arguments: args });
    assert.notEqual(r.isError, true, text(r));
    return JSON.parse(text(r));
  };
  const started = await call({ do: 'start', app: 'shop', url: `${shop.url}intake` });
  assert.ok(started.page.controls.includes('button "Continue" [disabled]'), started.page.controls.join('\n'));
  const yes = await call({ do: 'step', session: started.session, step: { action: 'check', role: 'radio', name: 'Yes' } });
  assert.ok(yes.appeared.some((c: string) => c.includes('Which bundle?')), JSON.stringify(yes));
  const seen = await call({ do: 'look', session: started.session, within: 'bundle' });
  assert.equal(seen.steps.length, 2);
  assert.deepEqual(await call({ do: 'close', session: started.session }), { closed: true });
  const missing = await client.callTool({ name: 'understudy_session', arguments: { do: 'step', step: { action: 'click' } } });
  assert.match(text(missing), /step needs session/);
});

test('save from code: the lines Playwright MCP printed, as they came — proven, and the commit never pressed', { timeout: 120_000 }, async () => {
  const code = [
    `await page.goto('${shop.url}');`,
    "await page.getByRole('textbox', { name: 'Username' }).fill('demo');",
    "await page.getByRole('textbox', { name: 'Password' }).fill('not-a-real-password');",
    "await page.getByRole('textbox', { name: 'Password' }).press('Enter');",
    `await page.goto('${shop.url}book');`,
    'await page.getByText("Book a visit").first().waitFor({ state: \'visible\' });',
    "await page.locator('role=button[name=\"Book\"]').click();",
    'await browser.close();',
  ].join('\n');
  const saved = JSON.parse(text(await client.callTool({ name: 'understudy_save', arguments: { app: 'shop', name: 'Book from code', code } })));
  assert.equal(saved.saved, true, JSON.stringify(saved));
  assert.equal(saved.madeBy, 'agent');
  assert.equal(saved.steps, 7);
  assert.match(saved.stoppedBefore, /step 6 \("Book"\)/, 'proven up to the Book click, which was never pressed');
  const both = await client.callTool({ name: 'understudy_save', arguments: { app: 'shop', name: 'x', code, script: '/nope.ts' } });
  assert.match(text(both), /not both/);
});

test('variants over MCP: save a copy, recall names it, drop deletes it, promote makes it main', { timeout: 180_000 }, async () => {
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    return { error: r.isError === true, body: (() => { try { return JSON.parse(text(r)); } catch { return text(r); } })() };
  };
  const login = [`await page.goto('${shop.url}');`, "await page.getByRole('textbox', { name: 'Username' }).fill('demo');",
    "await page.getByRole('textbox', { name: 'Password' }).fill('x');", "await page.getByRole('button', { name: 'Log in' }).click();"];
  const main = await call('understudy_save', { app: 'vshop', name: 'Open my page', code: [...login, "await page.getByRole('link', { name: 'Profile' }).click();"].join('\n') });
  assert.equal(main.body.saved, true, JSON.stringify(main.body));
  const copy = await call('understudy_save', { app: 'vshop', name: 'Open my page', slug: 'open-my-page', variant: 'pr-3', code: [...login, "await page.getByRole('link', { name: 'Cart' }).click();"].join('\n') });
  assert.equal(copy.body.saved, true, JSON.stringify(copy.body));
  assert.deepEqual((await call('understudy_recall', { app: 'vshop', goal: 'open-my-page' })).body.best.variants, ['pr-3']);

  const dropped = await call('understudy_save', { app: 'vshop', flow: 'open-my-page', variant: 'pr-3', drop: true });
  assert.deepEqual(dropped.body, { flow: 'open-my-page', variant: 'pr-3', dropped: true });
  assert.equal((await call('understudy_recall', { app: 'vshop', goal: 'open-my-page' })).body.best.variants, undefined);
  const promoteGone = await call('understudy_save', { app: 'vshop', flow: 'open-my-page', variant: 'pr-3', promote: true });
  assert.equal(promoteGone.error, true, 'nothing left to promote');
  assert.match(String(promoteGone.body), /no variant "pr-3"/);

  await call('understudy_save', { app: 'vshop', name: 'Open my page', slug: 'open-my-page', variant: 'pr-3', code: [...login, "await page.getByRole('link', { name: 'Cart' }).click();"].join('\n') });
  const promoted = await call('understudy_save', { app: 'vshop', flow: 'open-my-page', variant: 'pr-3', promote: true });
  assert.equal(promoted.body.replaced, true, JSON.stringify(promoted.body));
  const now = await call('understudy_recall', { app: 'vshop', goal: 'open-my-page' });
  assert.equal(now.body.steps.at(-1).name, 'Cart', 'the copy is the main flow now');
});

test('merged tools: run answers by runId, distill stores with distilled, and each says what it needs', async () => {
  const noRun = await client.callTool({ name: 'understudy_run', arguments: { runId: '0123456789abcdef01234567', answer: { done: true } } });
  assert.match(text(noRun), /isn't waiting on a person/);
  const noGoal = await client.callTool({ name: 'understudy_run', arguments: { app: 'shop' } });
  assert.match(text(noGoal), /run needs app and goal/);
  const stored = await client.callTool({ name: 'understudy_distill', arguments: { app: 'shop', flow: 'no-such-flow', distilled: { intent: 'x' } } });
  assert.equal(stored.isError, true, 'a distillation of a flow that does not exist is refused, not stored');
});

test('a new flow\'s {{variable}} default is said with vars, and a missing one is refused before anything runs', { timeout: 120_000 }, async () => {
  const save = async (args: Record<string, unknown>) => {
    const r = await client.callTool({ name: 'understudy_save', arguments: { app: 'shop', ...args } });
    return { error: r.isError === true, body: (() => { try { return JSON.parse(text(r)); } catch { return text(r); } })() };
  };
  const from = ['see-the-cart', { action: 'assert', role: 'heading', name: 'Your {{thing}}', hints: { assert: 'visible' } }];
  // No default: said at once, naming the variable and how to give it — no browser opened.
  const t0 = Date.now();
  const bare = await save({ name: 'Cart heading', from });
  assert.equal(bare.error, true);
  assert.match(bare.body, /nothing ran: \{\{thing\}\} has no default — pass vars \{"thing"/);
  assert.ok(Date.now() - t0 < 5_000, 'refused before a browser launched');
  assert.equal((await save({ name: 'Cart heading', from, vars: { thing: null } })).error, true, 'null clears a saved flow\'s default, not a new one\'s');

  // vars on a new flow are its defaults, as values would be.
  const ok = await save({ name: 'Cart heading', from, vars: { thing: 'cart' } });
  assert.equal(ok.body.saved, true, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.vars, { thing: 'cart' });
});

test('a run lists new and high findings in full, and only counts what was seen before or triaged', { timeout: 180_000 }, async () => {
  type F = { fingerprint: string; severity: string };
  const call = async (name: string, args: Record<string, unknown>) => JSON.parse(text(await client.callTool({ name, arguments: args })));
  shop.set({ broken: true });
  try {
    const first = await call('understudy_run', { app: 'shop', goal: 'see the cart', flow: 'see-the-cart' });
    assert.equal(first.status, 'passed', JSON.stringify(first));
    assert.ok(first.findings.length >= 2, 'the console error and the 500 are findings');
    const n = first.findings.length;
    const highs = first.findings.filter((f: F) => f.severity === 'high');
    assert.ok(highs.length >= 1 && highs.length < n, 'the 500 is high, the console error is not');
    assert.equal(first.findingsSummary, `${n} new, ${highs.length} high`, 'all new: nothing left out');

    // Seen before and still open: counted by kind, except a high one.
    const second = await call('understudy_run', { app: 'shop', goal: 'see the cart', flow: 'see-the-cart' });
    assert.deepEqual(second.findings.map((f: F) => f.fingerprint), highs.map((f: F) => f.fingerprint));
    assert.match(second.findingsSummary, new RegExp(`^0 new, ${highs.length} high, ${n - highs.length} seen before and still open \\(\\w+ \\d`));
    assert.match(second.findingsSummary, /understudy_findings has the rest$/);

    // The findings tool still has every one, and filters by severity.
    const all = await call('understudy_findings', { app: 'shop' });
    assert.ok(first.findings.every((f: F) => all.findings.some((g: F) => g.fingerprint === f.fingerprint)));
    const onlyHigh = await call('understudy_findings', { app: 'shop', severity: ['high'] });
    assert.ok(onlyHigh.findings.length >= 1 && onlyHigh.findings.every((f: F) => f.severity === 'high'), JSON.stringify(onlyHigh));

    await call('understudy_findings', { app: 'shop', triage: first.findings.map((f: F) => ({ fingerprint: f.fingerprint, verdict: 'noise' })) });
    const third = await call('understudy_run', { app: 'shop', goal: 'see the cart', flow: 'see-the-cart' });
    assert.deepEqual(third.findings, [], 'triaged: not even a high one is listed');
    assert.match(third.findingsSummary, new RegExp(`^0 new, 0 high, ${n} triaged\\.`));

    // Proving a saved flow reports the same way.
    const proved = await call('understudy_save', { app: 'shop', flow: 'see-the-cart' });
    assert.deepEqual(proved.findings, []);
    assert.match(proved.findingsSummary, /triaged/);
  } finally {
    shop.set({ broken: false });
  }
});
