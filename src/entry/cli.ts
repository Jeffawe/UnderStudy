#!/usr/bin/env node
/**
 * understudy — command line. Agents use the MCP server (entry/mcp.ts) instead;
 * both call the same functions underneath.
 *
 * Argument parsing is hand-rolled on purpose: the surface is small, and a
 * parser library would be more code than it saves.
 */

import { recordLive } from '../adapters/recorder/live.js';
import { parseScript } from '../adapters/recorder/script.js';
import { startExtensionRecorder, DEFAULT_PORT, extensionDir, firefoxExtensionDir } from '../adapters/recorder/extension.js';
import { listRecordings, loadRecording, saveRecording } from '../core/recording-store.js';
import { authKey, loadSession, saveSession } from '../core/auth-cache.js';
import { buildRecording, type RawRecording } from '../core/recording.js';
import { checkVariant, dropVariant, promoteVariant, resolveFlow, runsOf, variantDiff } from '../flows/variants.js';
import type { ReplayResult } from '../core/replay.js';
import { execute, MissingValuesError, type Executed, type ExecuteOptions } from '../flows/execute.js';
import { remember } from '../memory/notes.js';
import { distillRequest, saveDistilled } from '../flows/distill.js';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, resolve as resolvePath } from 'node:path';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { emitFlow, envName as emitEnvName, type Framework } from '../flows/emit.js';
import { start, runGoal } from '../flows/run-goal.js';
import { assemble } from '../flows/assemble.js';
import { checkStep, editFlow, proveAndSave, proveFlow, runFlow, slugify, type FlowChange, type ProveAndSave } from '../flows/save.js';
import { alignRecording, buildFromParts } from '../flows/parts.js';
import type { Flow } from '../store/types.js';
import { acceptPaths, type RecordedRun } from '../flows/runs.js';
import { listFindings, triage, type Verdict } from '../flows/findings.js';
import { VERSION } from './version.js';
import { defined } from '../core/defined.js';
import { recall, stepLine, type Recall } from '../memory/recall.js';
import { setPlaceholders, appPlaceholders } from '../memory/placeholders.js';
import { handlersFor, setAppHandlers, setAppTimeout, timeoutFor, type AppHandlers } from '../store/app-settings.js';
import * as store from '../store/db.js';
import { readConfig, writeConfig, loadedFrom, HOME, expandHome, writeEnvValues } from '../store/settings.js';

// Piped into `head` and the pipe closed early: stop quietly, like other CLIs.
process.stdout.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EPIPE') process.exit(0);
  throw e;
});

const USAGE = `understudy — learn a web app, then test it by intent

USAGE
  understudy <command> [options]
  understudy --version

COMMANDS
  config                where settings come from; set them, or point at an env file
  doctor                check the database, vector search and embedder
  flush                 a Relate store (UNDERSTUDY_DB=relate:<file.rl>): write the
                        file now (it's written shortly after changes anyway);
                        --force keeps your working copy, --reload takes the file
  reembed               rebuild every vector with the model now configured, then
                        re-fit each app's recall cutoffs from its kept goals
  calibrate <app>       fit when recall calls a goal known, for this app and model
  record <app>          capture a flow in your own Chrome, with the extension
  extension             where the Chrome extension is, and how to load it
  app <app>             an app's settings, e.g. --placeholder email, --timeout 20000,
                        --dismiss button="Accept cookies" (clicked whenever it appears;
                        repeatable, --no-dismiss clears), --dialogs accept|dismiss|default
  import <app> <file>   read an existing Playwright script into a recording
  recordings [app]      list captured recordings
  save <hash> "<name>"  prove a recording by replaying it, then save it as a flow
  build <app> "<name>" <part>…
                        a flow from saved flows and segments, in order; an argument
                        that is JSON is a step of its own between them, e.g.
                        '{"action":"click","role":"link","name":"Cart"}'
  flows <app>           list an app's saved flows and how each last ran
  graph <app>           write the app's memory as a graph to a Relate file to open and
                        query (--out <file.rl>), and list what memory is missing
  replay <hash>         re-run a recording file headless
  replay <app> <flow>   re-run a saved flow; records the run, drift and findings
  prove <app> <flow>    prove a saved flow where it stands; one that buys something
                        is replayed up to that step, checked, and never pressed
  edit <app> <flow> --before <n> --step '<json>'
                        add a step to a saved flow: a person's step or a wait, e.g.
                        '{"action":"human","value":"Accept the visit","hints":{"untilText":"Accepted"}}'
  edit <app> <flow> --at <n|id> --set '<json>'   (or --remove)
                        change a step's fields (null clears one), or remove it;
                        a name or value may use {{var}}, with --var var=default
  findings <app>        what looked broken, most severe first
  recall <app> "<goal>" what memory knows about a goal — nothing runs
  run <app> "<goal>"    find the flow that does the goal, and run it
  distill <app> <flow>  print a saved flow's steps for an agent to name and split
  remember <app> <file> store facts, lessons and findings from a JSON batch
  emit <app> <flow>     print a saved flow as a Playwright or Cypress test
  promote <app> <flow> --variant <name>
                        make a variant the main flow, once its branch has merged
  drop <app> <flow> --variant <name>
                        delete a variant's copy; that variant uses the main flow again

  MCP server for agents: understudy-mcp (see REASONER.md).

RECORD (in your own Chrome — load extension/ unpacked once, see extension/README.md)
  --port <n>            port the extension talks to (default 7397)

RECORD --new-browser (opt-in: a fresh browser Understudy opens; needs
                      "npx playwright install chromium", ~350 MB)
  --url <baseUrl>       required the first time you use an app; remembered after
  --max-minutes <n>     stop recording after n minutes (default 30)
  --arm-manually        drive to the starting point yourself, unrecorded, then
                        press Enter to start capturing — e.g. to skip the login
  --value REF=value     credentials the saved session is keyed on (repeatable)
  --fresh               ignore any saved session and sign in again

IMPORT
  --url <baseUrl>       resolves goto('/') when the script relies on a baseURL
  --until <n>           keep only the first n steps (stop before a real purchase)

REPLAY and SAVE
  --value REF=value     supply a value the recording deliberately doesn't store,
                        e.g. --value SECRET.password=hunter2 (repeatable)
  --headed              watch it replay
  --allow-purchases     replay a flow marked destructive (refused by default)
  --until-commit        run a destructive flow up to its commit step: checked, never pressed
  --variant <name>      a branch or deploy: use (or save) its copy of each flow, never
                        the main one — also for run, recall, prove, edit and emit
  --base-url <url>      run against the app at this address, e.g. a preview deploy

SAVE and BUILD
  --from <flow>         save: the recording is built on that flow (repeatable, in
                        order): it has all of its steps, and follows its changes
  --slug <name>         the flow's short name (default: made from the name)
  --intent <text>       what the flow is for, if different from its name
  --force               save even though the proving replay failed

FINDINGS
  --all                 include findings already triaged
  --triage <fp>=<verdict>  route a finding: issue, lesson, noise — or expected,
                        for a changed path the app made on purpose (repeatable)

RUN
  --flow <slug>         skip matching and run this flow (for an UNSURE match)
  --dry-run             say which flow would run, and run nothing
  plus --value, --headed, --allow-purchases as for replay

EMIT
  --framework <name>    playwright-ts (default) or cypress-js
  --out <file>          write to a file instead of printing

CALIBRATE
  --goals <file>        goals to fit on, kept for next time (reembed re-fits from them):
                        {"known": {"<flow-slug>": ["how someone would ask", …]},
                         "unknown": ["a goal that sounds like the app but isn't in it", …]}
  --template            print a goals file to fill in, listing the app's flows
  --dry-run             fit and show, keep nothing

DISTILL
  --save <file>         store the agent's answer (validated first)

RECALL
  --limit <n>           how many flows and notes to show (default 5)
  --steps               list the known flow's steps

SETTINGS — from the environment, --env-file <path>, the file saved with
"understudy config", or ./.env (first wins)
  UNDERSTUDY_DB         where memory is kept, as a URL: mongodb(+srv)://,
                        postgres://, mysql://, mariadb://, sqlserver://,
                        oracle://, or sqlite[:<path>] (the default, a file in
                        ~/.understudy). MONGODB_URI still works.
  EMBED_URL, EMBED_MODEL, EMBED_KEY, EMBED_DIMS   optional embedding model
  UNDERSTUDY_<REF>      login values: a recording's SECRET.password reads
                        UNDERSTUDY_SECRET_PASSWORD (or pass --value)
`;

// --- arguments ---------------------------------------------------------------

/** Values accumulate per key, so repeatable flags (--value) keep every value. */
type Flags = Map<string, Array<string | true>>;

function parseArgs(argv: string[]): { flags: Flags; positional: string[] } {
  const flags: Flags = new Map();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('-')) {
      positional.push(arg);
      continue;
    }
    const key = arg.replace(/^--?/, '');
    const next = argv[i + 1];
    const value: string | true = next !== undefined && !next.startsWith('-') ? next : true;
    if (typeof value === 'string') i++;
    flags.set(key, [...(flags.get(key) ?? []), value]);
  }
  return { flags, positional };
}

/** Last string value for a flag. */
const str = (v: Array<string | true> | undefined): string | undefined =>
  (v ?? []).filter((x): x is string => typeof x === 'string').at(-1);

/** Every string value for a repeatable flag. */
const all = (flags: Flags, key: string): string[] =>
  (flags.get(key) ?? []).filter((x): x is string => typeof x === 'string');

function fail(message: string, hint?: string): never {
  console.error(`error: ${message}`);
  if (hint) console.error(`  ${hint}`);
  process.exit(1);
}

/** --value REF=value, repeatable → { REF: value }. */
function valuesFromFlags(flags: Flags): Record<string, string> {
  const values: Record<string, string> = {};
  for (const v of all(flags, 'value')) {
    const eq = v.indexOf('=');
    if (eq < 0) fail('--value must be REF=value');
    values[v.slice(0, eq)] = v.slice(eq + 1);
  }
  return values;
}

// --- apps --------------------------------------------------------------------

/**
 * An app's base URL, remembered in the database after first use so the app
 * name alone is enough next time.
 */
async function resolveBaseUrl(slug: string, flag: string | undefined): Promise<string> {
  const { apps } = await store.collections();
  if (flag) {
    await apps.updateOne(
      { slug },
      { $set: { 'urls.default': flag }, $setOnInsert: { slug, name: slug, createdAt: new Date() } },
      { upsert: true },
    );
    return flag;
  }
  const known = (await apps.findOne({ slug }))?.urls.default;
  return known ?? fail(`no base URL for '${slug}'`, 'pass --url the first time you use an app');
}

// --- doctor / reembed --------------------------------------------------------

/**
 * Is everything connected? Connects to the database, creates any missing
 * collections and indexes, checks the embedding model with one real request,
 * and reports whether vector search is ready. Same against local and Atlas.
 */
async function cmdDoctor() {
  console.log(`database   ${store.describeChoice()}`);
  const db = await store.connect();
  console.log(`server     ${await db.serverInfo()}`);
  await store.ensureSchema();
  console.log('schema     collections and indexes present');

  const { embedderConfig, embed } = await import('../store/embed.js');
  const cfg = embedderConfig();
  if (!cfg) {
    console.log('embedder   none configured — search will match names only (set EMBED_KEY for Voyage)');
  } else {
    const [v] = await embed(['understudy doctor'], 'query', cfg);
    console.log(`embedder   ${cfg.model} at ${new URL(cfg.url).host} — ok, ${v!.length} numbers per vector`);
  }

  // Replay needs the headless browser; recording happens in your own Chrome.
  try {
    const b = await chromium.launch({ headless: true });
    await b.close();
    console.log('browser    headless Chromium ready (replay)');
  } catch {
    console.log('browser    headless Chromium MISSING — replay needs it: npx playwright install --only-shell chromium');
    process.exitCode = 1;
  }
  if (!existsSync(chromium.executablePath())) {
    console.log('           (full Chromium not installed — only needed for record --new-browser and --headed)');
  }

  // The planning graph: which engine answers, and what each app's memory is missing.
  const { engineSetting, gapLines, loadGraph, makeGraph } = await import('../plan/graph.js');
  const engine = (await makeGraph({ flows: [], pages: [] })).engine;
  console.log(`graph      ${engine === 'relate' ? 'Relate, embedded' : engineSetting() === 'relate' ? "plain — Relate can't load (see above)" : 'plain (UNDERSTUDY_GRAPH=plain)'}`);
  const { flows } = await store.collections();
  for (const app of ((await flows.distinct('app')) as string[]).sort()) {
    const gaps = (await loadGraph(app)).gaps();
    const unmade = gapLines({ ...gaps, unusedStates: [], flowsWithoutPages: [] });
    const others = gaps.unusedStates.length + gaps.flowsWithoutPages.length;
    if (!unmade.length && !others) continue;
    for (const line of unmade) console.log(`gap        ${app}: ${line}`);
    if (others) console.log(`gap        ${app}: ${others} more (states nothing needs, flows without pages) — understudy graph ${app}`);
  }

  const states = await store.waitForVectorIndexes(60_000).catch(() => store.vectorIndexStates());
  for (const s of states) {
    console.log(`vector     ${s.collection.padEnd(6)} ${s.queryable ? 'ready' : `NOT READY (${s.status})`}`);
  }
  if (!states.every((s) => s.queryable)) {
    console.log('\nvector search is not ready yet — a new index can take a minute; run doctor again.');
    process.exitCode = 1;
  }
}

/** A Relate store writes its file shortly after changes; this writes it now, or settles a file that changed underneath. */
async function cmdFlush(flags: Flags) {
  console.log(await store.flushStore({ force: flags.has('force'), reload: flags.has('reload') }));
}

async function cmdReembed() {
  const { reembed } = await import('../store/reembed.js');
  const r = await reembed();
  console.log(`re-embedded ${r.flows} flows and ${r.notes} notes with ${r.model}`);

  // A new model scores on a new scale: re-fit the cutoffs wherever there are goals to fit on.
  const { recalibrateAll } = await import('../memory/calibrate.js');
  const { refitted, withoutGoals } = await recalibrateAll();
  for (const c of refitted) {
    console.log(`calibrated ${c.app}: ${c.saved ? `${cutoffLine(c.after)} — ${c.after.correct}/${c.total} goals right` : `not saved — ${c.notes.join('; ')}`}`);
  }
  for (const app of withoutGoals) console.log(`not calibrated ${app}: no goals kept — run: understudy calibrate ${app} --template`);
}

const cutoffLine = (c: { strong: number; good: number; margin: number }) =>
  `strong ${c.strong.toFixed(3)}, good ${c.good.toFixed(3)} + margin ${c.margin.toFixed(3)}`;

/**
 * understudy calibrate <app> [--goals file] [--dry-run]   fit recall's cutoffs
 * understudy calibrate <app> --template                   a goals file to fill in
 */
async function cmdCalibrate(positional: string[], flags: Flags) {
  const [app] = positional;
  if (!app) fail('calibrate needs an app', 'understudy calibrate myapp --goals goals.json');
  const { calibrate } = await import('../memory/calibrate.js');

  if (flags.has('template')) {
    const { flows } = await store.collections();
    const list = await flows.find({ app }, { projection: { slug: 1, title: 1 } }).toArray();
    if (!list.length) fail(`no flows for '${app}'`);
    const known = Object.fromEntries(list.map((f) => [f.slug, [`<another way to say: ${f.title}>`]]));
    console.log(JSON.stringify({ known, unknown: ['<a goal that sounds like this app, but that it has no flow for>'] }, null, 2));
    return;
  }

  let goals: { known: { flow: string; goal: string }[]; unknown: string[] } | undefined;
  const file = str(flags.get('goals'));
  if (file) {
    let raw: { known?: Record<string, string[]>; unknown?: string[] };
    try { raw = JSON.parse(await readFile(file, 'utf8')); } catch (e) { fail(`can't read ${file}: ${(e as Error).message}`); }
    const placeholder = (g: string) => /^<.*>$/.test(g.trim());
    goals = {
      known: Object.entries(raw.known ?? {}).flatMap(([flow, gs]) => (gs ?? []).filter((g) => !placeholder(g)).map((goal) => ({ flow, goal }))),
      unknown: (raw.unknown ?? []).filter((g) => !placeholder(g)),
    };
  }

  const c = await calibrate(app, { ...(goals ? { goals } : {}), ...(flags.has('dry-run') ? { dryRun: true } : {}) });
  console.log(`${c.app} with ${c.model}: ${c.flows} flows, ${c.total} goals — ${c.goals.known} known + ${c.goals.fromRuns} from runs, ${c.goals.unknown} unknown + ${c.goals.leftOut} by leaving a flow out\n`);
  console.log(`before  ${cutoffLine(c.before)}  (${c.before.source})  ${c.before.correct}/${c.total} right`);
  console.log(`fitted  ${cutoffLine(c.after)}  ${c.after.correct}/${c.total} right`);
  if (c.mistakes.length) {
    console.log('\nstill wrong with the fitted cutoffs');
    for (const m of c.mistakes) {
      console.log(`  ${m.verdict === 'known' ? 'called known' : 'missed     '}  ${m.score.toFixed(3)}${m.next !== undefined ? ` (next ${m.next.toFixed(3)})` : ''}  "${m.goal}" → ${m.top ?? '-'}${m.expected ? `, wanted ${m.expected}` : ''}`);
    }
  }
  if (c.misranked.length) {
    console.log(`\n${c.model} ranked another flow first for ${c.misranked.length} known goal(s) — no cutoff fixes that:`);
    for (const m of c.misranked) console.log(`  "${m.goal}" → ${m.top}, wanted ${m.expected}`);
  }
  for (const n of c.notes) console.log(`\nnote: ${n}`);
  console.log(c.saved ? '\nsaved — recall uses these cutoffs for this app with this model' : flags.has('dry-run') ? '\ndry run — nothing kept' : '\nnot saved (goals kept) — add more and run again');
  if (!c.saved && !flags.has('dry-run')) process.exitCode = 1;
}

// --- config ------------------------------------------------------------------

/**
 * understudy config                          where settings come from (no secrets shown)
 * understudy config --env-file <path>        read settings from this env file from now on
 * understudy config set KEY=value [...]      write settings into that env file
 * understudy config --clear                  forget the saved env file
 */
async function cmdConfig(positional: string[], flags: Flags) {
  const [sub, ...pairs] = positional;
  const cfg = readConfig();

  if (flags.has('clear')) {
    delete cfg.envFile;
    console.log(`saved ${await writeConfig(cfg)} — no env file remembered`);
    return;
  }
  const chosen = str(flags.get('env-file'));
  if (chosen) {
    cfg.envFile = resolvePath(expandHome(chosen));
    console.log(`saved ${await writeConfig(cfg)} — settings will be read from ${cfg.envFile}`);
    if (!existsSync(cfg.envFile)) console.log('  (that file does not exist yet — create it, or use `understudy config set KEY=value`)');
  }

  if (sub === 'set') {
    if (!pairs.length || pairs.some((p) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(p))) {
      fail('config set needs KEY=value pairs', 'understudy config set UNDERSTUDY_DB="mongodb+srv://…" EMBED_KEY=…');
    }
    const values = Object.fromEntries(pairs.map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]));
    const file = await writeEnvValues(values).catch((e: Error) => fail(e.message));
    console.log(`wrote ${pairs.map((p) => p.slice(0, p.indexOf('='))).join(', ')} to ${file}`);
    return;
  }
  if (sub) fail(`unknown: config ${sub}`, 'understudy config [set KEY=value …] [--env-file <path>] [--clear]');
  if (chosen) return;

  // Show where everything comes from — never the secrets themselves.
  const shown = (k: string) => (process.env[k] ? 'set' : 'not set');
  console.log(`config file   ${join(HOME, 'config.json')}${existsSync(join(HOME, 'config.json')) ? '' : ' (none yet)'}`);
  console.log(`env file      ${cfg.envFile ?? 'none saved — use --env-file <path> or `config set`'}`);
  console.log(`read now      ${loadedFrom.length ? loadedFrom.join(', ') : 'no env files (only the environment)'}`);
  const db = (() => { try { const c = store.dbChoice(); return `${store.describeChoice(c)}  (from ${c.from})`; } catch (e) { return (e as Error).message; } })();
  console.log(`database      ${db}`);
  const defaulted = !process.env.EMBED_URL && !process.env.EMBED_MODEL && process.env.EMBED_KEY;
  console.log(`EMBED_URL     ${process.env.EMBED_URL || (defaulted ? 'not set — Voyage, the default' : 'not set (goals match flow names, not meaning)')}`);
  console.log(`EMBED_MODEL   ${process.env.EMBED_MODEL || (defaulted ? 'not set — voyage-4-lite, the default' : 'not set')}`);
  console.log(`EMBED_KEY     ${shown('EMBED_KEY')}`);
  const logins = Object.keys(process.env).filter((k) => k.startsWith('UNDERSTUDY_') && !['UNDERSTUDY_HOME', 'UNDERSTUDY_DB', 'UNDERSTUDY_DB_NAME', 'UNDERSTUDY_TIMEOUT_MS', 'UNDERSTUDY_NO_INSTALL', 'UNDERSTUDY_HEADLESS'].includes(k) && !k.endsWith('_DIR'));
  console.log(`login values  ${logins.length ? logins.join(', ') : 'none (a recording\'s SECRET.password reads UNDERSTUDY_SECRET_PASSWORD)'}`);
}

// --- record ------------------------------------------------------------------

/**
 * Wait for Enter in the terminal. Deliberately not anything on the page: an
 * in-page control would itself be recorded as the first step.
 */
function waitForEnter(prompt: string): Promise<void> {
  if (!process.stdin.isTTY) {
    fail('--arm-manually needs a terminal to read the Enter keypress from');
  }
  return new Promise((resolve) => {
    console.log(prompt);
    const finish = () => {
      process.stdin.off('data', finish);
      process.stdin.off('end', finish);
      process.stdin.pause();
      resolve();
    };
    process.stdin.resume();
    process.stdin.once('data', finish);
    process.stdin.once('end', finish);
  });
}

function printEvents(recording: RawRecording) {
  for (const e of recording.events) {
    const value = e.value !== undefined ? ` = "${e.value}"` : e.valueRef ? ` = <${e.valueRef}>` : '';
    const check = e.action === 'assert' ? ` (${String(e.hints?.assert ?? 'visible')})` : '';
    const by = typeof e.hints?.by === 'string' ? `[${e.hints.by}] ` : '';
    console.log(`  ${String(e.seq).padStart(2)}  ${e.action.padEnd(7)} ${(e.role ?? '').padEnd(9)} ${by}${e.name ?? e.testId ?? e.css ?? ''}${value}${check}`);
  }
}

async function cmdRecord(positional: string[], flags: Flags) {
  const slug = positional[0] ?? fail('record needs an app name', 'understudy record myapp');
  // The extension is the recorder. The fresh-browser one is opt-in, because it
  // needs Playwright's full Chromium (~350 MB), which isn't installed by default
  // — replay only needs the headless build.
  if (!flags.has('new-browser')) return cmdRecordExtension(slug, flags);
  if (!existsSync(chromium.executablePath())) {
    fail(
      "--new-browser needs Playwright's full Chromium (~350 MB), which isn't installed",
      'install it with: npx playwright install chromium   — or record in your own Chrome with the extension (the default)',
    );
  }
  const baseUrl = await resolveBaseUrl(slug, str(flags.get('url')));
  const values = valuesFromFlags(flags);
  const armManually = flags.has('arm-manually');

  console.log(`recording ${slug} at ${baseUrl}`);

  // A saved session only makes sense when capture starts late: if the login is
  // part of what we're recording, restoring one would skip the very steps the
  // recording exists to capture.
  const key = authKey(slug, values);
  const cached = armManually && key && !flags.has('fresh') ? await loadSession(slug, key) : undefined;
  if (cached) console.log(`session: restored (saved ${cached.savedAt})`);
  else if (armManually) console.log('session: none — sign in yourself before pressing Enter');
  console.log();

  const recording = await recordLive({
    appSlug: slug,
    startUrl: baseUrl,
    ...(cached ? { storageState: cached.storageState } : {}),
    ...(flags.has('max-minutes') ? { maxMinutes: Number(str(flags.get('max-minutes'))) } : {}),
    ...(armManually
      ? {
          armWhen: () =>
            waitForEnter(
              'drive to the point you want to start from — nothing is being recorded yet.\n' +
                'press Enter here to begin capturing.',
            ),
          // Saved at arm time: this is the state the recording claims to start
          // from, and the steps that follow may well log out of it.
          onArmed: async ({ context, sig }) => {
            console.log(`\narmed at ${sig}\n`);
            const path = key ? await saveSession(slug, key, await context.storageState(), sig) : undefined;
            if (path) console.log(`session saved  ${path}`);
            return { sessionSaved: Boolean(path) };
          },
        }
      : {}),
  });

  if (!recording.events.some((e) => e.action !== 'goto')) {
    console.error('\nnothing was recorded — no actions beyond the opening navigation. Not saved.');
    process.exitCode = 2;
    return;
  }

  const { path, existed } = await saveRecording(recording);
  console.log(`\ncaptured ${recording.events.length} events`);
  printEvents(recording);

  const approximate = recording.events.filter((e) => e.resolution === 'unresolved').length;
  if (approximate) console.log(`\n${approximate} step(s) have approximate role/name — replay will resolve them.`);
  if (recording.entry?.requiresSession) {
    console.log(`\nthis recording starts from a signed-in browser (${recording.entry.startState}).`);
    console.log('  replay restores the saved session for these --value credentials.');
  }
  console.log(`\nhash  ${recording.hash}${existed ? '  (identical recording already existed)' : ''}`);
  console.log(`saved ${path}`);
}

/**
 * Record in the Chrome you already have open: this waits for the Understudy
 * extension, which records the tab you start it on (see extension/README.md).
 */
async function cmdRecordExtension(slug: string, flags: Flags) {
  const port = Number(str(flags.get('port')) ?? DEFAULT_PORT);
  const rec = await startExtensionRecorder({ appSlug: slug, port }).catch((e: Error) =>
    fail(`couldn't listen on port ${port}: ${e.message}`, 'another recording may be waiting — or pass --port and set the same port in the extension'),
  );
  console.log(`waiting for the Understudy extension (${rec.url})`);
  console.log(`  in Chrome: go to where the flow starts, click the Understudy icon, then "Record from this page".`);
  console.log(`  (extension not loaded yet? understudy extension — it says where it is and how)`);
  console.log(`  stop from the extension when you're done (or press Ctrl+C here to stop and keep what was recorded).\n`);

  const onSigint = () => rec.stop();
  process.once('SIGINT', onSigint);
  const out = await rec.done;
  process.off('SIGINT', onSigint);

  if (!out.started || !out.recording.events.some((e) => e.action !== 'goto')) {
    console.error('nothing was recorded — no actions beyond opening the page. Not saved.');
    process.exitCode = 2;
    return;
  }
  const { path, existed } = await saveRecording(out.recording);
  console.log(`captured ${out.recording.events.length} events`);
  printEvents(out.recording);
  if (out.droppedUploads) {
    console.log(`\n${out.droppedUploads} file upload(s) NOT recorded — a page can't say which file was chosen.`);
    console.log('  write that part as a Playwright script and `understudy import` it instead.');
  }
  if (out.saveAs) {
    // Ticked "Save as a flow when I stop": prove and save it now, here.
    console.log(`\nsaving it as "${out.saveAs}" (you ticked "Save as a flow when I stop")\n`);
    await saveAndReport(out.recording, out.saveAs, { values: valuesFromFlags(flags) });
    return;
  }
  if (out.sessionPath) {
    console.log(out.recording.entry?.requiresSession
      ? '\nyou said you were signed in: replay starts from your sign-in (saved locally, 0600).'
      : '\nthe tab\'s sign-in was copied; `save` keeps it only if the flow turns out to need it.');
  }
  console.log(`\nhash  ${out.recording.hash}${existed ? '  (identical recording already existed)' : ''}`);
  console.log(`saved ${path}`);
  console.log(`\nnext: understudy save ${out.recording.hash} "<what this flow does>"`);
}

/**
 * understudy app <app>                          the app's settings
 * understudy app <app> --placeholder email      keep its email fields as placeholders
 * understudy app <app> --no-placeholders        stop doing that for new flows
 * understudy app <app> --timeout <ms|default>   how long a step may wait
 */
async function cmdApp(positional: string[], flags: Flags) {
  const app = positional[0] ?? fail('app needs an app name', 'understudy app myapp --placeholder email');
  const timeout = str(flags.get('timeout'));
  if (timeout !== undefined) {
    const out = await setAppTimeout(app, timeout === 'default' ? null : Number(timeout)).catch((e: Error) => fail(e.message));
    console.log(`${app}: a step may wait ${out.timeoutMs ? `${out.timeoutMs} ms` : 'the default (UNDERSTUDY_TIMEOUT_MS, else 10000 ms)'}`);
  }
  // What pops up on its own: --dismiss button="Accept cookies" (repeatable), --dialogs accept|dismiss|default.
  const dismiss = all(flags, 'dismiss');
  const dialogs = str(flags.get('dialogs'));
  const handled = dismiss.length || flags.has('no-dismiss') || dialogs !== undefined;
  if (handled) {
    const list = dismiss.map((d) => {
      const at = d.indexOf('=');
      return at > 0 ? { role: d.slice(0, at), name: d.slice(at + 1).replace(/^"|"$/g, '') } : fail(`--dismiss role=name, e.g. --dismiss button="Accept cookies", not ${d}`);
    });
    const h = await setAppHandlers(app, {
      ...(dismiss.length ? { dismiss: list } : flags.has('no-dismiss') ? { dismiss: null } : {}),
      ...(dialogs !== undefined ? { dialogs: dialogs === 'default' ? null : dialogs } : {}),
    }).catch((e: Error) => fail(e.message));
    printHandlers(app, h);
  }
  const kinds = all(flags, 'placeholder');
  if (!kinds.length && !flags.has('no-placeholders')) {
    if (timeout !== undefined || handled) return;
    const current = await appPlaceholders(app);
    console.log(`${app}: placeholders ${current.length ? current.join(', ') : 'passwords only (the default)'}`);
    console.log(`${app}: a step may wait ${(await timeoutFor(app)) ?? 10000} ms`);
    printHandlers(app, await handlersFor(app));
    return;
  }
  const out = await setPlaceholders(app, flags.has('no-placeholders') ? [] : kinds).catch((e: Error) => fail(e.message));
  console.log(`${app}: placeholders ${out.placeholders.length ? out.placeholders.join(', ') + ' (and passwords)' : 'passwords only'}`);
  for (const c of out.converted) {
    console.log(`  ${c.placeholder.padEnd(14)} now used by ${c.flows.length} flow(s): ${c.flows.slice(0, 4).join(', ')}${c.flows.length > 4 ? ', …' : ''}`);
    console.log(`  ${''.padEnd(14)} value in ${c.valueIn}`);
  }
  if (out.envFile) console.log(`moved the address(es) into ${out.envFile} — memory no longer holds them`);
  else if (out.placeholders.includes('email') && !out.converted.length) console.log('no email fields with stored addresses in its flows — new ones will be converted when saved');
}

/** What the app clicks away, and does with dialogs, at any step. */
function printHandlers(app: string, h: AppHandlers) {
  console.log(`${app}: dismisses ${h.dismiss?.length ? h.dismiss.map((d) => `${d.role} "${d.name}"`).join(', ') : 'nothing'} whenever it appears; dialogs ${h.dialogs ?? 'dismissed (the default)'}`);
}

/** Where the Chrome extension is, and how to load it — it ships inside the package. */
function cmdExtension() {
  console.log('Chrome, Edge, Brave and other Chromium browsers — install it from the Chrome Web Store:');
  console.log('  https://chromewebstore.google.com/detail/understudy-recorder/mdobdjogkgimabdpmbmhhcdeoahoapjf\n');
  console.log(`or load it by hand from:\n  ${extensionDir()}\n`);
  console.log('  1. open the extensions page (chrome://extensions, edge://extensions, …) and turn on Developer mode');
  console.log('  2. click "Load unpacked" and choose the folder above');
  console.log('  3. pin it (puzzle-piece icon) so it is one click away');
  const firefox = firefoxExtensionDir();
  if (existsSync(join(firefox, 'manifest.json'))) {
    console.log(`\nFirefox:\n  ${firefox}\n`);
    console.log('  open about:debugging#/runtime/this-firefox → "Load Temporary Add-on…" → choose manifest.json in that folder');
    console.log('  (Firefox removes temporary add-ons when it restarts)');
  }
  console.log('\nSafari: use `understudy record <app> --new-browser` instead (needs: npx playwright install chromium)');
  console.log('\nthen record with: understudy record <app>');
}

// --- import ------------------------------------------------------------------

async function cmdImport(positional: string[], flags: Flags) {
  const slug = positional[0] ?? fail('import needs an app name', 'understudy import myapp tests/login.spec.ts');
  const file = positional[1] ?? fail('import needs a script path');

  // A script may rely on a baseURL from playwright.config, so goto('/') has no
  // origin. The app's remembered base URL fills that in.
  const fallback = str(flags.get('url')) ?? (await resolveBaseUrl(slug, undefined).catch(() => undefined));
  const { recording: parsed, warnings, dropped } = await parseScript(file, slug, fallback);

  // --until keeps the proven prefix — e.g. everything before a real purchase.
  const until = str(flags.get('until'));
  const recording = until
    ? buildRecording(
        { source: parsed.source, origin: parsed.origin, appSlug: parsed.appSlug, startUrl: parsed.startUrl },
        parsed.events.slice(0, Number(until)),
      )
    : parsed;
  if (until) console.log(`kept ${recording.events.length} of ${parsed.events.length} steps (--until ${until})\n`);

  if (!recording.events.length) {
    console.error(`no Playwright actions found in ${file} — expected calls like page.getByRole(...).click()`);
    process.exitCode = 2;
    return;
  }

  console.log(`parsed ${recording.events.length} events from ${file}\n`);
  printEvents(recording);

  // A clean import with warnings is NOT a clean import: each one is a step
  // that was dropped, and replay will fail somewhere after it.
  if (warnings.length) {
    console.log(`\n${warnings.length} call(s) could not be mapped:`);
    for (const w of warnings.slice(0, 10)) console.log(`  ${w}`);
  }
  // Not fatal — the flow still replays — but it checks less than the script.
  if (dropped.length) {
    console.log(`\n${dropped.length} assertion(s) not kept:`);
    for (const d of dropped.slice(0, 10)) console.log(`  ${d}`);
  }

  const { path, existed } = await saveRecording(recording);
  console.log(`\nhash  ${recording.hash}${existed ? '  (identical recording already existed)' : ''}`);
  console.log(`saved ${path}`);
}

// --- replay ------------------------------------------------------------------

/**
 * Run a recording with everything around it (saved session, lessons, stale
 * sessions) via flows/execute.ts, and say what's worth knowing as it goes.
 */
async function executeWithReport(recording: RawRecording, flags: Flags, opts: { useLessons: boolean }): Promise<ReplayResult> {
  const values = valuesFromFlags(flags);
  const x = await withLoginValues(values, (v) => execute(recording, {
    values: v, headed: flags.has('headed'), useLessons: opts.useLessons, ...personAtTerminal(),
  }))
    .catch((e: Error) => fail(e.message));
  printExecuted(x);
  return x.result;
}

/** What a run found out besides its steps: sessions, lessons, ignored values. */
function printExecuted(x: Executed) {
  if (x.sessionRestoredFrom) console.log(`session: restored (saved ${x.sessionRestoredFrom})`);
  if (x.staleSession) {
    console.log('the restored session did not land where it was recorded, and has been discarded.');
    console.log(`  expected ${x.staleSession.expected}, saw ${x.staleSession.observed}`);
    console.log('  re-record with --arm-manually to refresh it.\n');
  }
  if (x.lessons?.fired) console.log(`lessons  ${x.lessons.fired} fired, ${x.lessons.helped} on steps that have failed before\n`);
  if (x.unusedValues?.length) console.log(`note     no step uses ${x.unusedValues.join(', ')} — misspelt? It was ignored\n`);
}

/** `replay <hash>` runs a recording file; `replay <app> <flow>` runs a saved flow and records the run. */
async function cmdReplay(positional: string[], flags: Flags) {
  if (positional.length >= 2) return cmdReplayFlow(positional[0]!, positional[1]!, flags);

  const hash = positional[0] ?? fail('replay needs a recording hash, or an app and a flow', 'understudy recordings · understudy flows <app>');
  const recording = await loadRecording(hash).catch(() => fail(`no recording '${hash}'`, 'understudy recordings'));
  const result = await executeWithReport(recording, flags, { useLessons: false });
  printReplay(result);
  if (!result.ok) process.exitCode = 3;
}

async function cmdReplayFlow(app: string, slug: string, flags: Flags) {
  await runSavedFlow(app, slug, flags);
}

/**
 * Run one saved flow (flows/save.ts runFlow): the safety gate, the replay, and
 * recording the run. Shared by `replay <app> <flow>` and `run <app> "<goal>"`.
 */
async function runSavedFlow(app: string, slug: string, flags: Flags) {
  const variant = variantFlag(flags);
  const flow = await resolveFlow(app, slug, variant);
  if (!flow) fail(`no flow '${slug}' for app '${app}'`, `understudy flows ${app}`);
  if (flow.variant) console.log(`variant  ${flow.variant}'s copy of '${slug}'`);
  else if (variant) console.log(`variant  ${variant} has no copy of '${slug}' — running the main flow`);
  console.log(`running ${app}/${slug} — ${flow.title}\n`);
  if (flow.proven === false) console.log(`note: '${slug}' is UNPROVEN (${flow.unprovenBecause}) — this run will tell.\n`);
  const baseUrl = str(flags.get('base-url'));
  if (baseUrl) console.log(`against  ${baseUrl} (saved on ${new URL(flow.startUrl).origin})\n`);

  const out = await withLoginValues(valuesFromFlags(flags), (values) => runFlow(flow, defined({
    values, headed: flags.has('headed'), ...personAtTerminal(), stop: flags.has('until-commit') ? 'commit' as const : undefined,
    allowPurchases: flags.has('allow-purchases'), baseUrl, variant,
  }))).catch((e: Error) => fail(e.message));
  if (out.commit) console.log(`stopped before step ${out.commit.index}: ${out.commit.reason}\n`);
  printExecuted(out);
  printReplay(out.result);
  if (out.newlyProven) console.log(`\nproven   '${slug}' passed, so it's no longer marked unproven`);
  printRunReport(out.run);
  if (!out.result.ok) process.exitCode = 3;
}

// --- recall / run ------------------------------------------------------------

function printRecall(r: Recall, showSteps = false) {
  const verdict = { known: 'KNOWN', unsure: 'UNSURE', unknown: "DON'T KNOW" }[r.verdict];
  console.log(`${verdict} — ${r.why}  (matched by ${r.method})\n`);
  if (r.flows.length) {
    console.log('flows');
    for (const f of r.flows) {
      const failedLast = f.lastFailed && (!f.lastPassed || f.lastFailed.at > f.lastPassed);
      const marks = [f.variants?.length && `variants: ${f.variants.join(', ')}`, f.proven === false && 'UNPROVEN', failedLast && 'LAST RUN FAILED', f.pathNotAccepted && 'path not accepted', f.destructive && 'DESTRUCTIVE', f.requiresSession && 'needs session', f.kind === 'segment' && 'segment'].filter(Boolean).join(', ');
      console.log(`  ${f.score.toFixed(3)}  ${f.slug.padEnd(32)} ${f.title}${marks ? `  [${marks}]` : ''}`);
    }
  }
  if (r.notes.length) {
    console.log('\nnotes');
    for (const n of r.notes) console.log(`  ${n.score.toFixed(3)}  ${n.kind.padEnd(6)} ${n.text.slice(0, 100)}`);
  }
  if (r.best && r.steps) {
    console.log(`\n${r.best.slug}: ${r.steps.length} steps${showSteps ? '' : '  (--steps to list them)'}`);
    if (showSteps) {
      for (const s of r.steps) console.log(`  ${stepLine(s)}`);
    }
  }
  if (r.differsFromMain?.length) {
    console.log(`\n${r.best!.slug}, against the main flow:`);
    for (const line of r.differsFromMain) console.log(`  ${line}`);
  }
  for (const need of r.needs ?? []) {
    console.log(`needs    ${need.placeholder} — from ${need.readFrom.join(' or ')}: ${need.set ? 'set' : 'NOT SET'}`);
  }
  for (const gap of r.gaps ?? []) console.log(`gap      ${gap}`);
}

/** What memory knows about a goal. A database query: no browser, nothing runs. */
async function cmdRecall(positional: string[], flags: Flags) {
  const [app, ...goalWords] = positional;
  if (!app || !goalWords.length) fail('recall needs an app and a goal', 'understudy recall myapp "log in"');
  const variant = variantFlag(flags);
  printRecall(await recall(app, goalWords.join(' '), { withSteps: true, limit: Number(str(flags.get('limit')) ?? 5), ...(variant ? { variant } : {}) }), flags.has('steps'));
}

/**
 * Run a goal: find the flow that does it, check it's safe, run it. Only a
 * KNOWN match runs on its own — an unsure one is shown so you can pick, and an
 * unknown one is a cue to record it, never a guess.
 */
async function cmdRun(positional: string[], flags: Flags) {
  const [app, ...goalWords] = positional;
  if (!app || !goalWords.length) fail('run needs an app and a goal', 'understudy run myapp "log in"');
  const goal = goalWords.join(' ');

  // The same run an agent gets (flows/run-goal.ts): which flow, whether it may run, then run it.
  const state = await start(defined({
    app, goal, flow: str(flags.get('flow')), dryRun: flags.has('dry-run'), allowPurchases: flags.has('allow-purchases'),
    stopBeforeCommit: flags.has('until-commit'), variant: variantFlag(flags), baseUrl: str(flags.get('base-url')),
  })).catch((e: Error) => fail(e.message));
  if (state.status === 'blocked') {
    console.log(`not running — ${state.why}`);
    const closest = (state.detail as { closest?: { slug: string; title: string; score: number }[] } | undefined)?.closest ?? [];
    for (const f of closest) console.log(`  ${f.score.toFixed(3)}  ${f.slug.padEnd(32)} ${f.title}`);
    if (closest.length) console.log(`
  if one of these IS it:  understudy run ${app} "${goal}" --flow <slug>\n  if none is:             understudy build ${app} "${goal}" <part>…, or understudy record ${app}`);
    process.exitCode = 4;
    return;
  }
  const flow = await resolveFlow(app, state.flow, variantFlag(flags));
  console.log(`running ${app}/${state.flow}${flow ? ` — ${flow.title}` : ''}`);
  if (state.requires?.length) console.log(`needs    ${state.requires.join(', ')} to be true already for this account`);
  if (flow?.proven === false) console.log(`note     '${state.flow}' is UNPROVEN (${flow.unprovenBecause}) — this run will tell.`);
  if (state.dryRun) {
    console.log('\ndry run — nothing ran');
    return;
  }
  console.log();
  const out = await withLoginValues(valuesFromFlags(flags), (values) => runGoal(state.runId, { values, headed: flags.has('headed'), ...personAtTerminal() }))
    .catch((e: Error) => fail(e.message));
  if (out.commit && out.executed.result.stoppedBefore !== undefined) console.log(`stopped before step ${out.commit.index}: ${out.commit.reason}\n`);
  printExecuted(out.executed);
  printReplay(out.executed.result);
  for (const slug of out.nowProven) console.log(`\nproven   '${slug}' passed, so it's no longer marked unproven`);
  printRunReport(out.recorded);
  if (!out.executed.result.ok) process.exitCode = 3;
}

/**
 * distill <app> <flow>                   print the request for an agent to answer
 * distill <app> <flow> --save <file>     store the agent's answer from a JSON file
 */
async function cmdDistill(positional: string[], flags: Flags) {
  const [app, flow] = positional;
  if (!app || !flow) fail('distill needs an app and a saved flow', 'understudy distill myapp checkout');
  const file = str(flags.get('save'));
  if (!file) {
    console.log(JSON.stringify(await distillRequest(app, flow).catch((e: Error) => fail(e.message)), null, 1));
    return;
  }
  const saved = await saveDistilled(app, flow, JSON.parse(await readFile(file, 'utf8'))).catch((e: Error) => fail(e.message));
  console.log(`distilled ${app}/${saved.flow}`);
  for (const s of saved.segments) {
    console.log(`  segment ${s.slug.padEnd(32)} ${s.steps} steps${s.status === 'same' ? '  (already there, the same steps: one copy)' : s.status === 'replaced' ? '  (replaced the existing one:)' : ''}`);
    for (const line of s.diff ?? []) console.log(`          ${line}`);
  }
  if (saved.unproven?.length) console.log(`  must be proven again: ${saved.unproven.join(', ')}`);
  if (saved.lessons.written || saved.lessons.alreadyKnown) console.log(`  lessons ${saved.lessons.written} new, ${saved.lessons.alreadyKnown} already known`);
}

/** remember <app> <file.json> — a batch of { facts, lessons, findings, reached }. */
async function cmdRemember(positional: string[]) {
  const [app, file] = positional;
  if (!app || !file) fail('remember needs an app and a JSON file', 'understudy remember myapp learned.json');
  const r = await remember(app, JSON.parse(await readFile(file, 'utf8'))).catch((e: Error) => fail(e.message));
  console.log(`facts    ${r.facts.written} new, ${r.facts.alreadyKnown} already known`);
  console.log(`lessons  ${r.lessons.written} new, ${r.lessons.alreadyKnown} already known`);
  console.log(`findings ${r.findings}`);
  console.log(`reached  ${r.reached}`);
}

function printReplay(result: ReplayResult) {
  console.log(`replay ${result.ok ? 'PASSED' : 'FAILED'} in ${(result.durationMs / 1000).toFixed(1)}s\n`);
  for (const s of result.steps) {
    const notes = [
      s.ambiguousByName && `ambiguous: ${s.ambiguousByName.matched} by name, resolved via ${s.ambiguousByName.disambiguatedBy}`,
      s.roleHadNoMatch && `role matched nothing, fell back to ${s.roleHadNoMatch.fellBackTo}`,
      s.roundTripMismatch && `value did not survive: wrote "${s.roundTripMismatch.expected}", read "${s.roundTripMismatch.actual}"`,
      s.held && 'stopped here: its commit — found ready, not pressed',
      s.error,
    ].filter(Boolean).join('; ');
    console.log(`  ${String(s.seq).padStart(2)}  ${s.ok ? 'ok  ' : 'FAIL'}  ${s.action.padEnd(7)} ${(s.sig ?? '').padEnd(28)} ${notes}`);
  }
  console.log(`\npath: ${result.sigSequence.join('  ->  ')}`);

  if (result.signals.length) {
    console.log(`\n${result.signals.length} signal(s) captured:`);
    for (const g of result.signals.slice(0, 12)) {
      console.log(`  [step ${g.duringStep}] ${g.kind}${g.status ? ' ' + g.status : ''}  ${g.text.slice(0, 90)}`);
    }
  }
}

/** What recording the run added: drift against earlier runs, and findings. */
function printRunReport(run: RecordedRun) {
  const { drift } = run;
  if (run.pending) console.log('\npath     CHANGED, not accepted yet — it joins the history once you triage its finding: understudy findings <app> --triage <fp>=expected');
  if (drift.notCompared) console.log(`\ndrift    not compared — ${drift.notCompared}`);
  else if (drift.firstRun) console.log('\ndrift    first passed run of this plan — this path is now the baseline');
  else if (!drift.changed) console.log('\ndrift    same path as recent runs');
  else {
    console.log('\ndrift    PATH CHANGED');
    for (const s of drift.added) console.log(`  new      ${s}`);
    for (const s of drift.removed) console.log(`  gone     ${s}`);
    for (const s of drift.stateChanged) console.log(`  state    ${s}`);
  }
  console.log(`findings ${run.findings.length ? `${run.findings.length} raised or seen again (understudy findings <app>)` : 'none'}`);
  console.log(`run      ${run.runId.toHexString()}`);
}

// --- save / flows / findings -------------------------------------------------

/** What proving found out about signing in, for a recording made from a tab. */
function signInNote(recording: RawRecording, signIn: 'not needed' | 'needed' | 'no session to try'): string | undefined {
  if (!recording.entry?.session) return undefined;
  if (recording.entry.requiresSession) return 'used, as you said you were signed in when recording';
  if (signIn === 'needed') return 'needed — it failed in an empty browser and passed signed in, so it keeps your session';
  return 'not needed — the session copied when you started recording was deleted';
}

/**
 * Prove a recording by replaying it, then save it as a flow. A recording that
 * doesn't replay cleanly is refused — memory only holds flows known to work.
 */
async function cmdSave(positional: string[], flags: Flags) {
  const [hash, ...titleWords] = positional;
  if (!hash || !titleWords.length) {
    fail('save needs a recording hash and a name', 'understudy save <hash> "log in as a member"');
  }
  const loaded = await loadRecording(hash).catch(() => fail(`no recording '${hash}'`, 'understudy recordings'));
  const slug = str(flags.get('slug'));
  const intent = str(flags.get('intent'));
  const parts = all(flags, 'from');
  const aligned = parts.length
    ? await alignRecording(loaded, parts, { slug: slug ?? slugify(titleWords.join(' ')), ...(variantFlag(flags) ? { variant: variantFlag(flags)! } : {}) }).catch((e: Error) => fail(e.message))
    : undefined;
  const recording = aligned?.recording ?? loaded;
  await saveAndReport(recording, titleWords.join(' '), {
    ...(aligned ? { parts: aligned.parts } : {}),
    values: valuesFromFlags(flags), headed: flags.has('headed'),
    verify: !flags.has('no-verify'), force: flags.has('force'),
    ...(slug ? { slug } : {}), ...(intent ? { intent } : {}),
    ...(variantFlag(flags) ? { variant: variantFlag(flags)! } : {}),
  });
}

/** build <app> "<name>" <part>… — a flow from saved parts, proven like any save. */
async function cmdBuild(positional: string[], flags: Flags) {
  const [app, name, ...from] = positional;
  if (!app || !name || !from.length) fail('build needs an app, a name, and the flows it is built from', 'understudy build shop "buy then return" log-in buy-a-mug request-a-return');
  const parts = from.map((p) => {
    if (!p.trim().startsWith('{')) return p;
    try { return JSON.parse(p) as Record<string, unknown>; } catch { return fail(`not a step: ${p}`); }
  });
  const slug = str(flags.get('slug'));
  const built = await buildFromParts(app, parts, {
    slug: slug ?? slugify(name), ownStep: checkStep, ...(variantFlag(flags) ? { variant: variantFlag(flags)! } : {}),
  }).catch((e: Error) => fail(e.message));
  for (const b of built.bridges) console.log(`bridge   ${b}`);
  for (const u of built.unmet) console.log(`unmet    ${u}`);
  await saveRecording(built.recording);
  await saveAndReport(built.recording, name, {
    parts: built.parts, madeBy: 'user', values: valuesFromFlags(flags), headed: flags.has('headed'), verify: !flags.has('no-verify'), force: flags.has('force'),
    ...(slug ? { slug } : {}), ...(str(flags.get('intent')) ? { intent: str(flags.get('intent'))! } : {}),
    ...(variantFlag(flags) ? { variant: variantFlag(flags)! } : {}),
  });
}

/** --variant, checked. */
const variantFlag = (flags: Flags) => {
  try { return checkVariant(str(flags.get('variant'))); } catch (e) { return fail((e as Error).message); }
};

/** Ask a yes/no question in the terminal. No terminal (piped, scripted): the answer is no. */
async function askYesNo(question: string, byDefault = false): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const answer = (await ask(`${question} ${byDefault ? '[Y/n]' : '[y/N]'} `)).trim();
  return answer ? /^y(es)?$/i.test(answer) : byDefault;
}

/** Ask for a line in the terminal. A `signal` withdraws the question. */
async function ask(question: string, signal?: AbortSignal): Promise<string> {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question, signal ? { signal } : {});
  } finally {
    rl.close();
  }
}

/**
 * The terminal as the person a run asks: at a human step, and — in a visible
 * browser — at a step that failed. Nothing to ask without a terminal.
 */
function personAtTerminal(): Pick<ExecuteOptions, 'onHuman' | 'onStuck'> {
  if (!process.stdin.isTTY) return {};
  return {
    onHuman: async (req, signal) => {
      console.log(`\nyour turn  step ${req.seq}: ${req.instruction}`);
      if (req.until) console.log(`           it carries on by itself once the page shows ${req.until.text ? `"${req.until.text}"` : req.until.url}`);
      const line = await ask('           press Enter when it is done, or type "abort": ', signal).catch(() => '');
      if (signal.aborted) console.log('\n           the page shows it done — carrying on');
      return /^abort$/i.test(line.trim()) ? { action: 'abort', reason: 'aborted at the terminal' } : { action: 'done' };
    },
    onStuck: async (st) => {
      console.log(`\nstuck      step ${st.seq} (${st.action}${st.target ? ` "${st.target}"` : ''}) failed: ${st.error}`);
      const yes = await askYesNo('           do it by hand in the browser window, then carry on?');
      return yes ? 'done' : 'abort';
    },
  };
}

/** Ask for a line without showing it (a password): each key shows as *. */
function askHidden(question: string): Promise<string> {
  const stdin = process.stdin;
  process.stdout.write(question);
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.resume();
  return new Promise((resolve) => {
    let typed = '';
    const done = () => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\n');
      resolve(typed);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\u0003') { // Ctrl+C
          stdin.setRawMode(false);
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          if (typed) { typed = typed.slice(0, -1); process.stdout.write('\b \b'); }
          continue;
        }
        if (ch < ' ') continue;
        typed += ch;
        process.stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}

/**
 * Run something that needs login values; if some are missing (nothing ran
 * yet), ask for them in the terminal and run it again. Each one can be typed
 * — hidden if it's a secret — or put in the env file, then Enter. Typed
 * values can be saved to the env file so they aren't asked for again.
 * No terminal: the error says where to put them, and nothing is asked.
 */
async function withLoginValues<T>(values: Record<string, string>, attempt: (values: Record<string, string>) => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await attempt(values);
    } catch (e) {
      if (!(e instanceof MissingValuesError) || !process.stdin.isTTY) throw e;
      values = { ...values, ...(await askForValues(e)) };
    }
  }
}

async function askForValues(e: MissingValuesError): Promise<Record<string, string>> {
  console.log(`\n${e.missing.length === 1 ? 'a login value is' : 'login values are'} needed to replay this, and not set — nothing has run yet.`);
  console.log(`type it, or add it to ${e.envFile} and press Enter.  (Ctrl+C to stop)\n`);
  const typed: Record<string, string> = {};
  const toSave: Record<string, string> = {};
  for (const m of e.missing) {
    const secret = /^SECRET\./i.test(m.placeholder) || /pass|secret|token|key/i.test(m.placeholder);
    const question = `  ${m.placeholder}${secret ? ' (hidden)' : ''}: `;
    const value = secret ? await askHidden(question) : (await ask(question)).trim();
    if (!value) continue; // they put it in the env file — the retry re-reads it
    typed[m.placeholder] = value;
    toSave[m.setOneOf[0]!] = value;
  }
  if (Object.keys(toSave).length) {
    const keys = Object.keys(toSave).join(', ');
    if (await askYesNo(`\n  save ${keys} to ${e.envFile} so you're not asked again?`, true)) {
      const file = await writeEnvValues(toSave).catch((err: Error) => {
        console.log(`  couldn't save it: ${err.message} — using it for this run only`);
      });
      if (file) console.log(`  saved to ${file} (readable only by you)`);
    }
  }
  console.log();
  return typed;
}

/**
 * Prove a recording and keep it as a flow, saying what happened. Used by
 * `save`, and by `record` when the extension's "Save as a flow when I stop" is ticked.
 */
async function saveAndReport(recording: RawRecording, title: string, opts: Omit<ProveAndSave, 'title' | 'keepIfFailed'>) {
  if (opts.verify === false) console.log('saving without a replay — it will be marked unproven until a run passes\n');
  else console.log(`proving ${recording.hash} by replaying it…\n`);
  // No lessons: what gets saved is what the recording does on its own. Proving
  // also works out whether it needs to start signed in (flows/execute.ts: prove).
  let printed = false;
  const out = await withLoginValues(opts.values ?? {}, (values) => proveAndSave(recording, {
    title, ...opts, values,
    keepIfFailed: async (proven) => {
      printReplay(proven.result);
      printed = true;
      console.log('\nthe replay failed, so this would not normally be kept.');
      return askYesNo('keep it anyway, marked unproven (the first run that passes proves it)?');
    },
  })).catch((e: Error) => fail(e.message));

  if (out.proven && !printed) printReplay(out.proven.result);
  const note = out.proven ? signInNote(recording, out.proven.signIn) : undefined;
  if (note) console.log(`\nsign-in  ${note}`);
  if (!out.saved) {
    console.error('\nnot saved — the recording did not replay cleanly' + (recording.entry?.session ? ', signed in or not' : '') + '.');
    console.error('  fix it or re-record; or keep it anyway with --force (or --no-verify to skip the replay), marked unproven.');
    process.exitCode = 3;
    return;
  }
  const { flow } = out;
  for (const c of out.placeholders.converted) console.log(`\nemail    uses ${c.placeholder} (value in ${c.valueIn}) — this app keeps emails out of memory`);
  console.log(`\nsaved    ${flow.app}/${flow.slug}  (${flow.steps.length} steps${flow.embedding ? ', searchable by meaning' : ''})`);
  if (flow.proven === false) console.log(`         UNPROVEN — ${flow.unprovenBecause}. The first run that passes proves it.`);
  if (flow.destructive) console.log(`         DESTRUCTIVE — ${flow.destructiveBecause}. Replays need --until-commit (up to it) or --allow-purchases.`);
  const upTo = provenUpToNote(flow);
  if (upTo) console.log(`         ${upTo}`);
  const ends = out.proven?.result.endChecks;
  if (ends?.length) {
    console.log(`\nhow it ended — add the ones that mean "it ended right" (nothing is added unless you do):`);
    for (const step of ends) console.log(`  understudy edit ${flow.app} ${flow.slug} --before ${flow.steps.length} --step '${JSON.stringify(step).replace(/'/g, "'\\''")}'`);
  }
  if (out.run) printRunReport(out.run);
  console.log(`\nreplay it any time:  understudy replay ${flow.app} ${flow.slug}`);
}

/** "PROVEN UP TO step 2 ("Confirm & Submit")…", for a flow proven only to its commit. */
function provenUpToNote(flow: Flow): string | undefined {
  if (flow.provenUpTo === undefined) return undefined;
  const s = flow.steps[flow.provenUpTo];
  return `PROVEN UP TO step ${flow.provenUpTo}${s?.name ? ` ("${s.name}")` : ''}, its commit — found ready, not pressed. ` +
    'A full run with --allow-purchases proves the rest.';
}

/**
 * `edit <app> <flow>`: add a person's step or a wait (--before n --step '{…}'),
 * change or remove a step (--at n|id --set '{…}' | --remove), set {{var}}
 * defaults (--var name=value). One call, all checked before anything changes.
 */
async function cmdEdit(positional: string[], flags: Flags) {
  const app = positional[0] ?? fail('edit needs an app and a flow', `understudy edit myapp book-a-visit --before 3 --step '{"action":"human","value":"…"}'`);
  const slug = positional[1] ?? fail('edit needs a flow', `understudy flows ${app}`);
  const json = (flag: string): Record<string, unknown> => {
    const raw = str(flags.get(flag))!;
    try { return JSON.parse(raw); } catch { return fail(`--${flag} isn't JSON: ${raw}`); }
  };
  const change: FlowChange = {};
  if (flags.has('step')) {
    const before = Number(str(flags.get('before')) ?? fail('--step needs --before <step index>'));
    change.add = [{ before, step: json('step') }];
  }
  if (flags.has('at')) {
    const raw = str(flags.get('at')) ?? fail('--at needs a step index or id');
    const at = /^\d+$/.test(raw) ? Number(raw) : raw;
    if (flags.has('remove') === flags.has('set')) fail('--at needs --set \'<json>\' or --remove — one of them');
    change.edit = [flags.has('remove') ? { at, remove: true } : { at, set: json('set') }];
  }
  const vars = all(flags, 'var');
  if (vars.length) {
    change.vars = Object.fromEntries(vars.map((v) => {
      const eq = v.indexOf('=');
      if (eq < 0) fail('--var must be name=value');
      return [v.slice(0, eq), v.slice(eq + 1)];
    }));
  }
  if (!change.add && !change.edit && !change.vars) fail('edit needs --before/--step, --at with --set or --remove, or --var', `understudy edit ${app} ${slug} --at 3 --set '{"name":"{{bundle}} bundle"}' --var bundle=Family`);
  const flow = await editFlow(app, slug, change, variantFlag(flags)).catch((e: Error) => fail(e.message));
  console.log(`edited   ${app}/${slug}: ${flow.unprovenBecause?.replace(/^edited: | — .*$/g, '')} (${flow.steps.length} steps now)`);
  if (flow.vars) console.log(`         variables: ${Object.entries(flow.vars).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(', ')}`);
  console.log(`         UNPROVEN until a run passes — understudy prove ${app} ${slug}`);
}

/** `prove <app> <flow>`: prove a saved flow without committing anything. */
async function cmdProve(positional: string[], flags: Flags) {
  const app = positional[0] ?? fail('prove needs an app and a flow', 'understudy prove myapp book-a-visit');
  const slug = positional[1] ?? fail('prove needs a flow', `understudy flows ${app}`);
  const out = await withLoginValues(valuesFromFlags(flags), (values) => proveFlow(app, slug, { values, headed: flags.has('headed'), ...(variantFlag(flags) ? { variant: variantFlag(flags)! } : {}) }))
    .catch((e: Error) => fail(e.message));
  if (out.commit) console.log(`stopping before step ${out.commit.index}: ${out.commit.reason}\n`);
  printReplay(out.result);
  printRunReport(out.run);
  const upTo = provenUpToNote(out.flow);
  if (out.newlyProven) console.log(`\nproven   '${slug}'${upTo ? ` — ${upTo}` : ''}`);
  else if (out.result.ok) console.log(`\npassed   '${slug}' was already proven this far`);
  if (!out.result.ok) process.exitCode = 3;
}

async function cmdFlows(positional: string[]) {
  const app = positional[0] ?? fail('flows needs an app name', 'understudy flows myapp');
  const { flows, runs } = await store.collections();
  const rows = await flows.find({ app }, { projection: { embedding: 0, steps: 0 } }).sort({ slug: 1, variant: 1 }).toArray();
  if (!rows.length) {
    console.log(`no flows for '${app}' yet — record one, then \`understudy save <hash> "<name>"\``);
    return;
  }
  for (const f of rows) {
    const last = await runs.find({ app, plan: [f.slug], ...runsOf(f.variant) }).sort({ startedAt: -1 }).limit(1).next();
    const status = last ? `${last.status} ${last.startedAt.toISOString().slice(0, 16).replace('T', ' ')}` : 'never run';
    const marks = [f.proven === false && 'UNPROVEN', f.provenUpTo !== undefined && `proven to step ${f.provenUpTo}`, f.destructive && 'DESTRUCTIVE', f.requiresSession && 'needs session', f.kind === 'segment' && 'segment', f.madeBy === 'agent' && 'made by an agent']
      .filter(Boolean).join(', ');
    const name = f.slug;
    console.log(`  ${name.padEnd(32)} ${status.padEnd(24)} ${f.title}${marks ? `  [${marks}]` : ''}`);
    if (f.variant) for (const line of (await variantDiff(app, f.variantOf ?? f.slug, f.variant)).slice(0, 6)) console.log(`      ${line}`);
  }
}

// --- graph -------------------------------------------------------------------

/**
 * Write one app's planning graph to a Relate file, to open and query: its
 * flows, the states they need and make true, its pages and the links between
 * them. A copy, rebuilt whole each time — documents stay the memory. Prints
 * what's missing from memory (gaps) too.
 */
async function cmdGraph(positional: string[], flags: Flags) {
  const app = positional[0] ?? fail('graph needs an app name', 'understudy graph myapp [--out ./myapp.rl]');
  const variant = checkVariant(str(flags.get('variant')));
  const out = resolvePath(expandHome(str(flags.get('out')) ?? join(HOME, 'graphs', `${app}${variant ? `@${variant}` : ''}.rl`)));
  if (!out.endsWith('.rl')) fail(`--out must end in .rl (a single-file Relate store), not ${out}`);

  const { loadGraphData, gapLines } = await import('../plan/graph.js');
  const { loadRelate, relateGraph } = await import('../plan/relate.js');
  await loadRelate().catch((e: Error) => fail(`the Relate graph engine can't load: ${e.message.split('\n')[0]}`, 'npm install @relate/relate'));
  const data = await loadGraphData(app, variant);
  if (!data.flows.length) fail(`no flows for '${app}' yet`, 'record one, then `understudy save <hash> "<name>"`');

  await mkdir(join(out, '..'), { recursive: true });
  const graph = await relateGraph(data, { path: out }).catch((e: Error) =>
    fail(`couldn't write ${out}: ${e.message.split('\n')[0]}`, 'a Relate file opens in one process at a time — is it open somewhere else (relate, or another understudy graph)?'));

  const states = new Set(data.flows.flatMap((f) => [...(f.requires ?? []), ...(f.establishes ?? [])]));
  const links = data.pages.reduce((n, p) => n + p.links.length, 0);
  console.log(`wrote ${out}`);
  console.log(`  ${data.flows.length} flows, ${states.size} states, ${data.pages.length} pages, ${links} links${variant ? ` (as variant ${variant} sees them)` : ''}`);
  const gaps = gapLines(graph.gaps());
  console.log(gaps.length ? `\ngaps\n${gaps.map((g) => `  ${g}`).join('\n')}` : '\nno gaps');
  console.log(`\nopen it: relate query -d ${out}`);
  console.log(`  e.g. MATCH (f:Flow)-[:REQUIRES]->(s:State)<-[:ESTABLISHES]-(m:Flow) RETURN f.slug, s.name, m.slug;`);
}

async function cmdFindings(positional: string[], flags: Flags) {
  const app = positional[0] ?? fail('findings needs an app name', 'understudy findings myapp');
  const { findings } = await store.collections();
  // --triage <fingerprint>=<verdict>, repeatable.
  const asked = (flags.get('triage') ?? []).filter((v): v is string => typeof v === 'string').map((v) => {
    const [fingerprint, verdict] = v.split('=');
    return { fingerprint: fingerprint ?? '', verdict: (verdict ?? '') as Verdict };
  });
  if (asked.length) {
    const routed = await triage(findings, app, asked);
    for (const p of routed.problems) console.error(`  ${p}`);
    console.log(`triaged  ${routed.routed} finding(s)`);
    const accepted = await acceptPaths(app, routed.expected);
    if (accepted.runs) console.log(`accepted the new path: ${accepted.runs} run(s) join the history; ${accepted.flows.join(', ')} now expect it\n`);
  }
  const rows = await listFindings(findings, app, { all: flags.has('all'), limit: 50 });
  if (!rows.length) {
    console.log(flags.has('all') ? `no findings for '${app}'` : `no open findings for '${app}' (--all to include triaged ones)`);
    return;
  }
  for (const f of rows) {
    console.log(`  ${f.fingerprint}  ${f.severity.padEnd(6)} ×${String(f.occurrences).padEnd(4)} ${f.kind.padEnd(14)} ${f.statement.slice(0, 110)}${f.evidence?.fromUnprovenFlow ? '  [from an unproven flow — may be the recording]' : ''}`);
  }
}

/** promote <app> <flow> --variant <name> — the branch merged: its copy becomes the main flow. */
async function cmdPromote(positional: string[], flags: Flags) {
  const [app, slug] = positional;
  if (!app || !slug) fail('promote needs an app and a flow', 'understudy promote myapp book-a-visit --variant feature/new-intake');
  const variant = variantFlag(flags) ?? fail('promote needs --variant <name>: the copy to make the main flow');
  const out = await promoteVariant(app, slug, variant).catch((e: Error) => fail(e.message));
  console.log(`promoted ${app}/${slug} @${variant} — it is the main flow now${out.replaced ? ', replacing the old one' : ''}`);
  if (out.staleSegments.length) console.log(`         segments cut from the old flow still hold its old steps: ${out.staleSegments.join(', ')} — distill ${slug} again`);
}

/** drop <app> <flow> --variant <name> — delete a variant's copy of a flow. */
async function cmdDrop(positional: string[], flags: Flags) {
  const [app, slug] = positional;
  if (!app || !slug) fail('drop needs an app and a flow', 'understudy drop myapp book-a-visit --variant feature/new-intake');
  const variant = variantFlag(flags) ?? fail('drop needs --variant <name>: the copy to delete (the main flow is never dropped this way)');
  await dropVariant(app, slug, variant).catch((e: Error) => fail(e.message));
  console.log(`dropped  ${app}/${slug} @${variant} — runs with ${variant} use the main flow again`);
}

/** emit <app> <flow> — print a saved flow as a Playwright or Cypress test. */
async function cmdEmit(positional: string[], flags: Flags) {
  const [app, slug] = positional;
  if (!app || !slug) fail('emit needs an app and a flow', 'understudy emit myapp log-in --framework cypress-js');
  const framework = (str(flags.get('framework')) ?? 'playwright-ts') as Framework;
  if (framework !== 'playwright-ts' && framework !== 'cypress-js') fail('--framework must be playwright-ts or cypress-js');
  const flow = await resolveFlow(app, slug, variantFlag(flags));
  if (!flow) fail(`no flow '${slug}' for app '${app}'`, `understudy flows ${app}`);
  const out = emitFlow(await assemble(flow, variantFlag(flags)), framework, await handlersFor(app));
  const file = str(flags.get('out'));
  if (file) {
    await writeFile(file, out.code);
    console.log(`wrote ${file}`);
  } else console.log(out.code);
  for (const w of out.warnings) console.error(`warning: ${w}`);
  if (out.requiredValues.length) console.error(`reads from the environment: ${out.requiredValues.map(emitEnvName).join(', ')}`);
}

// --- recordings --------------------------------------------------------------

async function cmdRecordings(positional: string[]) {
  const rows = await listRecordings(positional[0]);
  if (!rows.length) console.log('no recordings yet — try `understudy record <app>`');
  for (const r of rows) {
    console.log(`  ${r.hash}  ${r.appSlug.padEnd(14)} ${String(r.events).padStart(3)} events  ${r.source.padEnd(6)}  ${r.createdAt}`);
  }
}

// --- main --------------------------------------------------------------------

async function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  const [command, ...rest] = positional;
  if (flags.has('version') || flags.has('v') || command === 'version') {
    console.log(VERSION);
    return;
  }
  if (!command || flags.has('help') || flags.has('h')) {
    console.log(USAGE);
    return;
  }

  switch (command) {
    case 'doctor': return cmdDoctor();
    case 'flush': return cmdFlush(flags);
    case 'config': return cmdConfig(rest, flags);
    case 'extension': return cmdExtension();
    case 'app': return cmdApp(rest, flags);
    case 'reembed': return cmdReembed();
    case 'calibrate': return cmdCalibrate(rest, flags);
    case 'record': return cmdRecord(rest, flags);
    case 'import': return cmdImport(rest, flags);
    case 'recordings': return cmdRecordings(rest);
    case 'replay': return cmdReplay(rest, flags);
    case 'prove': return cmdProve(rest, flags);
    case 'edit': return cmdEdit(rest, flags);
    case 'save': return cmdSave(rest, flags);
    case 'build': return cmdBuild(rest, flags);
    case 'flows': return cmdFlows(rest);
    case 'graph': return cmdGraph(rest, flags);
    case 'findings': return cmdFindings(rest, flags);
    case 'recall': return cmdRecall(rest, flags);
    case 'run': return cmdRun(rest, flags);
    case 'distill': return cmdDistill(rest, flags);
    case 'remember': return cmdRemember(rest);
    case 'emit': return cmdEmit(rest, flags);
    case 'promote': return cmdPromote(rest, flags);
    case 'drop': return cmdDrop(rest, flags);
    default: fail(`unknown command '${command}'`, 'understudy --help');
  }
}

main()
  .catch((err) => {
    console.error(`\nfailed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  })
  .finally(() => store.close());
