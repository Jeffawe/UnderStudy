/**
 * A flow that extends another: "join-with-bundle, plus the partner's details
 * after it picks the bundle". Its own steps go between that flow's steps,
 * placed after a step's id, so fixing that flow once fixes every flow built
 * on it — rather than one copy to repair per follow-up.
 *
 * The rules that keep it simple:
 *
 *   - only ADD. A flow that extends another has all of its steps, in order,
 *     unchanged. "Like that one but skip step 5" is a different flow: save it
 *     as one. Otherwise reading a flow means working out a diff.
 *   - one level. A flow that extends another can't be extended, and can't
 *     extend one that does — so one change never ripples through a chain.
 *   - the result is stored. `steps` and `vars` are the full flow, rebuilt
 *     here whenever the flow it extends changes; everything else reads it like
 *     any flow. A rebuilt flow is unproven: nobody has run that version.
 *   - an anchor that goes away is never guessed at. The flow keeps its last
 *     steps, is marked unproven, and says which steps it lost.
 */

import type { Flow, FlowExtends, Step } from '../store/types.js';
import { collections, ensureSchema } from '../store/db.js';
import type { RawEvent, RawRecording } from '../core/recording.js';
import { START, stepKey, withIds } from '../core/step-ids.js';
import { matchTemplate, varsOf, withDefaults } from '../core/vars.js';
import { flowDestructiveReason } from './destructive.js';
import { resolveFlow } from './variants.js';
import { moveSegments, originById } from './segments.js';

/** A step as a person can find it in an error: `click button "Next"`. */
const said = (s: Pick<Step, 'action' | 'role' | 'name' | 'testId' | 'css' | 'value'>) =>
  `${s.action}${s.role ? ` ${s.role}` : ''}${s.name ? ` "${s.name}"` : s.testId ? ` [${s.testId}]` : s.css ? ` [${s.css}]` : s.value ? ` ${s.value}` : ''}`;

/**
 * Pure: is `got` (a recorded step) the base step `base`, whose name or value
 * may hold `{{variables}}`? Returns the values the variables took, or null.
 */
export function sameStep(base: Step, got: Omit<RawEvent, 'seq' | 'ts'>): Record<string, string> | null {
  if (base.action !== got.action) return null;
  if (base.role && base.role !== got.role) return null;
  if (base.testId && base.testId !== got.testId) return null;
  if (!base.role && !base.name && !base.testId && base.css && base.css !== got.css) return null;
  const caught: Record<string, string> = {};
  const fit = (template: string | undefined, text: string | undefined) => {
    if (template === undefined) return true;
    const m = matchTemplate(template, text ?? '');
    if (!m) return false;
    Object.assign(caught, m);
    return true;
  };
  if (!fit(base.name, got.name)) return null;
  if (base.valueRef !== undefined) {
    // An email the app keeps as a placeholder was typed as itself in the new recording.
    const same = got.valueRef === base.valueRef || (base.valueRef.startsWith('USER.') && got.value !== undefined);
    if (!same) return null;
  } else if (base.action === 'goto') {
    if (base.value !== undefined && !fit(base.value, got.value ?? got.url)) return null;
  } else if (!fit(base.value, got.value)) return null;
  return caught;
}

export interface Aligned {
  /** The new flow's steps: the base's own step objects where they matched, the recording's elsewhere. */
  steps: Step[];
  inherited: string[];
  /** Values the recording gave the base's variables. */
  caught: Record<string, string>;
  problems: string[];
}

/**
 * Pure: line a recording up against the flow it extends. Every base step must
 * be in it, in order; whatever else it does is its own. Lined up by longest
 * common run, so a step of its own that looks like a base step can't steal
 * that step's place.
 */
export function alignToBase(base: Pick<Flow, 'slug' | 'steps'>, got: Omit<RawEvent, 'seq' | 'ts'>[]): Aligned {
  const n = base.steps.length;
  const m = got.length;
  const fits = base.steps.map((b) => got.map((g) => sameStep(b, g)));
  const lcs = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    lcs[i]![j] = fits[i]![j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  }
  const pairs = new Map<number, number>(); // recording index → base index
  for (let i = 0, j = 0; i < n && j < m;) {
    if (fits[i]![j] && lcs[i]![j] === lcs[i + 1]![j + 1]! + 1) { pairs.set(j, i); i++; j++; }
    else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) i++;
    else j++;
  }

  const problems: string[] = [];
  const matched = new Set(pairs.values());
  const missing = base.steps.map((s, i) => ({ s, i })).filter(({ i }) => !matched.has(i));
  if (missing.length) {
    problems.push(
      `it doesn't do ${missing.length === 1 ? 'this step' : 'these steps'} of '${base.slug}': ` +
      `${missing.slice(0, 5).map(({ s, i }) => `${i} ${said(s)}`).join('; ')}${missing.length > 5 ? '; …' : ''}. ` +
      'A flow that extends another has all its steps and only adds its own — or save it without extends',
    );
  }
  const caught: Record<string, string> = {};
  for (const [j, i] of pairs) {
    for (const [k, v] of Object.entries(fits[i]![j]!)) {
      if (caught[k] !== undefined && caught[k] !== v) problems.push(`{{${k}}} is "${caught[k]}" at one step of '${base.slug}' and "${v}" at another`);
      caught[k] = v;
    }
  }
  const steps = got.map((g, j) => {
    const i = pairs.get(j);
    if (i !== undefined) return { ...base.steps[i]!, ...(g.expectedSig ? { expectedSig: g.expectedSig } : {}) };
    const { id: _theirs, ...own } = g;
    return own as Step;
  });
  return { steps, inherited: base.steps.map((s) => s.id!), caught, problems };
}

/** Steps of this flow that are its own, grouped by the inherited step they come after (START: before all of them). */
function ownSteps(flow: Pick<Flow, 'steps'> & { extends: FlowExtends }): Map<string, Step[]> {
  const inherited = new Set(flow.extends.inherited);
  const groups = new Map<string, Step[]>();
  let after = START;
  for (const s of flow.steps) {
    if (s.id && inherited.has(s.id)) { after = s.id; continue; }
    (groups.get(after) ?? groups.set(after, []).get(after)!).push(s);
  }
  return groups;
}

/** The variables a list of steps uses, with their defaults: the flow's own first, then the base's. */
const varsFor = (steps: Step[], base: Record<string, string> | undefined, own: Record<string, string> | undefined) => {
  const all = { ...base, ...own };
  const used = varsOf(steps).filter((v) => all[v] !== undefined);
  return used.length ? Object.fromEntries(used.map((v) => [v, all[v]!])) : undefined;
};

/**
 * Pure: the flow rebuilt on the base as it is now — its own steps after the
 * same base steps as before. `lost`: anchors the base no longer has (then
 * nothing is rebuilt). An inherited step the base didn't change keeps the page
 * this flow saw after it, which may differ from the base's own.
 */
export function rebuild(base: Pick<Flow, 'steps' | 'vars'>, flow: Pick<Flow, 'steps'> & { extends: FlowExtends }): { steps: Step[]; vars?: Record<string, string>; inherited: string[]; lost: string[] } {
  const groups = ownSteps(flow);
  const ids = new Set(base.steps.map((s) => s.id));
  const lost = [...groups.keys()].filter((k) => k !== START && !ids.has(k));
  const mine = new Map(flow.steps.filter((s) => s.id).map((s) => [s.id!, s]));
  const steps: Step[] = [...(groups.get(START) ?? [])];
  for (const b of base.steps) {
    const was = b.id ? mine.get(b.id) : undefined;
    steps.push(was && stepKey(was) === stepKey(b) && was.expectedSig ? { ...b, expectedSig: was.expectedSig } : b);
    steps.push(...(groups.get(b.id!) ?? []));
  }
  const vars = varsFor(steps, base.vars, flow.extends.vars);
  return { steps, ...(vars ? { vars } : {}), inherited: base.steps.map((s) => s.id!), lost };
}

/** The flow this one extends, with an id on every step (giving it ids, if it was saved before ids existed). */
async function baseWithIds(app: string, slug: string, variant?: string): Promise<Flow | null> {
  const base = await resolveFlow(app, slug, variant);
  if (!base || base.steps.every((s) => s.id)) return base;
  const steps = withIds(base.steps);
  await (await collections()).flows.updateOne({ _id: base._id! }, { $set: { steps } });
  return { ...base, steps };
}

/**
 * Turn a recording of the whole path into one that extends `baseSlug`: the
 * base's steps where it does them, its own elsewhere, and the base's variables
 * set to what the recording did. Throws, with every problem, if it can't.
 */
export async function extendRecording(
  rec: RawRecording, baseSlug: string, opts: { slug: string; variant?: string },
): Promise<{ recording: RawRecording; extends: FlowExtends }> {
  await ensureSchema();
  const app = rec.appSlug;
  if (baseSlug === opts.slug) throw new Error(`a flow can't extend itself`);
  const base = await baseWithIds(app, baseSlug, opts.variant);
  if (!base) throw new Error(`no flow '${baseSlug}' to extend, for app '${app}'`);
  if (base.extends) throw new Error(`'${baseSlug}' extends '${base.extends.flow}' itself — extend '${base.extends.flow}', or a flow that extends nothing (one level only)`);
  if (base.kind !== 'recording') throw new Error(`'${baseSlug}' is a segment — extend the flow it was cut from (${base.from?.flow})`);
  const { flows } = await collections();
  const builtOn = await flows.findOne({ app, 'extends.flow': opts.slug }, { projection: { slug: 1 } });
  if (builtOn) throw new Error(`'${builtOn.slug}' extends '${opts.slug}', so '${opts.slug}' can't extend another flow (one level only)`);

  const got = rec.events.map(({ seq: _s, ts: _t, ...e }) => e);
  const aligned = alignToBase(base, got);
  if (aligned.problems.length) throw new Error(`not saved — it can't extend '${baseSlug}':\n- ${aligned.problems.join('\n- ')}`);
  const own = Object.fromEntries(Object.entries(aligned.caught).filter(([k, v]) => base.vars?.[k] !== v));
  const vars = varsFor(aligned.steps, base.vars, own);
  return {
    recording: { ...rec, ...(vars ? { vars } : {}), events: aligned.steps.map((s, i) => ({ ...s, seq: i, ts: i })) },
    extends: { flow: baseSlug, inherited: aligned.inherited, ...(Object.keys(own).length ? { vars: own } : {}) },
  };
}

/**
 * Pure: after an edit, are this flow's inherited steps all still there, in
 * order, unchanged? An edit may add, change or remove only its own steps.
 */
export function inheritedProblems(before: Step[], after: Step[], ext: FlowExtends): string[] {
  const at = new Map(after.map((s, j) => [s.id, j]));
  const problems: string[] = [];
  let last = -1;
  for (const id of ext.inherited) {
    const i = before.findIndex((s) => s.id === id);
    const j = at.get(id);
    if (j === undefined || stepKey(after[j]!) !== stepKey(before[i]!) || j < last) {
      problems.push(`step ${i} comes from '${ext.flow}', which this flow extends — change it there, and this flow follows`);
    }
    if (j !== undefined) last = j;
  }
  return problems;
}

/**
 * The flow `slug` changed: rebuild every flow that extends it (each through
 * its own variant). Returns the ones that changed, and the ones that lost an
 * anchor and need saving again.
 */
export async function refreshExtenders(app: string, slug: string): Promise<{ rebuilt: string[]; lost: string[] }> {
  const { flows } = await collections();
  const children = await flows.find({ app, 'extends.flow': slug }).toArray();
  const out = { rebuilt: [] as string[], lost: [] as string[] };
  const now = new Date();
  for (const child of children) {
    const name = child.variant ? `${child.slug} (${child.variant})` : child.slug;
    const base = await baseWithIds(app, slug, child.variant);
    if (!base) {
      await flows.updateOne({ _id: child._id! }, { $set: { proven: false, unprovenBecause: `'${slug}', the flow it extends, is gone — save it again without extends`, updatedAt: now } });
      out.lost.push(name);
      continue;
    }
    const next = rebuild(base, child as Flow & { extends: FlowExtends });
    if (next.lost.length) {
      await flows.updateOne({ _id: child._id! }, {
        $set: {
          'extends.lost': next.lost, proven: false, updatedAt: now,
          unprovenBecause: `'${slug}' no longer has the step(s) its own steps come after (${next.lost.join(', ')}) — record or save it again with extends '${slug}'`,
        },
      });
      out.lost.push(name);
      continue;
    }
    const same = next.steps.length === child.steps.length && next.steps.every((s, i) => stepKey(s) === stepKey(child.steps[i]!))
      && JSON.stringify(next.vars ?? {}) === JSON.stringify(child.vars ?? {});
    if (same) {
      if (child.extends?.lost) await flows.updateOne({ _id: child._id! }, { $unset: { 'extends.lost': '' } });
      continue;
    }
    const why = flowDestructiveReason(withDefaults(next.steps, next.vars));
    await flows.updateOne({ _id: child._id! }, {
      $set: {
        steps: next.steps, 'extends.inherited': next.inherited, ...(next.vars ? { vars: next.vars } : {}),
        proven: false, unprovenBecause: `'${slug}', the flow it extends, changed — the next passing run proves it`,
        destructive: Boolean(why), ...(why ? { destructiveBecause: why } : {}), updatedAt: now,
      },
      $unset: { provenUpTo: '', 'extends.lost': '', ...(next.vars ? {} : { vars: '' }), ...(why ? {} : { destructiveBecause: '' }) },
    });
    // Segments cut from it keep their steps, wherever the rebuild put them.
    await moveSegments(child, next.steps, originById(child.steps, next.steps), `'${slug}', which the flow it was cut from extends, changed — the next passing run proves it`);
    out.rebuilt.push(name);
  }
  return out;
}
