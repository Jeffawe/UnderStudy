/**
 * recall: what does memory know about a goal?
 *
 * A database query — no browser, no model call beyond embedding the goal — so
 * it is cheap enough to run before every action. It returns the closest flows
 * and notes, and a verdict:
 *
 *   known    one flow clearly does this — safe to run it
 *   unsure   something is close, but not clearly the answer — show, don't run
 *   unknown  nothing does this — record it rather than guess
 *
 * Two ways to match, depending on whether an embedding model is configured:
 *   meaning  embed the goal and search by vector (any wording works)
 *   words    no model: match the goal's words against flow names
 * Either way, a goal that IS a flow's name or slug matches exactly.
 */

import type { Cutoffs, Flow, Note, Step } from '../store/types.js';
import { collections, vectorSearch } from '../store/db.js';
import { checkVariant, pickVariant, resolveFlow, runsOf, variantDiff } from '../flows/variants.js';
import { flowPagesChanged, type PageChange } from './pages.js';
import { assemble, partNames } from '../flows/assemble.js';
import { gapLines, gapsOf, loadGraph } from '../plan/graph.js';
import { embed, embedderConfig, VOYAGE_DEFAULT, type EmbedderConfig } from '../store/embed.js';
import { valuesFromEnv, valueEnvNames } from '../store/settings.js';
import { describeResponse, forced, humanUntil, literalValue, responseCheckOf, valueRefsOf } from '../core/recording.js';

export interface FlowMatch {
  slug: string;
  /** This is the variant's copy (`slug` is `<flow>@<variant>`) of the flow `variantOf`. */
  variant?: string;
  variantOf?: string;
  title: string;
  kind: Flow['kind'];
  madeBy: 'user' | 'agent';
  /** False: kept without a passing replay — may not work. */
  proven: boolean;
  /** Why it's unproven, when it is. */
  unprovenBecause?: string;
  /** Proven only up to this step, its commit: found ready, never pressed. */
  provenUpTo?: number;
  /** App states it needs first, and ones it makes true. */
  requires?: string[];
  establishes?: string[];
  score: number;
  destructive: boolean;
  requiresSession: boolean;
  /** When a run last got through this flow (up to its commit counts). */
  lastPassed?: string;
  /** When a run last failed inside this flow, and at which of its steps. */
  lastFailed?: { at: string; step: number; error?: string; with?: Record<string, string> };
  /** Its newest pass took a changed path that nobody has accepted yet. */
  pathNotAccepted?: true;
  /** Branches with their own copy of this flow — other than the one asked for. Pass one as `variant` to use it. */
  variants?: string[];
}

/** One step of the flow to run, in a form an agent can drive from directly. */
export interface BriefStep {
  n: number;
  /** Its id: stays with it when steps around it change. An edit names it. */
  id?: string;
  /** It is a step of this flow or segment, which the flow is built on: change it there. */
  from?: string;
  action: string;
  role?: string;
  name?: string;
  /** The name must match exactly. */
  exact?: boolean;
  /** Also tells apart elements that share a role and name. */
  testId?: string;
  /** The attribute holding the test id, when it was recorded (`data-test`, …). */
  testIdAttr?: string;
  /** How to find it when there's no role + name, or test id. */
  css?: string;
  /** The iframe it's in: matches the end of the frame's name, or part of its address. */
  frameHint?: string;
  /** Which of several matching elements (0-based). */
  nth?: number;
  /** A literal value to type or select, or the address for a goto. */
  value?: string;
  /** A login value that was never stored — see `needs` for where it is. */
  placeholder?: string;
  /**
   * The rest of what replay reads, under the stored names: how to match (`by`,
   * `scope`, `hasText`, `nameRegex`, `force`), what an `assert` checks, when a
   * `human` step is done (`untilText`, …), what a `wait_response` expects.
   */
  hints?: Record<string, unknown>;
}

/** Hints that aren't for whoever drives the step: `nth` has its own field, the others are bookkeeping. */
const NOT_BRIEF = new Set(['nth', 'inputType', 'unparsedChainStep']);

/**
 * Pure: a stored step as an agent gets it. Short — css is left out when there's
 * a better way to find the element — but nothing that changes which element is
 * meant, or what counts as passing, may be dropped.
 */
export function briefStep(s: Step, n: number): BriefStep {
  const nth = typeof s.hints?.nth === 'number' ? s.hints.nth : undefined;
  const addressed = Boolean(s.role && s.name);
  const hints = Object.fromEntries(Object.entries(s.hints ?? {}).filter(([k]) => !NOT_BRIEF.has(k)));
  // Older flows carry `{ force: true }` as a click's valueRef; it is not a login value.
  if (forced(s)) hints.force = true;
  const placeholder = valueRefsOf([s])[0];
  return {
    n, ...(s.id ? { id: s.id } : {}), action: s.action,
    ...(s.role ? { role: s.role } : {}), ...(s.name ? { name: s.name } : {}),
    ...(s.exact ? { exact: true } : {}),
    ...(s.testId ? { testId: s.testId, ...(s.testIdAttr ? { testIdAttr: s.testIdAttr } : {}) } : {}),
    ...(!addressed && !s.testId && s.css ? { css: s.css } : {}),
    ...(s.frameHint ? { frameHint: s.frameHint } : {}),
    ...(nth !== undefined ? { nth } : {}),
    ...(placeholder ? { placeholder } : literalValue(s) !== undefined ? { value: literalValue(s)! } : s.action === 'goto' ? { value: s.url } : {}),
    ...(Object.keys(hints).length ? { hints } : {}),
  };
}

/** Pure: a brief step as one line for a person (`recall --steps`), leaving nothing in it out. */
export function stepLine(s: BriefStep): string {
  const h = s.hints ?? {};
  const text = (v: unknown, regex: unknown, flags: unknown) => (regex ? `/${String(v)}/${String(flags ?? '')}` : `"${String(v)}"`);

  const name = s.name === undefined ? undefined : text(s.name, h.nameRegex, h.nameFlags);
  const target = [
    s.role,
    // With no role, say what the name is looked up as: a placeholder, a label, plain text…
    name !== undefined && (s.role ? name : `${String(h.by ?? 'text')} ${name}`),
    s.testId && `[${s.testIdAttr ?? 'test id'} ${s.testId}]`,
    s.css && `[${s.css}]`,
    h.hasText !== undefined && `with text ${text(h.hasText, h.hasTextRegex, h.hasTextFlags)}`,
    Array.isArray(h.scope) && `inside ${h.scope.join(' >> ')}`,
    s.frameHint && `in frame ${s.frameHint}`,
    s.nth !== undefined && `(#${s.nth})`,
    s.exact && '(exact)',
    h.force === true && '(forced)',
    typeof h.timeoutMs === 'number' && `(waits up to ${h.timeoutMs / 1000}s)`,
  ];

  const response = s.action === 'wait_response' ? responseCheckOf(s.value, h) : undefined;
  const until = s.action === 'human' ? humanUntil(s) : undefined;
  const expects = [
    s.action === 'assert' && String(h.assert ?? 'visible'),
    s.placeholder ? `= <${s.placeholder}>`
      : response ? describeResponse(response)
        : s.value !== undefined && `= ${text(s.value, h.valueRegex ?? h.urlRegex, h.valueFlags ?? h.urlFlags)}`,
    until?.url && `until the address matches "${until.url}"`,
    until?.text && `until the page shows "${until.text}"`,
    until?.response && `until ${describeResponse(until.response)}`,
  ];

  return [`${String(s.n).padStart(3)}  ${s.action.padEnd(7)}`, ...target, ...expects].filter(Boolean).join(' ').trimEnd();
}

/** A login value the flow needs: where it's set, and whether it is — never the value. */
export interface Need {
  placeholder: string;
  /** Environment variables Understudy reads it from, in order. */
  readFrom: string[];
  set: boolean;
}

export interface NoteMatch {
  kind: Note['kind'];
  text: string;
  score: number;
}

export type Verdict = 'known' | 'unsure' | 'unknown';

export interface Recall {
  goal: string;
  method: 'exact' | 'meaning' | 'words';
  verdict: Verdict;
  /** The flow to run, when the verdict is 'known'. */
  best?: FlowMatch;
  /** When known: the best flow's steps, so an agent can drive it itself. */
  steps?: BriefStep[];
  /** When known: the login values those steps need. */
  needs?: Need[];
  /** When known: the `{{variables}}` its steps use, and their defaults. Pass others in a run's values. */
  vars?: Record<string, string>;
  /** When known and it is built on other flows or segments: which, in order. Its steps marked `from` are theirs. */
  builtOn?: string[];
  /** Why the verdict, in one line a person can read. */
  why: string;
  flows: FlowMatch[];
  notes: NoteMatch[];
  /** When the best flow is a variant's copy: how its steps differ from the main flow's. */
  differsFromMain?: string[];
  /** The best flow's pages, seen looking different since it last passed. */
  pagesChanged?: PageChange[];
  /** With steps: what memory lacks around the best flow — states it needs that no flow makes true, pages never recorded. */
  gaps?: string[];
}

/**
 * When a match by MEANING is good enough to act on — the built-in cutoffs, for
 * voyage-4-lite. Set by hand 2026-11-18 on a real 28-flow corpus (15 known
 * goals, 14 plausible unknown ones): no single score separates them, because a
 * goal the app doesn't have still lands near something. What does separate
 * them is how far the top match is ahead of the runner-up.
 *
 * Other models score on other scales (mxbai-embed-large puts unrelated goals
 * at 0.72–0.80), so with another model a match by meaning is never "known":
 * recall lists the closest flows and the agent picks one by name.
 */
export const MEANING: Cutoffs = {
  /** At or above this, the top flow is the answer. */
  strong: 0.78,
  /** At or above this, the top flow is the answer IF it clearly beats the runner-up… */
  good: 0.7,
  /** …by at least this much. */
  margin: 0.08,
};

/** The same rule for word matching, where a score is the share of the goal's words a flow contains. */
export const WORDS: Cutoffs = { strong: 1, good: 0.6, margin: 0.2 };

/**
 * Pure: is the top flow the answer? The whole rule, in one place. With only one flow there's no runner-up to
 * beat, so only a strong match counts.
 */
export function isKnown(top: number, second: number | undefined, rule: Cutoffs): boolean {
  if (top >= rule.strong) return true;
  return top >= rule.good && second !== undefined && top - second >= rule.margin;
}

/** Pure: the verdict for a ranked list of scores. Exported for tests. */
export function judge(scores: number[], rule: Cutoffs): { verdict: Verdict; why: string } {
  const [top, second] = scores;
  if (top === undefined) return { verdict: 'unknown', why: 'no flow matches it' };
  const f = (n: number) => n.toFixed(2);

  if (isKnown(top, second, rule)) {
    return { verdict: 'known', why: top >= rule.strong ? `strong match (${f(top)})` : `good match (${f(top)}), clearly ahead of the next (${f(second!)})` };
  }
  if (top >= rule.good) {
    if (second === undefined) return { verdict: 'unsure', why: `good match (${f(top)}), but only one flow to compare with` };
    return { verdict: 'unsure', why: `good match (${f(top)}), but the next is close (${f(second)})` };
  }
  return { verdict: 'unknown', why: `nothing matches well (best ${f(top)})` };
}

const STOP = new Set(['a', 'an', 'the', 'to', 'my', 'of', 'for', 'and', 'in', 'on', 'as', 'i', 'me', 'it', 'is', 'with', 'at', 'up', 'out']);
const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !STOP.has(w)));

/** Share of the goal's words that appear in the flow's name, slug or intent. */
export function wordScore(goal: string, flow: Pick<Flow, 'slug' | 'title' | 'intent'>): number {
  const g = words(goal);
  if (!g.size) return 0;
  const f = words(`${flow.title} ${flow.slug} ${flow.intent}`);
  let hit = 0;
  for (const w of g) if (f.has(w)) hit++;
  return hit / g.size;
}

const toMatch = (f: Flow & { score?: number }, score: number): FlowMatch => ({
  slug: f.slug, ...(f.variant ? { variant: f.variant, variantOf: f.variantOf ?? f.slug } : {}), title: f.title, kind: f.kind, madeBy: f.madeBy ?? 'user', proven: f.proven !== false,
  ...(f.proven === false && f.unprovenBecause ? { unprovenBecause: f.unprovenBecause } : {}),
  ...(f.provenUpTo !== undefined ? { provenUpTo: f.provenUpTo } : {}),
  ...(f.requires?.length ? { requires: f.requires } : {}), ...(f.establishes?.length ? { establishes: f.establishes } : {}), score,
  destructive: f.destructive, requiresSession: f.requiresSession,
});

/** Scores this close are a tie. */
const TIE = 0.005;
/**
 * How much better an unproven flow must match to rank above a proven one.
 * Only breaking exact ties let a never-proven flow top the list on a sliver
 * of score — the one recall then calls "known".
 */
const UNPROVEN = 0.05;

/**
 * Highest score first, an unproven flow counted UNPROVEN lower; on a tie, a
 * proven flow ahead of an unproven one, then one a person recorded ahead of
 * one an agent made — a person's recording is the better word on how the app
 * is meant to be used.
 */
export function rank(matches: FlowMatch[]): FlowMatch[] {
  const score = (m: FlowMatch) => m.score - (m.proven ? 0 : UNPROVEN);
  return [...matches].sort((a, b) => (Math.abs(score(a) - score(b)) <= TIE ? Number(b.proven) - Number(a.proven) || Number(b.madeBy === 'user') - Number(a.madeBy === 'user') || b.score - a.score : score(b) - score(a)));
}

/** `3 days ago`, `5 hours ago` — for a person reading `why`. */
function ago(iso: string, now = Date.now()): string {
  const mins = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/**
 * The verdict's reason, plus a warning when the flow it picked may not work:
 * unproven, its last run failed, or it last passed on a path nobody accepted.
 * A confident match on a stale flow is the most misleading thing recall can say.
 */
export function withWarnings(why: string, best: FlowMatch | undefined, now = Date.now()): string {
  if (!best) return why;
  if (!best.proven) return `${why} — but '${best.slug}' is unproven (${best.unprovenBecause ?? 'no passing run yet'}), so it may not work; a passing run proves it`;
  const failed = best.lastFailed;
  if (failed && (!best.lastPassed || failed.at > best.lastPassed)) {
    const passed = best.lastPassed ? `; it last passed ${ago(best.lastPassed, now)}` : '';
    const using = failed.with ? ` with ${Object.entries(failed.with).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ')}` : '';
    return `${why} — but its last run${using} failed ${ago(failed.at, now)}, at its step ${failed.step}${failed.error ? ` (${failed.error})` : ''}${passed}. The app may have changed: check that step before trusting it`;
  }
  if (best.pathNotAccepted) return `${why} — but its last pass took a changed path nobody has accepted yet (see understudy_findings, flow_drift)`;
  return why;
}

/** How many recent runs to read history from, across the matched flows. */
const HISTORY_RUNS = 200;

/**
 * Each flow's last pass and last failure, from recent runs. A run of a plan
 * counts for a flow only if it got to that flow: a failure is the flow's when
 * the first failed step is inside its steps (`starts`), and a pass up to a
 * commit counts, since that is all a commit-shaped flow is ever run to.
 */
export async function withHistory(app: string, matches: FlowMatch[], variant?: string): Promise<FlowMatch[]> {
  if (!matches.length) return matches;
  const slugs = matches.map((m) => m.slug);
  const { runs } = await collections();
  // A variant's copy has the variant's runs as its history; a main flow, the
  // runs made without a variant.
  const recent = await runs
    .find(
      { app, plan: { $in: slugs }, mode: { $in: ['replay', 'run'] }, status: { $in: ['passed', 'failed'] }, ...(variant ? { $or: [runsOf(), runsOf(variant)] } : runsOf()) },
      { projection: { plan: 1, starts: 1, status: 1, steps: 1, stoppedBefore: 1, accepted: 1, startedAt: 1, variant: 1, vars: 1 } },
    )
    .sort({ startedAt: -1 })
    .limit(HISTORY_RUNS)
    .toArray();

  const seen = new Map<string, Pick<FlowMatch, 'lastPassed' | 'lastFailed' | 'pathNotAccepted'>>();
  for (const run of recent) {
    const at = run.startedAt.toISOString();
    const failedStep = run.status === 'failed' ? run.steps.find((s) => !s.ok) : undefined;
    for (const [i, slug] of run.plan.entries()) {
      if (!slugs.includes(slug)) continue;
      if (matches.find((m) => m.slug === slug)?.variant !== run.variant) continue;
      const start = run.starts?.[i] ?? 0;
      const end = run.starts?.[i + 1] ?? Infinity;
      const h = seen.get(slug) ?? {};
      if (run.stoppedBefore !== undefined && run.stoppedBefore < start) continue; // stopped before it began
      if (failedStep && failedStep.seq < start) continue; // never got to it
      if (failedStep && failedStep.seq < end) {
        h.lastFailed ??= { at, step: failedStep.seq - start, ...(failedStep.error ? { error: failedStep.error.split('\n')[0]!.slice(0, 160) } : {}), ...(run.vars ? { with: run.vars } : {}) };
      } else if (!h.lastPassed) {
        h.lastPassed = at;
        if (run.accepted === false) h.pathNotAccepted = true;
      }
      seen.set(slug, h);
    }
  }
  return matches.map((m) => ({ ...m, ...seen.get(m.slug) }));
}

/**
 * Name the branches that have their own copy of each matched flow, so an
 * agent that didn't ask for a variant still learns one exists — and can ask
 * the user whether the run is for that branch.
 */
async function withVariantNames(app: string, r: Recall, asked?: string): Promise<Recall> {
  if (!r.flows.length) return r;
  const { flows } = await collections();
  const copies = await flows
    .find({ app, variantOf: { $in: r.flows.map((f) => f.variantOf ?? f.slug) }, variant: { $exists: true, ...(asked ? { $ne: asked } : {}) } }, { projection: { variantOf: 1, variant: 1 } })
    .toArray();
  if (!copies.length) return r;
  const named = (m: FlowMatch): FlowMatch => {
    const v = copies.filter((c) => c.variantOf === (m.variantOf ?? m.slug)).map((c) => c.variant!).sort();
    return v.length ? { ...m, variants: v } : m;
  };
  return { ...r, flows: r.flows.map(named), ...(r.best ? { best: named(r.best) } : {}) };
}

/** The best flow's steps and the login values they need, for an agent driving it itself. */
function plan(app: string, flow: Flow): Pick<Recall, 'steps' | 'needs' | 'vars' | 'builtOn'> {
  const parts = flow.parts ? partNames(flow.parts) : undefined;
  const steps = flow.steps.map((s, n) => ({ ...briefStep(s, n), ...(parts && s.part !== undefined && parts[s.part] ? { from: parts[s.part]! } : {}) }));
  const refs = valueRefsOf(flow.steps);
  const found = valuesFromEnv(refs, app);
  const needs = refs.map((placeholder) => ({ placeholder, readFrom: valueEnvNames(placeholder, app), set: placeholder in found }));
  return {
    steps, ...(needs.length ? { needs } : {}),
    ...(flow.vars && Object.keys(flow.vars).length ? { vars: flow.vars } : {}),
    ...(parts ? { builtOn: parts } : {}),
  };
}

/**
 * Why nothing came back, when the app itself is the reason: a mistyped name
 * would otherwise read as "nothing recorded for this". Undefined when memory
 * has the app.
 */
async function noSuchApp(app: string): Promise<string | undefined> {
  const { apps, flows, notes } = await collections();
  const names = await Promise.all([apps.distinct('slug'), flows.distinct('app'), notes.distinct('app')]);
  const known = [...new Set(names.flat() as string[])].sort();
  if (known.includes(app)) return undefined;
  return `no app '${app}' in memory — ${known.length ? `check the name; it has: ${known.join(', ')}` : 'nothing is saved yet'}`;
}

/**
 * `withSteps`: when the verdict is known, also return the best flow's steps and
 * the login values it needs — what an agent driving the flow itself wants. Off
 * for a run, which only needs to know which flow.
 */
export async function recall(app: string, goal: string, opts: { limit?: number; withSteps?: boolean; variant?: string } = {}): Promise<Recall> {
  const found = await recallFlows(app, goal, opts);
  const r = await withVariantNames(app, found, opts.variant);
  if (!r.flows.length && !r.notes.length) {
    const why = await noSuchApp(app);
    if (why) return { ...r, why };
  }
  if (!r.best) return r;
  // The best flow, read once for its steps, its pages and how it differs from main.
  const stored = await resolveFlow(app, r.best.slug, r.best.variant);
  if (!stored) return r;
  // A part it is built from may be gone: say so, rather than fail the recall.
  const flow = await assemble(stored, r.best.variant).catch((e: Error) => e);
  if (flow instanceof Error) return { ...r, why: `${r.why} — but ${flow.message}` };
  const changed = await flowPagesChanged(app, flow, r.best.lastPassed);
  const gaps = opts.withSteps ? gapsOf((await loadGraph(app, r.best.variant)).gaps(), stored.slug) : undefined;
  const unmade = gaps?.unmadeStates.map((g) => g.state) ?? [];
  let why = r.why;
  if (unmade.length) why += ` — it needs ${unmade.join(', ')}, which no flow establishes: ask the user whether it holds, or record the flow that makes it true (see gaps)`;
  const gapList = gaps ? gapLines(gaps) : [];
  return {
    ...r,
    why,
    ...(gapList.length ? { gaps: gapList } : {}),
    ...(opts.withSteps ? plan(app, flow) : {}),
    ...(r.best.variant ? { differsFromMain: await variantDiff(app, r.best.variantOf!, r.best.variant, flow) } : {}),
    ...(changed.length ? {
      pagesChanged: changed,
      why: `${why} — and since it last passed, ${changed.map((c) => c.page).join(', ')} ${changed.length === 1 ? 'has' : 'have'} been seen looking different (see pagesChanged)`,
    } : {}),
  };
}

/** With no model to pick them, how many notes recall hands over. */
const NOTES_WITHOUT_MODEL = 20;

const byMeaning = async (app: string, vector: number[], limit: number): Promise<NoteMatch[]> =>
  (await vectorSearch<Note>('notes', app, vector, { limit })).map((n) => ({ kind: n.kind, text: n.text, score: n.score }));

/**
 * Words can't tell which notes matter ("log in" shares none with "the login
 * limit is 5 tries"), so this is all of them up to the cap, those sharing
 * words with the goal first, then the newest.
 */
async function byWords(app: string, goal: string): Promise<NoteMatch[]> {
  const { notes } = await collections();
  const all = await notes.find({ app }, { projection: { kind: 1, title: 1, text: 1, createdAt: 1 } }).sort({ createdAt: -1 }).toArray();
  return all
    .map((n) => ({ kind: n.kind, text: n.text, score: wordScore(goal, { slug: '', title: n.title ?? '', intent: n.text }) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, NOTES_WITHOUT_MODEL);
}

async function recallFlows(app: string, goal: string, opts: { limit?: number; variant?: string }): Promise<Recall> {
  const limit = opts.limit ?? 5;
  const variant = checkVariant(opts.variant);
  const c = await collections();
  const needle = goal.trim().toLowerCase();
  const cfg = embedderConfig();

  // 1. The goal names a flow exactly: no search needed for it, and no doubt.
  const [exact] = pickVariant(await c.flows.find(
    { app, $or: [{ slug: needle }, { variantOf: needle }, { title: { $regex: `^${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } }] },
    { projection: { embedding: 0, steps: 0 } },
  ).toArray(), variant);
  if (exact) {
    const [best] = await withHistory(app, [toMatch(exact, 1)], variant) as [FlowMatch];
    // Its notes still matter, most of all now: the flow is about to be run.
    // A model that can't be reached mustn't fail a flow named exactly.
    const notes = cfg && await c.notes.findOne({ app })
      ? await embed([goal], 'query', cfg).then(([v]) => byMeaning(app, v!, limit)).catch(() => byWords(app, goal))
      : await byWords(app, goal);
    return { goal, method: 'exact', verdict: 'known', best, why: withWarnings('named exactly', best), flows: [best], notes };
  }

  // 2. By meaning, if there's a model.
  if (cfg) {
    const [vector] = await embed([goal], 'query', cfg);
    const [flows, notes] = await Promise.all([
      // Extra, since other variants' copies are dropped after.
      vectorSearch<Flow>('flows', app, vector!, { limit: limit * 3 }).then((found) => pickVariant(found, variant).slice(0, limit)),
      byMeaning(app, vector!, limit),
    ]);
    const matches = await withHistory(app, rank(flows.map((f) => toMatch(f, f.score))), variant);
    const judged = judge(matches.map((m) => m.score), MEANING);
    // The cutoffs were set for the default model; another scores on its own scale.
    const tuned = cfg.model === VOYAGE_DEFAULT.model;
    const verdict = judged.verdict === 'known' && !tuned ? 'unsure' : judged.verdict;
    let why = verdict === 'known' ? withWarnings(judged.why, matches[0]) : judged.why;
    if (!tuned && matches.length) why += ` (scores from ${cfg.model}, which recall's cutoffs weren't set for: pick a flow by name)`;
    return {
      goal, method: 'meaning', verdict, why, flows: matches,
      ...(verdict === 'known' ? { best: matches[0]! } : {}),
      notes,
    };
  }

  // 3. By words, with no model. Corpora are small, so scoring every flow is fine.
  const all = pickVariant(await c.flows.find({ app }, { projection: { slug: 1, variant: 1, variantOf: 1, title: 1, intent: 1, kind: 1, madeBy: 1, proven: 1, unprovenBecause: 1, provenUpTo: 1, requires: 1, establishes: 1, destructive: 1, requiresSession: 1 } }).toArray(), variant);
  const matches = all
    .map((f) => toMatch(f as Flow, wordScore(goal, f as Flow)))
    .filter((m) => m.score > 0);
  const ranked = await withHistory(app, rank(matches).slice(0, limit), variant);
  const { verdict, why } = judge(ranked.map((m) => m.score), WORDS);
  return {
    goal, method: 'words', verdict, why: verdict === 'known' ? withWarnings(why, ranked[0]) : why, flows: ranked, notes: await byWords(app, goal),
    ...(verdict === 'known' ? { best: ranked[0]! } : {}),
  };
}
