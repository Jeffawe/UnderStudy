#!/usr/bin/env node
/**
 * understudy MCP server — memory and execution for any agent that speaks MCP
 * (any MCP client). The agent is the model: Understudy never
 * calls one. INSTRUCTIONS (below) is the contract for using these tools: every
 * MCP client hands it to the agent, so nothing else needs loading.
 *
 *   understudy_recall          what memory knows about a goal (free, nothing runs)
 *   understudy_run             find the flow for a goal and run it; with runId, answer its question
 *   understudy_distill         a saved flow's numbered steps, to name and split; with distilled, store that
 *   understudy_remember        store facts, lessons, findings, goals reached by other means
 *   understudy_findings        list open findings; triage them
 *   understudy_save            prove a recording by replaying it, then keep it as a flow (or prove a saved one)
 *   understudy_app             an app's settings — e.g. keep email fields as placeholders
 *   understudy_session         explore in a browser Understudy drives, or wait for the user to record; keep what worked
 *
 * Long-lived: reconnect (/mcp) after changing the source.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { recall } from '../memory/recall.js';
import { remember } from '../memory/notes.js';
import { start, runGoal, type RunState } from '../flows/run-goal.js';
import { distillRequest, saveDistilled } from '../flows/distill.js';
import { triage, listFindings, type FindingDraft } from '../flows/findings.js';
import { acceptPaths } from '../flows/runs.js';
import { collections } from '../store/db.js';
import { startExtensionRecorder, extensionDir, type ExtensionRecorder } from '../adapters/recorder/extension.js';
import { saveRecording, loadRecording, recordingPath } from '../core/recording-store.js';
import { checkStep, editFlow, proveAndSave, proveFlow, setWhole, slugify, type SaveOutcome } from '../flows/save.js';
import { alignRecording, buildFromParts } from '../flows/parts.js';
import { partNames } from '../flows/assemble.js';
import type { RawRecording } from '../core/recording.js';
import { dropVariant, promoteVariant } from '../flows/variants.js';
import { startSession, step as sessionStep, look as sessionLook, saveSession, closeSession, closeAllSessions } from '../flows/session.js';
import type { Flow } from '../store/types.js';
import type { EndCheck, ReplayResult } from '../core/replay.js';
import { MissingValuesError } from '../flows/execute.js';
import { parseScript, parseScriptSource } from '../adapters/recorder/script.js';
import { join } from 'node:path';
import { setPlaceholders, appPlaceholders } from '../memory/placeholders.js';
import { setAppTimeout, timeoutFor } from '../store/app-settings.js';
import { VERSION } from './version.js';
import { defined } from '../core/defined.js';

/**
 * Sent to the agent when it connects. EVERY session pays for this, used or not,
 * so it says only what Understudy is and where to start. Everything else lives
 * on the tool it is about: a client that loads tools on demand pays for those
 * words only when the tool is used.
 */
const INSTRUCTIONS = [
  'Understudy runs end-to-end tests of the user\'s web apps from flows it remembers. It calls no model: you judge.',
  '- Start with understudy_recall (free, runs nothing). A stale flow: check the failing step before trusting it. gaps: ask the user whether a state holds, or record the flow that makes it true.',
  '- Reach the goal with understudy_run or your own browser, and say which. Never imply Understudy ran what you drove.',
  '- A goal no flow does: build it from the flows memory has (understudy_save from), or drive it and save the code.',
  '- Never ask for a password in chat: steps use SECRET.password, from the user\'s env (UNDERSTUDY_SECRET_PASSWORD).',
  '- Purchases, bookings, deletions: start with dryRun; they need allowPurchases, or stopBeforeCommit.',
  '- Testing a branch: pass variant (the branch name) on every call, and baseUrl for its preview deploy.',
  '- Ask the user before distilling, promoting a variant, triaging findings or remembering. Saving a flow needs none.',
].join('\n');

const server = new McpServer({ name: 'understudy', version: VERSION }, { instructions: INSTRUCTIONS });

/** Credentials passed to `run`, kept in memory (never stored) until the run executes. */
const valuesByRun = new Map<string, Record<string, string>>();

const ok = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 1) }] });
const err = (e: unknown) => ({ isError: true, content: [{ type: 'text' as const, text: e instanceof Error ? e.message : String(e) }] });
/** Run a handler, returning its result as JSON or its error as a readable message. */
const wrap = async (fn: () => Promise<unknown>) => {
  try { return ok(await fn()); } catch (e) {
    return e instanceof MissingValuesError ? ok(missingValues(e)) : err(e);
  }
};

/**
 * Login values are missing, and nothing ran. Never ask for the value in chat:
 * say which line goes in which file, and that a retry re-reads the file.
 */
const missingValues = (e: MissingValuesError, retry?: Record<string, unknown>) => ({
  ran: false,
  missingLoginValues: e.missing,
  envFile: e.envFile,
  next:
    `Ask the user to add ${e.missing.map((m) => `${m.setOneOf[0]}=<value>`).join(', ')} to ${e.envFile} ` +
    '(or run `understudy config set …`) — never to paste it into chat — then call this again; the file is re-read. ' +
    'Or pass a value you fetched yourself in values.',
  ...(retry ? { retry } : {}),
});

/**
 * A run that may stop mid-way to ask a person something, browser left open.
 * The browser is the state, so the run keeps going in this (long-lived)
 * process, and `understudy_run` with its runId reaches it here. If the server restarts,
 * the run is lost — the agent starts it again.
 */
type LiveEvent =
  | { kind: 'question'; seq: number; question: Record<string, unknown> }
  | { kind: 'done'; result: unknown }
  | { kind: 'error'; error: unknown };

class LiveRun {
  private queue: LiveEvent[] = [];
  private waiter: ((e: LiveEvent) => void) | undefined;
  /** The question waiting for an answer, if any. */
  pending: { seq: number; resolve: (a: PersonSaid) => void } | undefined;
  push(e: LiveEvent) {
    const w = this.waiter;
    if (w) { this.waiter = undefined; w(e); } else this.queue.push(e);
  }
  /** The page showed the step done: nobody needs to answer that question now. */
  withdraw(seq: number) {
    this.queue = this.queue.filter((e) => !(e.kind === 'question' && e.seq === seq));
    if (this.pending?.seq === seq) this.pending = undefined;
  }
  next(): Promise<LiveEvent> {
    const e = this.queue.shift();
    return e ? Promise.resolve(e) : new Promise((r) => { this.waiter = r; });
  }
}
type PersonSaid = { done: true } | { abort: string };
const liveRuns = new Map<string, LiveRun>();

const HUMAN_HOW = 'A step only a person can do. Tell the user exactly what to do, then call understudy_run with this runId and answer {"done": true} when they say it is done, or {"abort": "why"}.';
const STUCK_HOW = 'This step failed, and the run\'s browser is open on screen. Ask the user to do just this step by hand in that window, then call understudy_run with this runId and answer {"done": true} — or {"abort": "why"}. Then suggest re-recording, so it works next time.';

function personSaid(reply: unknown): PersonSaid {
  const r = reply as { done?: unknown; abort?: unknown };
  if (r?.done === true) return { done: true };
  if (typeof r?.abort === 'string' && r.abort.trim()) return { abort: r.abort.trim() };
  throw new Error('answer {"done": true} once they have done it, or {"abort": "why"}');
}

/** Wait for the live run's next question, or its result. */
async function nextFrom(runId: string) {
  const run = liveRuns.get(runId)!;
  const e = await run.next();
  if (e.kind === 'question') return { status: 'waiting', runId, question: e.question };
  liveRuns.delete(runId);
  valuesByRun.delete(runId);
  if (e.kind === 'error') throw e.error;
  return e.result;
}

/** The flow is chosen: run it now, unless it was a dry run or is blocked. */
async function continueRun(state: RunState, opts: { headed?: boolean }) {
  if (state.status !== 'planned' || state.dryRun) return state;
  const runId = state.runId;
  const live = new LiveRun();
  liveRuns.set(runId, live);
  const ask = (seq: number, question: Record<string, unknown>) =>
    new Promise<PersonSaid>((resolve) => {
      live.pending = { seq, resolve };
      live.push({ kind: 'question', seq, question });
    });

  runGoal(runId, {
    values: valuesByRun.get(runId) ?? {}, ...opts,
    onHuman: async (req, signal) => {
      signal.addEventListener('abort', () => live.withdraw(req.seq));
      const said = await ask(req.seq, {
        kind: 'human', step: req.seq, ask: req.instruction, page: req.url,
        ...(req.until ? { doneWhen: req.until, carriesOnWhen: 'the page shows doneWhen — it checks that after your answer too' } : {}),
        how: HUMAN_HOW,
      });
      return 'done' in said ? { action: 'done' } : { action: 'abort', reason: said.abort };
    },
    onStuck: async (stuck) => {
      const said = await ask(stuck.seq, { kind: 'handoff', step: stuck.seq, failed: { action: stuck.action, target: stuck.target, error: stuck.error }, page: stuck.url, how: STUCK_HOW });
      return 'done' in said ? 'done' : 'abort';
    },
  }).then(
    (out) => live.push({ kind: 'done', result: report(state, out) }),
    (error) => live.push({ kind: 'error', error }),
  );
  return nextFrom(runId);
}

/** The steps that failed, with what each saw. */
const failedSteps = (r: Pick<ReplayResult, 'steps'>) =>
  r.steps.filter((s) => !s.ok).map((s) => ({ seq: s.seq, action: s.action, error: s.error, ...(s.saw ? { saw: s.saw } : {}) }));

/**
 * What a run found, at a glance: a summary line, then in full only the new
 * findings and any high one. Seen before (by fingerprint) or triaged: only
 * counted. Without this some twenty findings, mostly the same, came back on
 * every run; understudy_findings has the full list.
 */
function foundBy<T>(run: { findings: FindingDraft[]; triaged: string[]; seenBefore: string[] }, show: (f: FindingDraft) => T) {
  if (!run.findings.length) return { findings: [] };
  const open = run.findings.filter((f) => !run.triaged.includes(f.fingerprint));
  const isNew = (f: FindingDraft) => !run.seenBefore.includes(f.fingerprint);
  const listed = open.filter((f) => isNew(f) || f.severity === 'high');
  const counted = open.filter((f) => !listed.includes(f));
  const byKind = new Map<string, number>();
  for (const f of counted) byKind.set(f.kind, (byKind.get(f.kind) ?? 0) + 1);
  const triaged = run.findings.length - open.length;
  const high = open.filter((f) => f.severity === 'high').length;
  const summary = [
    `${open.filter(isNew).length} new`,
    `${high} high`,
    ...(counted.length ? [`${counted.length} seen before and still open (${[...byKind].map(([k, n]) => `${k} ${n}`).join(', ')})`] : []),
    ...(triaged ? [`${triaged} triaged`] : []),
  ].join(', ');
  const leftOut = counted.length || triaged ? '. Listed: the new and high ones; understudy_findings has the rest' : '';
  return { findingsSummary: summary + leftOut, findings: listed.map(show) };
}

/** What a finished run tells the agent. */
function report(state: Extract<RunState, { status: 'planned' }>, out: Awaited<ReturnType<typeof runGoal>>) {
  const { executed, recorded, flow, nowProven, commit } = out;
  const r = executed.result;
  const byPerson = r.steps.filter((s) => s.viaHuman || s.viaHandoff);
  return {
    status: r.ok ? 'passed' : 'failed',
    runId: state.runId,
    flow,
    ...(commit && r.stoppedBefore !== undefined ? { stoppedBefore: `step ${commit.index}, ${commit.reason}: its control was there and ready, and was not pressed — nothing after it ran` } : {}),
    failedSteps: failedSteps(r),
    ...(byPerson.length ? { doneByAPerson: byPerson.map((s) => ({ seq: s.seq, how: s.viaHuman ? `human step, ${s.viaHuman === 'page' ? 'the page showed it done' : 'they said it was done'}` : 'a failed step they did by hand' })) } : {}),
    unexpectedPages: r.steps.filter((s) => s.unexpectedPage).map((s) => ({ seq: s.seq, ...s.unexpectedPage })),
    path: r.sigSequence,
    drift: recorded.drift.notCompared ? `not compared: ${recorded.drift.notCompared}`
      : recorded.drift.firstRun ? 'first passed run of this plan — now the baseline' : recorded.drift.changed
      ? { added: recorded.drift.added, removed: recorded.drift.removed, stateChanged: recorded.drift.stateChanged }
      : 'same path',
    ...foundBy(recorded, (f) => ({ kind: f.kind, severity: f.severity, statement: f.statement, fingerprint: f.fingerprint })),
    ...(recorded.pending ? { pathNotAccepted: 'it passed on a changed path, so it isn\'t history yet: ask the user if the change is right, then understudy_findings triage its flow_drift finding as expected (or issue)' } : {}),
    ...(executed.lessons?.fired ? { lessons: executed.lessons } : {}),
    ...(nowProven.length ? { nowProven } : {}),
    ...(executed.vars ? { usedValues: executed.vars } : {}),
    ...(executed.unusedValues ? { ignoredValues: `no step uses ${executed.unusedValues.join(', ')} — misspelt? Recall lists the flow's vars` } : {}),
    ...(executed.staleSession ? { staleSession: executed.staleSession } : {}),
  };
}

/** Described once, on recall; INSTRUCTIONS says the rest. */
const variant = z.string().optional();
const baseUrl = z.string().optional();

const values = z.record(z.string(), z.string()).optional()
  .describe('{{var}} values, and login values you fetched ({"SECRET.password":"…"}; else from the user\'s settings). Never stored; never ask for one in chat.');

server.registerTool('understudy_recall', {
  description: 'Call first: what memory knows about a goal — closest flows, notes, a verdict. Free; nothing runs. Known: its steps and login values; run it (understudy_run) or drive it yourself, and say which. Unknown: build it from flows (understudy_save from), or drive it and save the code.',
  inputSchema: { app: z.string(), goal: z.string(), limit: z.number().int().positive().optional(),
    variant: variant.describe('A branch: its copies of flows.') },
}, ({ app, goal, limit, variant: v }) => wrap(() => recall(app, goal, { withSteps: true, ...(limit ? { limit } : {}), ...(v ? { variant: v } : {}) })));

server.registerTool('understudy_run', {
  description: 'Run the flow for a goal, headless (visible when a person must do a step). Start with dryRun. Returns "blocked" with the closest flows, a question (reply with runId and answer), or the result.',
  inputSchema: {
    app: z.string().optional(), goal: z.string().optional(),
    runId: z.string().optional().describe('With answer: reply to the run\'s question.'),
    answer: z.record(z.string(), z.unknown()).optional(),
    flow: z.string().optional().describe('Run this flow; skip matching the goal.'),
    dryRun: z.boolean().optional().describe('Say which flow; open no browser.'),
    allowPurchases: z.boolean().optional(),
    stopBeforeCommit: z.boolean().optional(),
    variant, baseUrl, values, headed: z.boolean().optional(),
  },
}, (a) => wrap(async () => {
  if (a.runId) return answerRun(a.runId, a.answer);
  if (!a.app || !a.goal) throw new Error('run needs app and goal (or runId and answer, to reply to a run\'s question)');
  const state = await start(defined({
    app: a.app, goal: a.goal, flow: a.flow, dryRun: a.dryRun, allowPurchases: a.allowPurchases,
    stopBeforeCommit: a.stopBeforeCommit, variant: a.variant, baseUrl: a.baseUrl,
  }));
  if (a.values) valuesByRun.set(state.runId, a.values);
  return continueRun(state, a.headed ? { headed: true } : {});
}));

/** A reply to a live run's question: carry on where it waits. */
async function answerRun(runId: string, answer: unknown) {
  const live = liveRuns.get(runId);
  if (!live) throw new Error(`run ${runId} isn't waiting on a person (it finished, or the server restarted since — run it again)`);
  const said = personSaid(answer);
  const waiting = live.pending;
  live.pending = undefined;
  waiting?.resolve(said); // none: the page showed it done, and it carried on
  return nextFrom(runId);
}

server.registerTool('understudy_distill', {
  description: 'A saved flow\'s numbered steps and the app\'s vocabulary, to name it and split it into segments. Ask the user first. A flow saved whole is refused. With distilled: store your answer (validated, every problem at once; nothing written unless all is valid).',
  inputSchema: { app: z.string(), flow: z.string(), distilled: z.record(z.string(), z.unknown()).optional() },
}, ({ app, flow, distilled }) => wrap(() => (distilled ? saveDistilled(app, flow, distilled) : distillRequest(app, flow))));

server.registerTool('understudy_remember', {
  description: 'Store what you learned, as one batch the user has approved: facts (change plans), lessons (change one step; trigger never empty), findings (the app is broken), and goals you reached without understudy_run.',
  inputSchema: {
    app: z.string(),
    facts: z.array(z.object({ text: z.string(), marksDestructive: z.string().optional() })).optional(),
    lessons: z.array(z.object({ title: z.string(), text: z.string(), kind: z.string(), trigger: z.record(z.string(), z.string()) })).optional(),
    findings: z.array(z.object({ kind: z.string(), severity: z.enum(['low', 'medium', 'high']), statement: z.string(), fingerprint: z.string(), evidence: z.record(z.string(), z.unknown()).optional() })).optional(),
    reached: z.array(z.object({ goal: z.string(), passed: z.boolean(), drivenBy: z.string().optional(), note: z.string().optional(), sigSequence: z.array(z.string()).optional() })).optional(),
  },
}, ({ app, facts, lessons, findings, reached }) => wrap(() => remember(app, defined({
  facts: facts?.map((f) => defined(f)),
  lessons,
  findings: findings?.map((f) => defined(f)),
  reached: reached?.map((r) => defined(r)),
}))));

server.registerTool('understudy_findings', {
  description: 'Open findings, most severe first. triage routes them: issue, lesson, noise, or for a changed path (flow_drift) expected: the app changed on purpose, the new path is normal. Ask the user before expected.',
  inputSchema: {
    app: z.string(),
    triage: z.array(z.object({ fingerprint: z.string(), verdict: z.enum(['issue', 'lesson', 'noise', 'expected']) })).optional(),
    all: z.boolean().optional().describe('Include already-triaged findings.'),
    severity: z.array(z.enum(['high', 'medium', 'low'])).optional().describe('Only these severities, e.g. ["high"].'),
  },
}, ({ app, triage: items, all, severity }) => wrap(async () => {
  const { findings } = await collections();
  const routed = items?.length ? await triage(findings, app, items) : undefined;
  const accepted = routed?.expected.length ? await acceptPaths(app, routed.expected) : undefined;
  const rows = await listFindings(findings, app, defined({ all, severity: severity?.length ? severity : undefined, limit: 40 }));
  return {
    ...(routed ? { triaged: { routed: routed.routed, problems: routed.problems } } : {}),
    ...(accepted ? { acceptedPath: accepted } : {}),
    findings: rows.map((f) => ({ fingerprint: f.fingerprint, kind: f.kind, severity: f.severity, occurrences: f.occurrences, status: f.status, statement: f.statement })),
  };
}));

/** The recording in progress (one at a time), and the last finished one per app. */
let recording: { app: string; rec: ExtensionRecorder } | null = null;
const finished = new Map<string, { hash: string; steps: number; droppedUploads: number; at: Date }>();

/** Wait for the user to record a flow in their Chrome; understudy_save picks it up. */
async function startRecording(app: string, port?: number) {
  if (recording) throw new Error(`already waiting for a recording of "${recording.app}" — the user needs to stop it first`);
  const rec = await startExtensionRecorder({ appSlug: app, savedBy: 'agent', ...(port ? { port } : {}) });
  recording = { app, rec };
  rec.done.then(async (out) => {
    recording = null;
    if (!out.started || !out.recording.events.some((e) => e.action !== 'goto')) return;
    await saveRecording(out.recording);
    finished.set(app, { hash: out.recording.hash, steps: out.recording.events.length, droppedUploads: out.droppedUploads, at: new Date() });
  }).catch(() => { recording = null; });
  return {
    status: 'waiting for the user',
    listening: rec.url,
    tellTheUser: [
      'In Chrome, go to the page where the flow starts.',
      'Click the Understudy icon → "Record from this page" (tick "I\'m signed in here" if the flow starts signed in).',
      'Do the flow as normal, then click the icon → "Stop".',
      `Extension not loaded yet? chrome://extensions → Developer mode → Load unpacked → ${extensionDir()}`,
    ],
    then: 'When they say they\'ve stopped, call understudy_save with a name for the flow.',
  };
}

server.registerTool('understudy_save', {
  description: [
    'Keep a flow, proven by replaying it in a fresh browser: the user\'s latest recording, a hash, a Playwright script or code you drove, or the flows it is built on (from).',
    'With flow: prove it as it stands, or change it (add, edit, vars, promote, drop); it replays at once.',
    'In a script, loops, mocks and server calls run as code; a person\'s step is human(\'what they do\', { untilText | untilUrl | untilResponse }). Uploads can\'t be recorded: script them.',
  ].join(' '),
  inputSchema: {
    app: z.string(), name: z.string().optional().describe('What it does, as someone would ask for it.'),
    flow: z.string().optional().describe('A saved flow, to prove or change.'),
    add: z.array(z.object({ before: z.number().int(), step: z.record(z.string(), z.unknown()) })).optional()
      .describe('Steps to add before step n: click/assert {role,name}; goto/wait_url/wait_text/human/code {value}; wait_response {value, hints}. Code for the exported test only (narration, a helper): hints {emitOnly:true}, a run skips it.'),
    edit: z.array(z.object({ at: z.union([z.number().int(), z.string()]), set: z.record(z.string(), z.unknown()).optional(), remove: z.boolean().optional() })).optional()
      .describe('at (index or id): set fields (null clears; may hold {{var}}), or remove.'),
    vars: z.record(z.string(), z.string().nullable()).optional().describe('{{var}} defaults: a new flow\'s too (null clears one on a saved flow).'),
    from: z.array(z.union([z.string(), z.record(z.string(), z.unknown())])).optional()
      .describe('Flows it is built on, in order; steps of its own between. With script, code or hash: the ones it contains.'),
    hash: z.string().optional(),
    script: z.string().optional().describe('Path to a Playwright script; passwords from process.env.'),
    code: z.string().optional().describe('Or the code itself, e.g. what Playwright MCP printed.'),
    intent: z.string().optional(), slug: z.string().optional(), values,
    variant: variant.describe('Save as this branch\'s copy.'),
    promote: z.boolean().optional().describe('With variant: the copy becomes the main flow.'),
    drop: z.boolean().optional().describe('With variant: delete the copy.'),
    verify: z.boolean().optional().describe('false: keep it unreplayed, unproven until a run passes (an irreversible flow).'),
    note: z.string().optional().describe('With verify false: why.'),
    whole: z.boolean().optional().describe('true: keep the flow whole, never distilled (a one-off); false: allow it again. With flow and nothing else, only sets this.'),
  },
}, (a) => wrap(async () => {
  if (a.flow) {
    if (a.drop && a.promote) throw new Error('drop or promote, not both');
    // A copy's own name (`check-out@pr-7`) says its variant.
    const copyOf = a.variant ?? (a.flow.includes('@') ? a.flow.slice(a.flow.indexOf('@') + 1) : undefined);
    if (a.drop) {
      if (!copyOf) throw new Error('drop needs the variant whose copy to delete');
      return dropVariant(a.app, a.flow, copyOf);
    }
    if (a.promote) {
      if (!copyOf) throw new Error('promote needs the variant to make the main flow');
      const p = await promoteVariant(a.app, a.flow, copyOf);
      return {
        ...p,
        ...(p.staleSegments.length ? { note: `segments cut from the old main flow still hold its old steps: ${p.staleSegments.join(', ')} — distill '${p.flow}' again (ask the user first)` } : {}),
      };
    }
    const changes = a.add?.length || a.edit?.length || a.vars;
    // Kept whole is a mark on the flow, not a change to its steps: it stays proven, and nothing replays.
    if (a.whole !== undefined && !changes) {
      const f = await setWhole(a.app, a.flow, a.whole, a.variant);
      return { flow: f.slug, whole: Boolean(f.whole), note: f.whole ? 'never distilled' : 'can be distilled again' };
    }
    const edited = changes ? await editFlow(a.app, a.flow, defined({ add: a.add, edit: a.edit?.map((e) => defined(e)), vars: a.vars }), a.variant) : undefined;
    if (a.whole !== undefined) await setWhole(a.app, a.flow, a.whole, a.variant);
    if (edited && a.verify === false) return { flow: edited.slug, steps: edited.steps.length, unproven: edited.unprovenBecause };
    return { ...(edited ? { edited: edited.unprovenBecause?.replace(/^edited: | — .*$/g, '') } : {}), ...(await proveSaved(a.app, a.flow, a)) };
  }
  if (!a.name) throw new Error('name is required — what the flow does, as someone would ask for it (or pass flow to prove a saved one)');
  const name = a.name;
  // A new flow's {{variable}} defaults are the values it is proven with: vars says them as defaults, values as values.
  if (a.vars) {
    const nulls = Object.entries(a.vars).filter(([, v]) => v === null).map(([k]) => k);
    if (nulls.length) throw new Error(`vars.${nulls.join(', vars.')}: null clears a saved flow's default; a new flow has none to clear`);
    a = { ...a, values: { ...(a.vars as Record<string, string>), ...a.values } };
  }
  const slug = a.slug ?? slugify(name);
  // Built from saved parts, with no recording: put together, then proven like any save.
  if (a.from && !a.script && !a.code && !a.hash) {
    const built = await buildFromParts(a.app, a.from, defined({ slug, variant: a.variant, ownStep: checkStep }));
    await saveRecording(built.recording);
    return saveProven(built.recording, name, 'agent', a, built.parts, built.bridges);
  }
  let rec;
  let madeBy: 'user' | 'agent' = 'user';
  let dropped: string[] = [];
  if (a.script && a.code) throw new Error('pass script (a path) or code (the code itself), not both');
  if (a.script || a.code) {
    // A flow the agent drove: read its code into steps, exactly like `understudy import`.
    const { apps } = await collections();
    const base = (await apps.findOne({ slug: a.app }))?.urls.default;
    // Inline code has no file: uploads are looked up from where the server runs.
    const parsed = a.script
      ? await parseScript(a.script, a.app, base)
      : await parseScriptSource(a.code!, join(process.cwd(), 'inline-code.ts'), a.app, base);
    if (!parsed.recording.events.length) throw new Error(`no Playwright actions found in ${a.script ?? 'the code'} — expected calls like page.getByRole(...).click()`);
    if (parsed.warnings.length) throw new Error(`these calls in the script can't be replayed, so it wasn't kept — rewrite them as plain Playwright actions:\n- ${parsed.warnings.slice(0, 10).join('\n- ')}`);
    rec = parsed.recording;
    dropped = parsed.dropped;
    await saveRecording(rec);
    madeBy = 'agent';
  } else {
    if (!a.hash && recording?.app === a.app) throw new Error('the user is still recording — ask them to click "Stop" in the extension first');
    const hash = a.hash ?? finished.get(a.app)?.hash;
    if (!hash) throw new Error(`no finished recording for "${a.app}" — start one with understudy_session do:record, pass a hash, or pass script or code`);
    rec = await loadRecording(hash);
  }
  // The whole path, recorded: its parts' steps are found in it first.
  const strings = (a.from ?? []).filter((p): p is string => typeof p === 'string');
  if (a.from && strings.length !== a.from.length) throw new Error('with a script, code or hash, from names only the flows it is built on — the steps of its own are already in it');
  const aligned = a.from ? await alignRecording(rec, strings, defined({ slug, variant: a.variant })) : undefined;
  if (aligned) rec = aligned.recording;
  return saveProven(rec, name, madeBy, a, aligned?.parts, [], { dropped, ...(a.script || a.code ? {} : { droppedUploads: finished.get(a.app)?.droppedUploads ?? 0 }) });
}));

/** Prove a recording by replaying it and keep it as a flow; what the save tells the agent. */
async function saveProven(
  rec: RawRecording, name: string, madeBy: 'user' | 'agent',
  a: { values?: Record<string, string> | undefined; intent?: string | undefined; slug?: string | undefined; variant?: string | undefined; verify?: boolean | undefined; note?: string | undefined; from?: unknown[] | undefined; whole?: boolean | undefined },
  parts: string[] | undefined, bridges: string[], extra: { dropped?: string[]; droppedUploads?: number } = {},
) {
  let out;
  try {
    out = await proveAndSave(rec, defined({
      title: name, madeBy, parts, values: a.values, intent: a.intent, slug: a.slug, variant: a.variant, ...(a.whole ? { whole: true } : {}),
      ...(a.verify === false ? { verify: false, unproven: a.note ? `saved by an agent without a replay: ${a.note}` : 'saved by an agent without a replay' } : {}),
    }));
  } catch (e) {
    // The recording is kept; saving it again by hash needs nothing re-recorded.
    if (e instanceof MissingValuesError) return { saved: false, ...missingValues(e, { tool: 'understudy_save', hash: rec.hash, name, ...(a.from ? { from: a.from } : {}) }) };
    throw e;
  }
  return { ...savedReport(rec, out, { madeBy, ...extra }), ...(bridges.length ? { bridges } : {}) };
}

/** What a save tells the agent — for `understudy_save` and a session's save alike. */
function savedReport(rec: RawRecording, out: SaveOutcome, extra: { madeBy: 'user' | 'agent'; dropped?: string[]; droppedUploads?: number }) {
  const { madeBy, dropped = [] } = extra;
  const hash = rec.hash;
  const r = out.proven?.result;
  const base = {
    recording: hash,
    // Where the steps it read are, so a failure can be checked against them.
    recordingFile: recordingPath(hash),
    ...(dropped.length ? { droppedAssertions: dropped, droppedWhy: 'these checks in the script were not kept, so the flow checks less than the script did' } : {}),
    ...(r ? {
      passed: r.ok,
      failedSteps: failedSteps(r),
      signIn: out.proven!.signIn,
    } : { replayed: false }),
    ...(extra.droppedUploads ? { droppedUploads: extra.droppedUploads } : {}),
  };
  if (!out.saved) return { saved: false, ...base, why: 'it did not replay cleanly, so it was not kept. Send it again with verify: false to keep it unproven, then fix the step with { flow, edit } (replays at once) — no need to resend the whole flow each time.' };
  return {
    saved: true, flow: out.flow.slug, steps: out.flow.steps.length, madeBy, ...base,
    ...(out.flow.parts ? { builtOn: partNames(out.flow.parts) } : {}), ...(out.flow.vars ? { vars: out.flow.vars } : {}),
    ...(out.flow.proven === false ? {
      unproven: out.flow.unprovenBecause,
      proveIt: `when it should pass: understudy_run with flow "${out.flow.slug}" — a passing run proves it`,
    } : {}),
    ...(out.flow.destructive ? { destructive: out.flow.destructiveBecause } : {}),
    ...provenUpTo(out.flow),
    ...endChecks(out.flow, r?.endChecks),
    ...(out.run ? foundBy(out.run, (f) => f.statement) : {}),
    ...(out.placeholders.converted.length ? { placeholders: out.placeholders.converted } : {}),
  };
}

/** understudy_save with `flow`: prove a saved flow — up to its commit, if it has one. Records the run. */
async function proveSaved(app: string, slug: string, a: { values?: Record<string, string> | undefined; variant?: string | undefined }) {
  const out = await proveFlow(app, slug, defined({ values: a.values, variant: a.variant }));
  const r = out.result;
  return {
    flow: out.flow.slug, passed: r.ok, newlyProven: out.newlyProven,
    proven: out.flow.proven !== false,
    ...(out.flow.proven === false ? { unproven: out.flow.unprovenBecause } : {}),
    ...provenUpTo(out.flow),
    ...(out.commit && !r.ok ? { wouldStopBefore: `step ${out.commit.index}: ${out.commit.reason}` } : {}),
    failedSteps: failedSteps(r),
    ...foundBy(out.run, (f) => f.statement),
  };
}

/**
 * How the flow ended, offered as checks to add — never added unasked. A
 * person's own recording is the best word on how it should end; an agent's
 * may have taken a path the user wouldn't, so the user says either way.
 */
function endChecks(flow: Flow, checks: EndCheck[] | undefined) {
  if (!checks?.length) return {};
  return {
    endChecks: {
      suggest: checks.map((step) => ({ before: flow.steps.length, step })),
      how: (flow.madeBy === 'agent'
        ? 'You drove this, so ask the user how it should end: '
        : 'From the user\'s own recording — ask them: ')
        + 'which of these say it ended right? Add those with understudy_save { flow, add }. Without them the flow only checks that each step could be done.',
    },
  };
}

/** What "proven up to its commit" means, for a flow that is. */
function provenUpTo(flow: Flow) {
  if (flow.provenUpTo === undefined) return {};
  const s = flow.steps[flow.provenUpTo];
  return {
    provenUpTo: flow.provenUpTo,
    stoppedBefore: `step ${flow.provenUpTo}${s?.name ? ` ("${s.name}")` : ''}, its commit: the control was there and ready, and was not pressed — nothing after it has run`,
  };
}

server.registerTool('understudy_session', {
  description: [
    'Explore an app in a browser Understudy drives, and keep what worked as a flow; or wait for the user to record one in their Chrome.',
    'do: record {app} (returns what to tell them; when they stop, understudy_save), start {app, url} or {app, flow, upTo} (runs a saved flow first; to repair one, it stops where it fails), step {step}, look {within?}, save {name, keep?}, close.',
    'A step is as in recall; a password is valueRef "SECRET.password".',
    'step returns what changed; look, the page\'s controls. save proves the kept steps in a fresh browser, up to a commit; running a commit needs allowPurchases.',
  ].join(' '),
  inputSchema: {
    do: z.enum(['record', 'start', 'step', 'look', 'save', 'close']),
    port: z.number().int().min(0).max(65535).optional().describe('record: default 7397.'),
    session: z.string().optional(), app: z.string().optional(),
    url: z.string().optional(), flow: z.string().optional(),
    upTo: z.number().int().min(0).optional(),
    headed: z.boolean().optional(), allowPurchases: z.boolean().optional(), variant, baseUrl: z.string().optional(),
    values: z.record(z.string(), z.string()).optional().describe('Login values, as for run.'),
    step: z.record(z.string(), z.unknown()).optional(),
    within: z.string().optional(), name: z.string().optional(),
    keep: z.array(z.number().int().min(0)).optional().describe('Session step numbers, in order. Default: every step that worked.'),
    intent: z.string().optional(), slug: z.string().optional(),
  },
}, (a) => wrap(async () => {
  const need = <T>(v: T | undefined, what: string): T => {
    if (v === undefined) throw new Error(`${a.do} needs ${what}`);
    return v;
  };
  switch (a.do) {
    case 'record': return startRecording(need(a.app, 'app'), a.port);
    case 'start':
      return startSession(defined({
        app: need(a.app, 'app'), url: a.url, flow: a.flow, upTo: a.upTo, headed: a.headed, values: a.values, allowPurchases: a.allowPurchases,
        variant: a.variant, baseUrl: a.baseUrl,
      }));
    case 'step': return sessionStep(need(a.session, 'session'), need(a.step, 'step'));
    case 'look': return sessionLook(need(a.session, 'session'), a.within);
    case 'save': {
      const { recording: rec, out, suggestions } = await saveSession(need(a.session, 'session'), defined({ name: need(a.name, 'name'), keep: a.keep, intent: a.intent, slug: a.slug, variant: a.variant }));
      return { ...savedReport(rec, out, { madeBy: 'agent' }), ...(suggestions ? { suggestions } : {}) };
    }
    case 'close': return closeSession(need(a.session, 'session'));
  }
}));

server.registerTool('understudy_app', {
  description: 'An app\'s settings. placeholders ["email"] keeps email addresses out of memory: they become placeholders, and the values move to the user\'s env file.',
  inputSchema: {
    app: z.string(),
    placeholders: z.array(z.enum(['email'])).optional().describe('[] turns it off for new flows.'),
    timeoutMs: z.number().int().nullable().optional(),
  },
}, ({ app, placeholders, timeoutMs }) => wrap(async () => {
  const set = timeoutMs !== undefined ? await setAppTimeout(app, timeoutMs) : undefined;
  if (placeholders) return { ...(await setPlaceholders(app, placeholders)), ...(set ? { timeoutMs: set.timeoutMs ?? 'default' } : {}) };
  return { app, placeholders: await appPlaceholders(app), timeoutMs: (await timeoutFor(app)) ?? 'default (10000)' };
}));

// Each open session is a browser: close them when the client goes.
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void closeAllSessions().finally(() => process.exit(0)); });
process.stdin.once('end', () => { void closeAllSessions(); });

await server.connect(new StdioServerTransport());
