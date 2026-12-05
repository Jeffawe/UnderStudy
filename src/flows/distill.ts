/**
 * Distilling a saved flow: hand an agent its numbered steps, take back names
 * and segments, validate, store.
 *
 *   distillRequest(app, flow)          → steps + the app's vocabulary + instructions
 *   saveDistilled(app, flow, answer)   → validated; every problem at once; nothing
 *                                        written unless the whole answer is clean
 *
 * No replay here: a saved flow was proven when it was saved (or by a run since —
 * unproven ones are refused), so its steps and the page each one reached are on record.
 *
 * Distilling makes the flow INTO its segments: each segment holds its steps,
 * and the flow becomes a list of them (`parts`, flows/parts.ts), with any
 * steps no segment covers kept between. A segment name another recording
 * already gave is one segment, used by both — so a name that's taken is
 * checked first (`segmentMatch`): the same steps are kept as they are, close
 * ones replace it (and the flows using it must be proven again), and ones
 * that differ only in typed values, or differ a lot, are refused.
 */

import { MAIN, diffFromMain } from './variants.js';
import { align } from '../core/align.js';
import { sameSteps, stepKey } from '../core/step-ids.js';
import { pageOf } from '../core/sig.js';
import { varsOf } from '../core/vars.js';
import { markUsersUnproven, ownVars, sameStep } from './parts.js';
import { buildDistillRequest, validateDistilled, type Distilled, type DistillRequest } from '../core/distill.js';
import { collections, ensureSchema } from '../store/db.js';
import { embed, embedderConfig } from '../store/embed.js';
import type { Flow, FlowPart, Precondition, Step } from '../store/types.js';
import { vocabulary } from '../memory/vocabulary.js';
import { remember } from '../memory/notes.js';
import { flowDestructiveReason } from './destructive.js';

async function loadFlow(app: string, slug: string): Promise<Flow> {
  const { flows } = await collections();
  const flow = await flows.findOne({ app, slug, ...MAIN });
  if (!flow) {
    const copy = await flows.findOne({ app, $or: [{ slug }, { variantOf: slug }], variant: { $exists: true } }, { projection: { variant: 1 } });
    throw new Error(copy?.variant
      ? `'${slug}' exists only as variant "${copy.variant}" — segments are cut from main flows; promote it first (understudy_save { flow, variant, promote: true })`
      : `no flow '${slug}' for app '${app}'`);
  }
  if (flow.kind !== 'recording') throw new Error(`'${slug}' is a segment — distill the recording it came from (${flow.from?.flow})`);
  if (flow.parts) throw new Error(`'${slug}' is built from other flows — distill those instead`);
  // Distilling trusts every step to have passed; an unproven one may not have,
  // and its segments would carry the bad step into other plans.
  if (flow.proven === false) {
    throw new Error(`'${slug}' is unproven (${flow.unprovenBecause ?? 'never replayed cleanly'}) — run it once; when a run passes it's proven, and can be distilled`);
  }
  return flow;
}

export async function distillRequest(app: string, slug: string): Promise<DistillRequest & { flow: string }> {
  const flow = await loadFlow(app, slug);
  return { flow: slug, ...buildDistillRequest(flow, await vocabulary(app)) };
}

export interface DistillSaved {
  flow: string;
  /** new; same (the name was taken by these very steps: kept as it was); replaced (close enough: what changed in `diff`). */
  segments: { slug: string; steps: number; status: 'new' | 'same' | 'replaced'; diff?: string[] }[];
  /** Flows that use a replaced segment, which must be proven again. */
  unproven?: string[];
  lessons: { written: number; alreadyKnown: number };
}

export async function saveDistilled(app: string, slug: string, answer: unknown): Promise<DistillSaved> {
  const flow = await loadFlow(app, slug);
  const check = validateDistilled(answer, flow.steps.length);
  const errors = [...check.errors];
  const d = check.value;
  if (d?.segments.some((s) => s.slug === slug)) errors.push(`a segment can't have the same slug as the flow it is cut from ("${slug}")`);
  if (errors.length || !d) throw new Error(`nothing written — fix these and send it again:\n- ${errors.join('\n- ')}`);

  await ensureSchema();
  const c = await collections();
  const now = new Date();

  const segmentDocs = d.segments.map((s) => segmentFrom(flow, s));

  // A name that's taken: the same segment again, a changed one, or another thing?
  const verdicts = new Map<string, { status: 'new' | 'same' | 'replaced'; diff?: string[] }>();
  for (const seg of segmentDocs) {
    const existed = await c.flows.findOne({ app, slug: seg.slug, ...MAIN });
    if (!existed) { verdicts.set(seg.slug, { status: 'new' }); continue; }
    if (existed.kind !== 'segment') { errors.push(`"${seg.slug}" is already a recorded flow's name — pick another for the segment`); continue; }
    const m = segmentMatch(existed, seg);
    if (m.kind === 'same') verdicts.set(seg.slug, { status: 'same' });
    else if (m.kind === 'close') verdicts.set(seg.slug, { status: 'replaced', diff: m.diff });
    else if (m.kind === 'values') {
      errors.push(`"${seg.slug}" already exists and does the same steps with other values (${m.diff.join('; ')}) — make those values variables in '${seg.slug}' ({{name}}, then pass values), or give this segment another name`);
    } else {
      errors.push(`"${seg.slug}" already exists and is a different piece of the app (${m.why}: ${m.diff.slice(0, 4).join('; ')}${m.diff.length > 4 ? '; …' : ''}) — give this segment another name, or if it is this branch's version, save it as a variant`);
    }
  }
  if (errors.length) throw new Error(`nothing written — fix these and send it again:\n- ${errors.join('\n- ')}`);

  const parentText = searchTextOf(flow.title, d.intent, d.outcome);
  // One request embeds the parent and every segment.
  const vectors = embedderConfig() ? await embed([parentText, ...segmentDocs.map((s) => s.searchText)], 'document') : [];

  const saved: DistillSaved['segments'] = [];
  for (const [i, seg] of segmentDocs.entries()) {
    const verdict = verdicts.get(seg.slug)!;
    saved.push({ slug: seg.slug, steps: seg.steps.length, ...verdict });
    if (verdict.status === 'same') continue; // one copy, as it was
    const unset: Record<string, ''> = {};
    if (!vectors[i + 1]) unset.embedding = '';
    if (!seg.destructiveBecause) unset.destructiveBecause = '';
    if (!seg.vars) unset.vars = '';
    await c.flows.updateOne(
      { app, slug: seg.slug, ...MAIN },
      { $set: { ...seg, ...(vectors[i + 1] ? { embedding: vectors[i + 1]! } : {}), updatedAt: now }, $setOnInsert: { createdAt: now }, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
      { upsert: true },
    );
  }

  // The flow becomes its segments, in order, with the steps no segment covers between them.
  const recipe = d.segments.length ? recipeOfSegments(flow.steps, d.segments.map((s) => ({ slug: s.slug, range: s.stepRange }))) : undefined;
  const kept = recipe ? ownVars(flow.vars, segmentDocs, flow.steps) : flow.vars;
  await c.flows.updateOne(
    { app, slug, ...MAIN },
    {
      $set: {
        intent: d.intent, outcome: d.outcome, preconditions: d.preconditions as Precondition[],
        requires: d.requires ?? [], establishes: d.establishes ?? [],
        corrections: (d.corrections ?? []).map((x) => `${x.rule}: ${x.detail}${x.stepIndex !== undefined ? ` (step ${x.stepIndex})` : ''}`),
        searchText: parentText, ...(vectors[0] ? { embedding: vectors[0] } : {}), updatedAt: now,
        ...(recipe ? { parts: recipe, steps: [] } : {}), ...(kept ? { vars: kept } : {}),
      },
      ...(recipe && !kept ? { $unset: { vars: '' } } : {}),
    },
  );

  // A replaced segment runs differently in every flow using it — but not in this one, which it came from.
  const unproven: string[] = [];
  for (const seg of saved.filter((x) => x.status === 'replaced')) unproven.push(...(await markUsersUnproven(app, seg.slug, new Set([slug]))));

  const lessons = d.candidateLessons?.length
    ? (await remember(app, {
        lessons: d.candidateLessons.map((l) => ({ title: l.title, text: l.body, kind: l.kind, trigger: l.trigger })),
      })).lessons
    : { written: 0, alreadyKnown: 0 };

  return { flow: slug, segments: saved, ...(unproven.length ? { unproven } : {}), lessons };
}

const searchTextOf = (title: string, intent: string, outcome?: string) =>
  [title, intent !== title ? intent : '', outcome ?? ''].filter(Boolean).join('. ');

/** A segment is a copy of a range of its parent's steps, with its own name. */
function segmentFrom(parent: Flow, s: Distilled['segments'][number]): Omit<Flow, '_id' | 'createdAt' | 'updatedAt' | 'embedding'> {
  const [start, end] = s.stepRange;
  const steps = parent.steps.slice(start, end);
  const why = flowDestructiveReason(steps);
  // Where it begins: the page the step BEFORE it reached (or the parent's start).
  const startState = start === 0 ? parent.startState : parent.steps[start - 1]?.expectedSig;
  const endState = steps.at(-1)?.expectedSig;
  return {
    app: parent.app, slug: s.slug, title: s.title, intent: s.intent, kind: 'segment',
    madeBy: parent.madeBy ?? 'user',
    from: { flow: parent.slug, steps: [start, end] },
    preconditions: (s.preconditions ?? []) as Precondition[],
    requires: s.requires ?? [], establishes: s.establishes ?? [],
    outcome: s.outcome ?? '',
    destructive: Boolean(why), ...(why ? { destructiveBecause: why } : {}),
    corrections: [], recording: parent.recording,
    startUrl: steps[0]?.url ?? parent.startUrl,
    // Only the very first segment can use the parent's saved session; a later
    // one starts mid-flow and needs the flows before it in the same plan.
    requiresSession: start === 0 && parent.requiresSession,
    ...(start === 0 && parent.session ? { session: parent.session } : {}),
    ...(startState ? { startState } : {}), ...(endState ? { endState } : {}),
    steps, searchText: searchTextOf(s.title, s.intent, s.outcome),
    // Its {{variables}}' defaults: the values the flow it came from was proven with.
    ...(varsOf(steps).some((v) => parent.vars?.[v] !== undefined) ? { vars: Object.fromEntries(varsOf(steps).filter((v) => parent.vars?.[v] !== undefined).map((v) => [v, parent.vars![v]!])) } : {}),
  };
}

/**
 * Pure: a flow's steps as its segments, in order, by name — the steps no
 * segment covers kept between them as its own.
 */
export function recipeOfSegments(steps: Step[], segments: { slug: string; range: [number, number] }[]): FlowPart[] {
  const out: FlowPart[] = [];
  let at = 0;
  for (const { slug, range: [from, to] } of [...segments].sort((a, b) => a.range[0] - b.range[0])) {
    if (from > at) out.push({ steps: steps.slice(at, from) });
    out.push({ flow: slug });
    at = to;
  }
  if (at < steps.length) out.push({ steps: steps.slice(at) });
  return out;
}

/**
 * Recordings distilled when segments were copies: made into their segments
 * now, where those don't overlap and still hold the recording's own steps.
 * Otherwise the recording keeps its steps and its segments stand on their own.
 * Once, when a newer version first opens the database.
 */
export async function distilledToParts(): Promise<void> {
  const { flows } = await collections();
  const segments = await flows.find({ kind: 'segment', 'from.flow': { $exists: true }, ...MAIN }, { projection: { app: 1, slug: 1, from: 1, steps: 1, vars: 1 } }).toArray();
  const byParent = new Map<string, typeof segments>();
  for (const seg of segments) {
    const key = JSON.stringify([seg.app, seg.from!.flow]);
    byParent.set(key, [...(byParent.get(key) ?? []), seg]);
  }
  for (const [key, segs] of byParent) {
    const [app, slug] = JSON.parse(key) as [string, string];
    const parent = await flows.findOne({ app, slug, kind: 'recording', parts: { $exists: false }, ...MAIN });
    if (!parent?.steps.length) continue;
    const sorted = [...segs].sort((x, y) => x.from!.steps[0] - y.from!.steps[0]);
    const tiles = sorted.every((seg, i) => {
      const [from, to] = seg.from!.steps;
      return (i === 0 || from >= sorted[i - 1]!.from!.steps[1]) && to <= parent.steps.length && sameSteps(parent.steps.slice(from, to), seg.steps);
    });
    if (!tiles) continue;
    const recipe = recipeOfSegments(parent.steps, sorted.map((seg) => ({ slug: seg.slug, range: seg.from!.steps })));
    const kept = ownVars(parent.vars, sorted, parent.steps);
    await flows.updateOne({ _id: parent._id! }, { $set: { parts: recipe, steps: [], ...(kept ? { vars: kept } : {}) }, ...(kept ? {} : { $unset: { vars: '' } }) });
  }
}

/**
 * How many steps may differ for two segments to be one segment, changed: a
 * fifth of them, and always one — or a two-step segment could never change.
 * ROADMAP.md: check against a real corpus.
 */
const mayDiffer = (steps: number) => Math.max(1, Math.floor(steps * 0.2));

/** What a step does, but not with which typed value. */
const shapeOf = ({ value: _v, ...s }: Step) => stepKey(s);

/**
 * Pure: is `next` the segment `old` again? same — the same steps (a step
 * with a `{{variable}}` matches any value); values — the same steps, typing
 * other values; close — it starts and ends on the same pages and few of its
 * steps differ (`mayDiffer`); far — anything else.
 */
export function segmentMatch(
  old: Pick<Flow, 'steps' | 'startState' | 'endState'>, next: Pick<Flow, 'steps' | 'startState' | 'endState'>,
): { kind: 'same' | 'values' | 'close' | 'far'; diff: string[]; why?: string } {
  const a = old.steps;
  const b = next.steps;
  if (sameSteps(a, b) || (a.length === b.length && a.every((s, i) => sameStep(s, b[i]!) !== null))) return { kind: 'same', diff: [] };
  if (a.length === b.length && a.every((s, i) => shapeOf(s) === shapeOf(b[i]!))) {
    const diff = a.flatMap((s, i) => (s.value !== b[i]!.value ? [`step ${i}: "${s.value ?? ''}" → "${b[i]!.value ?? ''}"`] : []));
    return { kind: 'values', diff };
  }
  const diff = diffFromMain({ steps: a }, { steps: b });
  const lined = align(a.length, b.length, (i, j) => stepKey(a[i]!) === stepKey(b[j]!)).filter((p) => p.i !== undefined && p.j !== undefined).length;
  const longer = Math.max(a.length, b.length);
  const differ = longer - lined;
  const page = (s?: string) => (s ? pageOf(s) : undefined);
  const samePages = page(old.startState) === page(next.startState) && page(old.endState) === page(next.endState);
  if (samePages && differ <= mayDiffer(longer)) return { kind: 'close', diff };
  return { kind: 'far', diff, why: !samePages ? 'it starts or ends on another page' : `${differ} of its ${longer} steps differ` };
}
