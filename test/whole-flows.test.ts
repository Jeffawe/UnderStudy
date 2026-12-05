/**
 * A flow kept whole is never distilled: marked when saved, kept by a re-save,
 * changed by `edit --whole` / `--no-whole`, shown by `flows`, refused by
 * `distill`. The CLI is run as a user runs it, against a memory of its own.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const dir = await mkdtemp(join(tmpdir(), 'understudy-whole-'));
process.env.UNDERSTUDY_DB = `sqlite:${join(dir, 'memory.db')}`;
const { collections, close } = await import('../src/store/db.js');
const { distillRequest } = await import('../src/flows/distill.js');
const { saveFlow, setWhole } = await import('../src/flows/save.js');
const { buildRecording } = await import('../src/core/recording.js');
after(async () => { await close(); await rm(dir, { recursive: true, force: true }); });

const TSX = import.meta.resolve('tsx');
function cli(...args: string[]): { out: string; code: number; err: string } {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(MONGODB_|EMBED_|UNDERSTUDY_)/.test(k)));
  try {
    const out = execFileSync(process.execPath, ['--import', TSX, resolve('src/entry/cli.ts'), ...args], {
      cwd: dir, env: { ...clean, UNDERSTUDY_DB: process.env.UNDERSTUDY_DB!, UNDERSTUDY_HOME: join(dir, 'home') }, stdio: ['ignore', 'pipe', 'pipe'],
    }).toString();
    return { out, code: 0, err: '' };
  } catch (e) {
    const x = e as { status: number; stdout: Buffer; stderr: Buffer };
    return { out: x.stdout.toString(), code: x.status, err: x.stderr.toString() };
  }
}

const own = { url: 'https://gym.test/', resolution: 'script-literal' as const };
const recording = (title: string) => buildRecording({ source: 'script', origin: 'test', appSlug: 'gym', startUrl: 'https://gym.test/' }, [
  { seq: 0, ts: 0, action: 'goto', value: 'https://gym.test/', ...own },
  { seq: 1, ts: 1, action: 'click', role: 'link', name: title, ...own },
] as never);
const replayed = { ok: true, steps: [], sigSequence: [], signals: [], durationMs: 0 } as never;

test('kept whole: marked at save, kept by a re-save, refused by distill, allowed again by setWhole', async () => {
  const first = await saveFlow(recording('Tour'), replayed, { title: 'Tour of the repo', whole: true });
  assert.equal(first.whole, true);
  await assert.rejects(distillRequest('gym', first.slug), /kept whole — it is never split into segments/);

  // Saved again without saying: it is still whole. Saying false lets it go.
  assert.equal((await saveFlow(recording('Tour'), replayed, { title: 'Tour of the repo' })).whole, true, 'a re-save keeps the mark');
  const plain = await saveFlow(recording('Plain'), replayed, { title: 'A plain flow' });
  assert.equal(plain.whole, undefined, 'not marked unless asked');
  assert.ok((await distillRequest('gym', plain.slug)).steps.length, 'a plain flow distills as before');

  assert.equal((await setWhole('gym', plain.slug, true)).whole, true);
  await assert.rejects(distillRequest('gym', plain.slug), /kept whole/);
  assert.equal((await setWhole('gym', plain.slug, false)).whole, undefined);
  assert.ok((await distillRequest('gym', plain.slug)).steps.length);
  await assert.rejects(setWhole('gym', 'no-such', true), /no flow 'no-such'/);
});

test('the CLI: edit --whole marks it, flows shows it, distill refuses, --no-whole allows it, and the steps are left alone', async () => {
  const { flows } = await collections();
  const before = await flows.findOne({ app: 'gym', slug: 'a-plain-flow' });
  assert.equal(before?.proven, undefined, 'proven, as saved');

  const marked = cli('edit', 'gym', 'a-plain-flow', '--whole');
  assert.equal(marked.code, 0, marked.err);
  assert.match(marked.out, /kept whole — it is never distilled/);
  assert.match(cli('flows', 'gym').out, /A plain flow\s+\[kept whole\]/);

  const refused = cli('distill', 'gym', 'a-plain-flow');
  assert.notEqual(refused.code, 0);
  assert.match(refused.err, /kept whole/);

  const after = await flows.findOne({ app: 'gym', slug: 'a-plain-flow' });
  assert.equal(after?.proven, undefined, 'marking it is not an edit: still proven');
  assert.deepEqual(after?.steps, before?.steps);

  assert.match(cli('edit', 'gym', 'a-plain-flow', '--no-whole').out, /can be distilled again/);
  const allowed = cli('distill', 'gym', 'a-plain-flow');
  assert.equal(allowed.code, 0, allowed.err);
  assert.match(allowed.out, /"flow": "a-plain-flow"/);

  // Both, or mixed with a step change, is a mistake it says so.
  assert.match(cli('edit', 'gym', 'a-plain-flow', '--whole', '--no-whole').err, /not both/);
  assert.match(cli('edit', 'gym', 'a-plain-flow', '--whole', '--var', 'x=1').err, /run them on their own/);
});
