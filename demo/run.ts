/**
 * `npm run demo` — Understudy putting together a goal no recorded flow covers,
 * from a memory kept in Relate, against the Small Goods store.
 *
 *   1. copy demo/memory.rl to a scratch folder (the committed file stays as is)
 *   2. understudy flows      the memory, rebuilt from the Relate file
 *   3. understudy graph      memory as a graph, and what it is missing
 *   4. understudy build      "pay with store credit and return it", from the
 *                            segments of two recordings; the page map bridges
 *                            the gap between them, and the graph names the
 *                            state no part makes true (the demo account holds it)
 *   5. understudy run        the new flow, end to end, headless
 *   6. the flow and its run, read back from the Relate file with Cypher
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

/** The CLI, printed before it runs. */
function understudy(...args: string[]): string {
  console.log(dim(`$ understudy ${args.map((a) => (/[\s{"]/.test(a) ? `'${a}'` : a)).join(' ')}`));
  const r = spawnSync(process.execPath, ['--import', tsx, cliPath, ...args], { cwd: scratch, env, encoding: 'utf8' });
  process.stdout.write(r.stdout);
  if (r.status !== 0) throw new Error(`understudy ${args[0]} exited ${r.status}: ${r.stderr.trim() || r.stdout.trim().split('\n').at(-1)}`);
  return r.stdout;
}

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

    say('2. Memory as a graph, and what it is missing');
    understudy('graph', 'small-goods', '--out', join(scratch, 'graph.rl'));

    say('3. A goal no recorded flow covers: pay with store credit, then return the order');
    console.log('   log-in and apply-gift-card come from one recording, the rest from another');
    const goal = 'pay with store credit and return it';
    understudy('build', 'small-goods', goal, 'log-in', 'apply-gift-card', 'find-the-stoneware-mug', 'add-to-cart', 'check-out', 'request-a-return', '--no-verify');
    console.log(`\n${bold('agent')} the demo account has a gift card, so has-gift-card holds — nothing to record`);

    say('4. Run it, end to end');
    const out = understudy('run', 'small-goods', goal, '--allow-purchases', ...(local ? ['--base-url', base] : []));
    if (!/PASSED/.test(out)) throw new Error('the run did not pass');

    say('5. The flow and its run, read back from the Relate file');
    const query = `MATCH (f:Flow {slug: 'pay-with-store-credit-and-return-it'})-[b:BUILT_FROM]->(p:Flow)
OPTIONAL MATCH (p)-[:CUT_FROM]->(r:Flow)
OPTIONAL MATCH (p)-[:REQUIRES]->(s:State)
RETURN b.at AS at, p.slug AS part, r.slug AS cutFrom, s.name AS needs ORDER BY at`;
    console.log(dim(query));
    const { default: relate } = await import('@relate/relate');
    const db = relate.Database.open(memory, { readOnly: true }).connect();
    console.table(db.query(query).rows);
    const runs = `MATCH (r:Run)-[:RAN]->(f:Flow {slug: 'pay-with-store-credit-and-return-it'}) RETURN r.status AS run, r.startedAt AS at ORDER BY at`;
    console.log(dim(runs));
    console.table(db.query(runs).rows);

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
