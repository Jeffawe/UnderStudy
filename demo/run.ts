/**
 * `npm run demo` — Understudy planning a goal no recorded flow covers, from a
 * memory kept in Relate, against the Small Goods store.
 *
 *   1. copy demo/memory.rl to a scratch folder (the committed file stays as is)
 *   2. understudy flows      the memory, rebuilt from the Relate file
 *   3. understudy graph      the planning graph, and what memory is missing
 *   4. understudy run        "request a return" for a new shopper: the planner
 *                            asks which flows make the states it needs true
 *                            (answered here as an agent would), joins them,
 *                            and runs the plan headless
 *   5. the run, read back from the Relate file with Cypher
 *
 * Every step is the real CLI, printed before it runs. `--local` serves the
 * store on localhost and runs against it instead of the hosted copy
 * (https://small-goods.vercel.app); the memory doesn't change — that's
 * `--base-url`, what Understudy has for preview deploys.
 */

import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(fileURLToPath(new URL('..', import.meta.url)));
const local = process.argv.includes('--local');
const scratch = mkdtempSync(join(tmpdir(), 'understudy-demo-'));
const memory = join(scratch, 'memory.rl');
copyFileSync(join(repo, 'demo/memory.rl'), memory);

const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const say = (s: string) => console.log(`\n${bold(s)}`);

// The CLI in a clean environment: nothing from the caller's own Understudy
// settings or a .env, only this demo's memory and the store's public password.
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(MONGODB_|EMBED_|UNDERSTUDY_)/.test(k))),
  UNDERSTUDY_DB: `relate:${memory}`,
  UNDERSTUDY_HOME: join(scratch, 'home'),
  UNDERSTUDY_SECRET_PASSWORD: 'smallgoods-demo',
};
const tsx = import.meta.resolve('tsx');
const cliPath = join(repo, 'src/entry/cli.ts');

/** Exit codes the CLI uses: 0 done, 5 a planned run is waiting for an answer. */
function understudy(...args: string[]): string {
  console.log(dim(`$ understudy ${args.map((a) => (/[\s{"]/.test(a) ? `'${a}'` : a)).join(' ')}`));
  const r = spawnSync(process.execPath, ['--import', tsx, cliPath, ...args], { cwd: scratch, env, encoding: 'utf8' });
  process.stdout.write(r.stdout);
  if (r.status !== 0 && r.status !== 5) throw new Error(`understudy ${args[0]} exited ${r.status}: ${r.stderr.trim() || r.stdout.trim().split('\n').at(-1)}`);
  return r.stdout;
}

// What an agent would answer to each state question here: a new shopper has
// no order and an empty cart, so run the segment that makes each true.
const AGENT: Record<string, string> = { 'has-order': 'check-out', 'cart-has-item': 'add-to-cart' };

async function main() {
  let server: ReturnType<typeof spawn> | undefined;
  const base = local ? 'http://localhost:4173' : 'https://small-goods.vercel.app';
  if (local) {
    server = spawn(process.execPath, [join(repo, 'demo/site/serve.mjs'), '4173'], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 500));
  }
  try {
    say(`Understudy × Relate — Small Goods (${base})`);
    console.log(`memory: a copy of demo/memory.rl at ${memory}`);

    say('1. What memory holds — rebuilt from the Relate file');
    understudy('flows', 'small-goods');

    say('2. The planning graph, and what memory is missing');
    understudy('graph', 'small-goods', '--out', join(scratch, 'graph.rl'));

    say('3. A goal no recorded flow covers: request a return, as a new shopper');
    const sub = ['--sub-goal', 'log in to the store', '--sub-goal', 'request a return for an order'];
    const base_ = local ? ['--base-url', base] : [];
    let out = understudy('run', 'small-goods', 'request a return', ...sub, '--allow-purchases', ...base_);
    for (let i = 0; i < 5; i++) {
      const waiting = /run (\w+) is waiting for an answer:\s*(\{[\s\S]*?\n\})/.exec(out);
      if (!waiting) break;
      const [, runId, json] = waiting;
      const question = JSON.parse(json!) as { kind: string; state?: string };
      const use = question.kind === 'state' ? AGENT[question.state!] : undefined;
      if (!use) throw new Error(`the demo has no scripted answer for: ${json}`);
      console.log(`\n${bold('agent')} ${question.state} isn't true for a new shopper — run ${use} first`);
      out = understudy('answer', runId!, JSON.stringify({ use }), '--allow-purchases', ...base_);
    }
    if (!/PASSED/.test(out)) throw new Error('the run did not pass');

    say('4. The run, read back from the Relate file');
    const query = `MATCH (r:Run {goal: 'request a return'}) WITH r ORDER BY r.startedAt DESC LIMIT 1
MATCH (r)-[p:PLANNED]->(f:Flow)
OPTIONAL MATCH (f)-[:REQUIRES]->(s:State)<-[:ESTABLISHES]-(m:Flow)<-[:PLANNED]-(r)
RETURN r.status AS run, p.at AS step, f.slug AS flow, s.name AS needs, m.slug AS madeBy ORDER BY step`;
    console.log(dim(query));
    const { default: relate } = await import('@relate/relate');
    console.table(relate.Database.open(memory, { readOnly: true }).connect().query(query).rows);

    say('Open it yourself');
    console.log(`  ${memory}  — the memory after this run (demo/memory.rl is unchanged)`);
    console.log('  relate query -d <that file>      (Relate CLI: https://relatedb.ai/docs/get-started/install)');
  } finally {
    server?.kill();
  }
}

main().catch((e: Error) => {
  console.error(`\ndemo failed: ${e.message}`);
  if (/Executable doesn't exist|chromium/i.test(e.message)) console.error('  install the browser first: npx playwright install --only-shell chromium');
  process.exit(1);
});
