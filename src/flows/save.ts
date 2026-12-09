/**
 * Saving a recording as a flow — turning a capture into memory.
 *
 * The recording must have replayed cleanly first (the caller proves it), so
 * what's stored is a flow that is known to work, not a story about one. Each
 * step keeps the page it landed on during that proof as its `expectedSig`,
 * which is how a later replay notices it ended up somewhere unexpected.
 *
 * Saving the same name again replaces the flow — re-record, re-save, done.
 */

import { checkVariant, flowKey, resolveFlow } from './variants.js';
import { rebase, type RawRecording } from '../core/recording.js';
import { compileCode, type ReplayResult } from '../core/replay.js';
import type { Flow, Step } from '../store/types.js';
import { collections, ensureSchema } from '../store/db.js';
import { embed, embedderConfig } from '../store/embed.js';
import { commitSteps, flowDestructiveReason, type CommitStep } from './destructive.js';
import { execute, prove, type Executed, type ExecuteOptions, type Proven } from './execute.js';
import { destructiveControls } from '../memory/notes.js';
import { forgetSession } from '../core/auth-cache.js';
import { recordRun, type RecordedRun } from './runs.js';
import { applyPlaceholders, type Applied } from '../memory/placeholders.js';
import { sameSteps, stepKey, withIds } from '../core/step-ids.js';
import { varsOf, VAR_NAME, withDefaults } from '../core/vars.js';
import { applyEdits, nthProblem, type StepEdit } from './steps.js';
import { TIMEOUT_LIMITS } from '../store/app-settings.js';
import { defined } from '../core/defined.js';
import type { ObjectId } from 'bson';
import { copyProblems, markUsersUnproven, ownVars, recipeFrom } from './parts.js';
import { assemble, partNames } from './assemble.js';

/** "Log in as a member!" → "log-in-as-a-member" */
export function slugify(title: string): string {
  return title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}

/**
 * The page a step really ran on, when the replay saw it and the step's own
 * `url` is only a guess. A script is read without running it, so each of its
 * steps carries the address of the last `goto` before it — "Pay Now" stamped
 * with the page three clicks earlier. That address feeds the step's
 * fingerprint, the payment-site check and seam suggestions, so the first replay
 * that sees the truth replaces it. Recorded steps already have the truth.
 */
function observedUrl(step: Pick<Step, 'action' | 'resolution'>, at: string | undefined): string | undefined {
  return at && step.resolution === 'script-literal' && step.action !== 'goto' ? at : undefined;
}

/** A recording's events, as the steps of a flow. Drops recorder bookkeeping and empty fields. */
export function stepsFrom(recording: RawRecording, result?: ReplayResult): Step[] {
  const observed = new Map(result?.steps.map((s) => [s.seq, s]));
  return recording.events.map((e) => {
    const { seq, ts, ...rest } = e;
    const step = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as Step;
    const outcome = observed.get(seq);
    if (outcome?.sig) step.expectedSig = outcome.sig;
    const url = observedUrl(step, outcome?.at);
    if (url) step.url = url;
    return step;
  });
}

/** The index of the step a stopped replay stopped before, if it stopped. */
const stoppedAt = (recording: RawRecording, result: ReplayResult) =>
  result.stoppedBefore === undefined ? undefined : recording.events.findIndex((e) => e.seq === result.stoppedBefore);

/** How a flow that starts signed in is entered: from its saved session. */
export const entryOf = (flow: Pick<Flow, 'requiresSession' | 'startState' | 'session'>): RawRecording['entry'] | undefined =>
  flow.requiresSession
    ? { requiresSession: true, ...(flow.startState ? { startState: flow.startState } : {}), ...(flow.session ? { session: flow.session } : {}) }
    : undefined;

/** Throws unless `baseUrl` (when given) is an http(s) address. */
export function checkBaseUrl(baseUrl: string | undefined): void {
  if (baseUrl !== undefined && !/^https?:\/\/[^/]/.test(baseUrl)) throw new Error(`baseUrl must be an http(s) address, not "${baseUrl}"`);
}

/** Turn a flow back into a recording that replay can run. */
export function recordingFrom(flow: Flow): RawRecording {
  const entry = entryOf(flow);
  return {
    version: 1,
    source: 'import',
    origin: `flow:${flow.slug}`,
    appSlug: flow.app,
    startUrl: flow.startUrl,
    createdAt: flow.updatedAt.toISOString(),
    hash: flow.recording,
    ...(flow.vars ? { vars: flow.vars } : {}),
    ...(entry ? { entry } : {}),
    events: flow.steps.map((s, i) => ({ ...s, seq: i, ts: i })),
  };
}

export interface SaveOptions {
  title: string;
  /** Save it as this variant's copy, beside the main flow (flows/variants.ts). */
  variant?: string;
  /** Defaults to slugify(title). */
  slug?: string;
  /** What the flow is for, if different from the title. */
  intent?: string;
  /** 'agent' when an agent drove it and handed over the script. Default 'user'. */
  madeBy?: 'user' | 'agent';
  /** Keep it whole: never split into segments. Default: as the flow it replaces, else no. */
  whole?: boolean;
  /** Set when it's being kept without a passing replay: why. Marks the flow unproven. */
  unproven?: string;
  /**
   * It is built from these flows, in order (flows/parts.ts): each step of the
   * recording that comes from one says which (`part`, an index into this).
   * What's stored is the recipe — the parts by name, and its own steps.
   */
  parts?: string[];
}

export async function saveFlow(recording: RawRecording, result: ReplayResult, opts: SaveOptions): Promise<Flow> {
  await ensureSchema(); // also refuses to mix embedding models
  const { apps, flows } = await collections();
  const app = recording.appSlug;
  const slug = opts.slug ?? slugify(opts.title);
  if (!slug) throw new Error(`can't make a flow name from "${opts.title}" — pass --slug`);
  if (slug.includes('@')) throw new Error(`"${slug}": @ is for a variant's copy — save as '${slug.slice(0, slug.indexOf('@'))}' with variant "${slug.slice(slug.indexOf('@') + 1)}"`);
  const variant = checkVariant(opts.variant);
  const key = flowKey(app, slug, variant);

  // Ids carried over from the version this replaces, so whatever points at its steps still does.
  const previous = await flows.findOne(key, { projection: { steps: 1, vars: 1, parts: 1, whole: 1 } });
  const steps = withIds(stepsFrom(recording, result), previous?.steps);
  const vars = defaultsFor(steps, recording.vars);
  // Built from parts: the recipe is kept — the parts by name, and its own steps — and its own defaults.
  const partFlows = opts.parts ? await Promise.all(opts.parts.map(async (p) => { const f = await resolveFlow(app, p, variant); return f ? assemble(f, variant) : null; })) : [];
  const recipe = opts.parts ? recipeFrom(steps, opts.parts) : undefined;
  const kept = opts.parts ? ownVars(vars, partFlows.filter((f): f is Flow => Boolean(f)), steps) : vars;
  const why = flowDestructiveReason(withDefaults(steps, vars));
  const upTo = stoppedAt(recording, result);
  const whole = opts.whole ?? previous?.whole ?? false;
  const intent = opts.intent ?? opts.title;
  const searchText = [opts.title, intent !== opts.title ? intent : ''].filter(Boolean).join('. ');
  const [embedding] = embedderConfig() ? await embed([searchText], 'document') : [];
  const now = new Date();

  const flow: Omit<Flow, '_id' | 'createdAt'> = {
    app,
    slug: key.slug,
    ...(variant ? { variant, variantOf: slug } : {}),
    title: opts.title,
    intent,
    kind: 'recording',
    madeBy: opts.madeBy ?? 'user',
    ...(whole ? { whole: true } : {}),
    preconditions: recording.entry?.requiresSession ? ['authenticated'] : [],
    outcome: '',
    destructive: Boolean(why),
    ...(why ? { destructiveBecause: why } : {}),
    recording: recording.hash,
    startUrl: recording.startUrl,
    requiresSession: Boolean(recording.entry?.requiresSession),
    ...(recording.entry?.session ? { session: recording.entry.session } : {}),
    ...(result.sigSequence[0] ? { startState: recording.entry?.startState ?? result.sigSequence[0] } : {}),
    // A replay that stopped before the commit never saw where the flow ends.
    ...(result.sigSequence.length && upTo === undefined ? { endState: result.sigSequence.at(-1)! } : {}),
    ...(upTo !== undefined && !opts.unproven ? { provenUpTo: upTo } : {}),
    steps: recipe ? [] : steps,
    ...(kept ? { vars: kept } : {}),
    ...(recipe ? { parts: recipe } : {}),
    searchText,
    ...(embedding ? { embedding } : {}),
    ...(opts.unproven ? { proven: false, unprovenBecause: opts.unproven } : {}),
    updatedAt: now,
  };

  // Replace, not merge: a re-saved flow must not keep a stale embedding or
  // destructive mark from the previous version.
  const unset: Record<string, ''> = {};
  if (!embedding) unset.embedding = '';
  if (!why) unset.destructiveBecause = '';
  if (!recording.entry?.session) unset.session = '';
  if (!opts.unproven) { unset.proven = ''; unset.unprovenBecause = ''; }
  if (upTo === undefined || opts.unproven) unset.provenUpTo = '';
  if (upTo !== undefined) unset.endState = '';
  if (!kept) unset.vars = '';
  if (!recipe) unset.parts = '';
  if (!whole) unset.whole = '';
  await flows.updateOne(
    key,
    { $set: flow, $setOnInsert: { createdAt: now }, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
    { upsert: true },
  );

  // Make sure the app exists, remembering where it lives.
  await apps.updateOne(
    { slug: app },
    { $setOnInsert: { slug: app, name: app, urls: { default: new URL(recording.startUrl).origin }, createdAt: now } },
    { upsert: true },
  );

  // Flows built from this one run whatever it does now: when that changed, they must be proven again.
  const before = previous?.parts ? JSON.stringify(previous.parts.map((p) => ('flow' in p ? p.flow : p.steps.map(stepKey)))) : undefined;
  const after = recipe ? JSON.stringify(recipe.map((p) => ('flow' in p ? p.flow : p.steps.map(stepKey)))) : undefined;
  const changed = previous && (before !== after || (!recipe && !sameSteps(previous.steps, steps)) || JSON.stringify(previous.vars ?? {}) !== JSON.stringify(kept ?? {}));
  if (changed) await markUsersUnproven(app, slug);

  return assemble((await flows.findOne(key))!, variant);
}

/**
 * The defaults for the `{{variables}}` these steps use, from the values it
 * was proven with. Every variable needs one: the default is what a run uses
 * when nobody passes a value, and it must be a value that worked.
 */
function defaultsFor(steps: Step[], values: Record<string, string> | undefined): Record<string, string> | undefined {
  const used = varsOf(steps);
  if (!used.length) return undefined;
  const missing = used.filter((v) => values?.[v] === undefined);
  if (missing.length) throw new Error(`not saved — ${missing.map((v) => `{{${v}}}`).join(', ')} ha${missing.length === 1 ? 's' : 've'} no value: pass ${missing.map((v) => `"${v}": "…"`).join(', ')} in values; it becomes the default`);
  return Object.fromEntries(used.map((v) => [v, values![v]!]));
}

export interface ProveAndSave extends SaveOptions {
  /** Login values, if not in the environment as UNDERSTUDY_<REF>. */
  values?: Record<string, string>;
  headed?: boolean;
  /**
   * false: keep it without replaying it — e.g. it ends in a real purchase, or
   * the caller already knows it works. It's saved as unproven; the first run
   * that passes proves it.
   */
  verify?: boolean;
  /** Keep it even though the replay failed (saved as unproven). */
  force?: boolean;
  /** Asked when the replay fails: keep it anyway, as unproven? (The terminal asks the user.) */
  keepIfFailed?: (proven: Proven) => Promise<boolean>;
}

export type SaveOutcome =
  | { saved: false; proven: Proven }
  | { saved: true; verified: boolean; proven?: Proven; flow: Flow; run?: RecordedRun; placeholders: Applied };

/**
 * What `save` does, for the CLI and the MCP server alike: prove the recording
 * (replaying it headless, working out whether it needs to start signed in),
 * then store it as a flow and record that first run. A recording that fails
 * its replay is only kept if the caller says so (force / keepIfFailed), and
 * then as unproven. With verify: false there's no replay at all.
 */
export async function proveAndSave(recording: RawRecording, opts: ProveAndSave): Promise<SaveOutcome> {
  // A value passed for a {{variable}} is what it's proven with, so it becomes the default.
  const used = varsOf(recording.events).filter((v) => opts.values?.[v] !== undefined);
  if (used.length) recording = { ...recording, vars: { ...recording.vars, ...Object.fromEntries(used.map((v) => [v, opts.values![v]!])) } };
  // A {{variable}} with no default can't run, and replay only finds out at the step that uses it, after logging in.
  const bare = varsOf(recording.events).filter((v) => recording.vars?.[v] === undefined);
  if (bare.length) throw new Error(`not saved, nothing ran: ${bare.map((v) => `{{${v}}}`).join(', ')} ${bare.length > 1 ? 'have' : 'has'} no default — pass vars {${bare.map((v) => `"${v}": "<the value it is proven with>"`).join(', ')}}`);
  if (opts.verify === false) {
    // No replay, so nothing can say whether a copied sign-in is needed. Unless
    // the user said it is (ticked "I'm signed in here"), don't keep it.
    let rec = recording;
    if (rec.entry?.session && !rec.entry.requiresSession) {
      await forgetSession(rec.appSlug, rec.entry.session);
      const { session: _gone, ...rest } = rec.entry;
      rec = { ...rec };
      if (Object.keys(rest).length) rec.entry = rest;
      else delete rec.entry;
    }
    const none = { ok: true, steps: [], sigSequence: [], signals: [], durationMs: 0 } as unknown as ReplayResult;
    const flow = await saveFlow(rec, none, { ...opts, unproven: opts.unproven ?? 'saved without a replay' });
    return { saved: true, verified: false, ...(await withPlaceholders(flow)) };
  }

  // PROVE IT, BUT DON'T BUY ANYTHING. A flow that commits something real is
  // replayed up to its first commit step, whose control is checked and never
  // pressed. Saving used to replay the whole thing, purchase included.
  const commit = await firstStop(recording.appSlug, withDefaults(stepsFrom(recording), recording.vars));
  const proven = await prove(recording, {
    ...(opts.values ? { values: opts.values } : {}), ...(opts.headed ? { headed: true } : {}),
    ...(commit ? { stopBefore: recording.events[commit.index]!.seq } : { endChecks: true }),
  });
  let unproven = opts.unproven;
  if (!proven.result.ok) {
    const keep = opts.force || (opts.keepIfFailed ? await opts.keepIfFailed(proven) : false);
    if (!keep) return { saved: false, proven };
    unproven ??= 'its replay failed, and it was kept anyway';
  }
  const saved = await saveFlow(proven.recording, proven.result, { ...opts, ...(unproven ? { unproven } : {}) });
  const { flow, placeholders } = await withPlaceholders(saved);
  const run = await recordRun({ app: flow.app, flow: flow.slug, result: proven.result, steps: flow.steps, ...(flow.variant ? { variant: flow.variant } : {}), ...(flow.proven === false ? { unproven: true } : {}) });
  return { saved: true, verified: proven.result.ok, proven, flow, run, placeholders };
}

/** The app keeps email fields as placeholders? Convert now — after proving, which used the real address. */
async function withPlaceholders(flow: Flow): Promise<{ flow: Flow; placeholders: Applied }> {
  const placeholders = await applyPlaceholders(flow.app, undefined, flow.slug);
  if (!placeholders.converted.length) return { flow, placeholders };
  return { flow: await assemble((await (await collections()).flows.findOne({ _id: flow._id! }))!, flow.variant), placeholders };
}

/**
 * The first step a proof must not do: one that commits something real
 * (counting what facts say), or one only a person can do.
 */
async function firstStop(app: string, steps: Step[]): Promise<CommitStep | undefined> {
  const commit = commitSteps(steps, await destructiveControls(app))[0];
  const human = steps.findIndex((s) => s.action === 'human');
  if (human >= 0 && (!commit || human < commit.index)) {
    return { index: human, reason: `a step only a person can do: ${steps[human]!.value ?? 'unnamed'}` };
  }
  return commit;
}

/**
 * An unproven flow that just passed a run is proven now: mark it, and fill in
 * what its missing replay would have recorded — the page each step lands on,
 * and where it starts and ends. `offset` skips steps the run added in front.
 *
 * A run that stopped before the flow's commit step proves it that far
 * (`provenUpTo`); a full run that passes proves the rest, and clears it.
 */
export async function proveByRun(app: string, slug: string, result: ReplayResult, offset = 0, variant?: string, vars?: Record<string, string>): Promise<boolean> {
  if (!result.ok) return false;
  // Run with other values than its defaults: it proves those, not the flow as saved.
  if (vars && Object.keys(vars).length) return false;
  const { flows } = await collections();
  // The flow the run used: the variant's copy if it has one, else the main flow.
  const ran = await resolveFlow(app, slug, variant);
  if (!ran || (ran.proven !== false && ran.provenUpTo === undefined)) return false;
  // Built from parts: the pages its own steps landed on go in its recipe; its parts keep theirs.
  const flow = await assemble(ran, variant);

  const stopped = result.stoppedBefore === undefined ? undefined : result.stoppedBefore - offset;
  // Stopped before this flow began: none of it ran.
  if (stopped !== undefined && stopped < 0) return false;
  const partial = stopped !== undefined && stopped < flow.steps.length;
  // Proven this far already — a partial run can't add anything.
  if (partial && flow.proven !== false) return false;

  const outcomes = new Map(result.steps.map((s) => [s.seq - offset, s]));
  const steps = flow.steps.map((s, i) => {
    const o = outcomes.get(i);
    const url = observedUrl(s, o?.at);
    return { ...s, ...(o?.sig ? { expectedSig: o.sig } : {}), ...(url ? { url } : {}) };
  });
  const first = offset > 0 ? result.steps.find((s) => s.seq === offset - 1)?.sig : result.sigSequence[0];
  const last = partial ? undefined : outcomes.get(flow.steps.length - 1)?.sig;
  await flows.updateOne({ _id: flow._id! }, {
    $set: {
      ...(ran.parts ? { parts: recipeFrom(steps, partNames(ran.parts)) } : { steps }),
      ...(first && !flow.startState ? { startState: first } : {}), ...(last ? { endState: last } : {}),
      ...(partial ? { provenUpTo: stopped } : {}), updatedAt: new Date(),
    },
    $unset: { proven: '', unprovenBecause: '', ...(partial ? {} : { provenUpTo: '' }) },
  });
  return true;
}

export interface ProvedFlow extends Executed {
  flow: Flow;
  /** The step it stopped before, when it stopped before one. */
  commit?: CommitStep;
  run: RecordedRun;
  /** True when this run changed what the flow is proven to do. */
  newlyProven: boolean;
}

export interface RunFlowOptions extends Pick<ExecuteOptions, 'values' | 'headed' | 'onHuman' | 'onStuck'> {
  /**
   * 'first stop': prove it — up to its first commit or person's step, found
   * ready and never done. 'commit': run up to its first commit. Neither: run
   * it all, which a flow that commits something real refuses unless
   * `allowPurchases`.
   */
  stop?: 'first stop' | 'commit';
  allowPurchases?: boolean;
  /** Run it against the app at this address (a branch's preview deploy). */
  baseUrl?: string;
  /** The variant the run is made with: its history is that variant's. Default: the flow's. */
  variant?: string;
  /** A run started from a goal (flows/run-goal.ts): its outcome goes on that run. */
  run?: { id: ObjectId; goal: string };
}

/**
 * Run one saved flow and record the run: the safety gate, the replay with
 * lessons, drift and findings, and proving it when it passes.
 */
export async function runFlow(stored: Flow, opts: RunFlowOptions = {}): Promise<ProvedFlow> {
  const flow = await assemble(stored, opts.variant ?? stored.variant);
  const { app, slug } = flow;
  // A segment cut from the middle of a recording doesn't open its own page.
  const first = flow.steps[0];
  const start = first && first.action !== 'goto' && first.url ? 1 : 0;
  if (start) flow.steps = [{ action: 'goto', value: first!.url, url: first!.url, resolution: 'synthesized' }, ...flow.steps];
  const steps = withDefaults(flow.steps, { ...flow.vars, ...opts.values });
  const commit = opts.stop === 'first stop' ? await firstStop(app, steps)
    : opts.stop === 'commit' && !opts.allowPurchases ? commitSteps(steps, await destructiveControls(app))[0]
      : undefined;
  if (!opts.stop && !opts.allowPurchases) {
    // A destructive flow does something real every time it runs.
    const [hit] = flow.destructive ? [{ reason: flow.destructiveBecause }] : commitSteps(steps, await destructiveControls(app));
    if (hit) throw new Error(`'${slug}' commits something real (${hit.reason}) — run it up to that step, or allow purchases if running it is genuinely fine`);
  }
  checkBaseUrl(opts.baseUrl);
  const recording = opts.baseUrl ? rebase(recordingFrom(flow), opts.baseUrl) : recordingFrom(flow);
  const executed = await execute(recording, defined({
    values: opts.values, headed: opts.headed, onHuman: opts.onHuman, onStuck: opts.onStuck,
    useLessons: true, stopBefore: commit && recording.events[commit.index]!.seq,
  }));
  const variant = opts.variant ?? flow.variant;
  const run = await recordRun(defined({
    app, flow: slug, result: executed.result, steps: flow.steps, mode: opts.run ? 'run' as const : 'replay' as const,
    variant, unproven: flow.proven === false || undefined, vars: executed.vars,
    goal: opts.run?.goal, runId: opts.run?.id, starts: [start],
  }));
  const newlyProven = await proveByRun(app, slug, executed.result, start, variant, executed.vars);
  const { flows } = await collections();
  return { ...executed, flow: (await flows.findOne({ _id: flow._id! }))!, ...(commit ? { commit } : {}), run, newlyProven };
}

/**
 * Prove a saved flow where it stands — the way out for one kept with
 * `verify: false` because it ends in a real purchase. A flow with a commit step
 * is replayed up to it, and the commit's control is checked but never pressed;
 * any other flow is simply run. Either way the run is recorded.
 */
export async function proveFlow(app: string, slug: string, opts: { values?: Record<string, string>; headed?: boolean; variant?: string } = {}): Promise<ProvedFlow> {
  const { flows } = await collections();
  const flow = await flows.findOne(flowKey(app, slug, checkVariant(opts.variant)));
  if (!flow) throw new Error(`no flow '${slug}'${opts.variant ? ` (variant "${opts.variant}")` : ''} for app '${app}'`);
  return runFlow(flow, defined({ values: opts.values, headed: opts.headed, stop: 'first stop' as const }));
}

/**
 * Steps that can be added to a saved flow by hand — mostly to fix up flows
 * saved before these existed. Only ones that need no locator: a wait, or a
 * person's step. Anything that clicks is recorded, never typed in.
 */
const ADDABLE: Record<string, readonly string[]> = {
  // A click on a control, by role + name (a link or button on the page), or
  // going to an address: what joins two parts of a flow, or a step it lacks.
  click: ['nth', 'timeoutMs'],
  goto: [],
  // Playwright code, run with page, context and request: a mock, an API call, a dialog to accept.
  // emitOnly: the code is for the exported test (narration, a helper the test file supplies); a run skips it.
  code: ['emitOnly'],
  human: ['untilText', 'untilUrl', 'untilResponse'],
  // A check of what the page shows — how a flow should end. Addressed by
  // role + name, which is a look, not a click.
  assert: ['assert', 'timeoutMs', 'nth'],
  wait_response: ['method', 'status', 'field', 'equals', 'above', 'urlRegex', 'urlFlags', 'timeoutMs'],
  wait_url: ['timeoutMs'],
  wait_text: ['timeoutMs'],
};

/** What an added assert may check: no expected value, or text to expect. */
const ADDABLE_CHECKS = ['visible', 'hidden', 'checked', 'unchecked', 'enabled', 'disabled', 'editable', 'focused', 'text', 'contains'];

export interface StepToAdd {
  /** Goes in front of the step at this index; the flow's length appends. */
  before: number;
  /** As stored: { action, value, hints? }. */
  step: Record<string, unknown>;
}

/**
 * One step written by hand — a wait, a check, a person's step, a click or a
 * goto — as stored, or every problem with it. `url` is the page it is on.
 */
export function checkStep(raw: Record<string, unknown>, at: string, url: string): { step?: Step; problems: string[] } {
  const problems: string[] = [];
  const { action, value, hints, role, name } = (raw ?? {}) as { action?: unknown; value?: unknown; hints?: unknown; role?: unknown; name?: unknown };
  const allowed = typeof action === 'string' ? ADDABLE[action] : undefined;
  if (!allowed) return { problems: [`${at}.action must be one of ${Object.keys(ADDABLE).join(', ')}`] };
  const kind = (hints as { assert?: unknown } | undefined)?.assert;
  const isAssert = action === 'assert';
  const addressed = isAssert || action === 'click';
  if (addressed && (typeof role !== 'string' || !role.trim() || typeof name !== 'string' || !name.trim())) {
    problems.push(`${at}: ${isAssert ? 'an assert' : 'a click'} needs role and name, e.g. {"role":"${isAssert ? 'heading' : 'link'}","name":"${isAssert ? 'Visit booked' : 'Cart'}"}`);
  }
  if (isAssert && !ADDABLE_CHECKS.includes(String(kind))) problems.push(`${at}.hints.assert must be one of ${ADDABLE_CHECKS.join(', ')}`);
  const ms = (hints as { timeoutMs?: unknown } | undefined)?.timeoutMs;
  const { min, max } = TIMEOUT_LIMITS;
  if (ms !== undefined && (!Number.isInteger(ms) || (ms as number) < min || (ms as number) > max)) {
    problems.push(`${at}.hints.timeoutMs must be a whole number of ms from ${min} to ${max}`);
  }
  const emitOnly = (hints as { emitOnly?: unknown } | undefined)?.emitOnly;
  if (emitOnly !== undefined && emitOnly !== true) problems.push(`${at}.hints.emitOnly must be true`);
  problems.push(...nthProblem((hints as { nth?: unknown } | undefined)?.nth, `${at}.hints.nth`));
  const needsValue = action !== 'click' && (!isAssert || kind === 'text' || kind === 'contains');
  if (needsValue && (typeof value !== 'string' || !value.trim())) {
    problems.push(`${at}.value is required: ${action === 'human' ? 'what the person does' : action === 'wait_response' ? 'the address' : action === 'goto' ? 'the address to go to' : action === 'code' ? 'the code' : isAssert ? 'the text to expect' : 'what to wait for'}`);
  }
  if (action === 'goto' && typeof value === 'string' && !/^https?:\/\/[^/]/.test(value.trim())) problems.push(`${at}.value must be an http(s) address`);
  if (hints !== undefined && (typeof hints !== 'object' || hints === null || Array.isArray(hints))) problems.push(`${at}.hints must be an object`);
  const extra = Object.keys((hints as object | undefined) ?? {}).filter((k) => !allowed.includes(k));
  if (extra.length) problems.push(`${at}.hints can't have ${extra.join(', ')}${allowed.length ? ` (it can have ${allowed.join(', ')})` : ''}`);
  if (problems.length) return { problems };
  if (action === 'code' && typeof value === 'string') {
    try { compileCode(value); } catch (e) { problems.push(`${at}.value doesn't parse as code: ${(e as Error).message}`); }
    if (problems.length) return { problems };
  }
  const trimmed = typeof value === 'string' && value.trim() ? value.trim() : undefined;
  return {
    problems,
    step: {
      action: action as Step['action'],
      ...(trimmed ? { value: trimmed } : {}),
      ...(addressed ? { role: (role as string).trim(), name: (name as string).trim() } : {}),
      url: action === 'goto' ? trimmed! : url, resolution: 'synthesized',
      ...(hints && Object.keys(hints).length ? { hints: hints as Record<string, unknown> } : {}),
    },
  };
}

/** Every problem with these additions at once, or the steps to insert. */
export function checkAdditions(flow: Pick<Flow, 'steps' | 'startUrl'>, adds: StepToAdd[]): { steps: { before: number; step: Step }[]; problems: string[] } {
  const problems: string[] = [];
  const steps: { before: number; step: Step }[] = [];
  adds.forEach((a, i) => {
    const at = `add[${i}]`;
    if (!Number.isInteger(a.before) || a.before < 0 || a.before > flow.steps.length) {
      problems.push(`${at}.before must be a step index from 0 to ${flow.steps.length}`);
    }
    const prev = flow.steps[Math.min(a.before, flow.steps.length) - 1];
    const checked = checkStep(a.step, `${at}.step`, prev?.url ?? flow.startUrl);
    problems.push(...checked.problems);
    if (checked.step) steps.push({ before: a.before, step: checked.step });
  });
  return { steps, problems };
}

/**
 * Mark a saved flow whole (never distilled), or allow it again. Nothing about
 * its steps changes, so it stays proven: this is not an edit.
 */
export async function setWhole(app: string, slug: string, whole: boolean, variant?: string): Promise<Flow> {
  await ensureSchema();
  const { flows } = await collections();
  const key = flowKey(app, slug, checkVariant(variant));
  const flow = await flows.findOne(key);
  if (!flow) throw new Error(`no flow '${slug}'${variant ? ` (variant "${variant}")` : ''} for app '${app}'`);
  await flows.updateOne({ _id: flow._id! }, whole ? { $set: { whole: true, updatedAt: new Date() } } : { $set: { updatedAt: new Date() }, $unset: { whole: '' } });
  return assemble((await flows.findOne({ _id: flow._id! }))!, flow.variant);
}

/** What one call may change in a saved flow. Every index means the step where it is now. */
export interface FlowChange {
  /** Waits, checks and a person's steps, each before step n. */
  add?: StepToAdd[];
  /** Change a step's fields, or remove it. */
  edit?: StepEdit[];
  /** Defaults for `{{variables}}`: the value it is proven with. null drops one no step uses. */
  vars?: Record<string, string | null>;
}

/**
 * Change a saved flow: add waits and checks, change or remove steps, set the
 * defaults of its `{{variables}}`. Every problem at once, nothing written
 * unless all is valid. It is unproven afterwards — a run that passes proves it
 * again (`understudy_save { flow, edit }` replays it at once) — and segments
 * cut from it keep pointing at the same steps.
 *
 * A flow built on others may change only its own steps; a change to one
 * that others are built on changes them too (flows/parts.ts).
 */
export async function editFlow(app: string, slug: string, change: FlowChange | StepToAdd[], variant?: string): Promise<Flow> {
  await ensureSchema();
  const { flows } = await collections();
  const { add = [], edit = [], vars: setVars } = Array.isArray(change) ? { add: change } : change;
  const flow = await flows.findOne(flowKey(app, slug, checkVariant(variant)));
  if (!flow) throw new Error(`no flow '${slug}'${variant ? ` (variant "${variant}")` : ''} for app '${app}'`);
  if (!add.length && !edit.length && !setVars) throw new Error('nothing to change — pass add, edit or vars');
  // Built from parts: edited as the list it runs as; only its own steps may change.
  const names = flow.parts ? partNames(flow.parts) : [];
  const whole = await assemble(flow, flow.variant);
  const { steps: inserts, problems } = checkAdditions(whole, add);
  const current = withIds(whole.steps);
  const applied = applyEdits(current, edit, inserts);
  problems.push(...applied.problems);
  const steps = applied.steps;
  if (flow.parts) problems.push(...copyProblems(current, steps, names));

  // Defaults: a flow built from others keeps its own beside theirs.
  const parts = await Promise.all(names.map(async (p) => { const f = await resolveFlow(app, p, flow.variant); return f ? assemble(f, flow.variant) : null; }));
  const own: Record<string, string> = { ...flow.vars };
  for (const [k, v] of Object.entries(setVars ?? {})) {
    if (!VAR_NAME.test(k)) problems.push(`vars.${k}: a name is a letter, then letters, digits or _`);
    else if (v === null) delete own[k];
    else if (typeof v !== 'string') problems.push(`vars.${k} must be a string (or null to drop it)`);
    else own[k] = v;
  }
  const all = { ...Object.assign({}, ...[...parts].reverse().map((p) => p?.vars ?? {})), ...own } as Record<string, string>;
  const used = varsOf(steps);
  for (const k of Object.keys(setVars ?? {})) if (setVars![k] !== null && !used.includes(k)) problems.push(`vars.${k}: no step uses {{${k}}} — set a step's name or value to include it`);
  for (const k of used) if (all[k] === undefined) problems.push(`{{${k}}} has no default: pass vars {"${k}": "<the value it was recorded with>"}`);
  if (problems.length) throw new Error(`nothing changed — fix these and send it again:\n- ${problems.join('\n- ')}`);

  const allVars = used.length ? Object.fromEntries(used.map((k) => [k, all[k]!])) : undefined;
  const vars = flow.parts ? ownVars(allVars, parts.filter((f): f is Flow => Boolean(f)), steps) : allVars;
  const what = [add.length && `${add.length} step(s) added`, edit.length && `${edit.length} step(s) changed`, setVars && 'defaults set'].filter(Boolean).join(', ');
  const why = flowDestructiveReason(withDefaults(steps, allVars));
  const now = new Date();
  await flows.updateOne({ _id: flow._id! }, {
    $set: {
      ...(flow.parts ? { parts: recipeFrom(steps, names) } : { steps }),
      proven: false, unprovenBecause: `edited: ${what} — the next passing run proves it`,
      ...(vars ? { vars } : {}), destructive: Boolean(why), ...(why ? { destructiveBecause: why } : {}), updatedAt: now,
    },
    $unset: { provenUpTo: '', ...(why ? {} : { destructiveBecause: '' }), ...(vars ? {} : { vars: '' }) },
  });

  // Flows built from it (a segment, or any flow) run it as it is now. Flows built
  // from a copy name the flow it copies, and pick the copy up through their variant.
  await markUsersUnproven(app, flow.variantOf ?? flow.slug);
  return assemble((await flows.findOne({ _id: flow._id! }))!, flow.variant);
}
