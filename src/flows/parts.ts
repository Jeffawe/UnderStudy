/**
 * A flow built from others: "log in, add a mug to the cart, check out", each
 * of them a saved flow or segment (a part), with steps of its own between
 * them. It stores the recipe, not copies — `parts: [{ flow: "log-in" },
 * { steps: [...] }, { flow: "check-out" }]` — and flows/assemble.ts puts the
 * steps together when it is read or run. So fixing a part fixes every flow
 * built on it, and a run on a branch picks up the branch's copy of each part.
 *
 * Two ways to make one:
 *   - from parts (`buildFromParts`): name them in order, with any steps of
 *     its own between them. Where one part doesn't start where the last one
 *     ended, the page map's way across is added (flows/bridge.ts), or the
 *     save says it needs one. Saving proves the whole flow by replaying it.
 *   - from a recording of the whole path (`alignRecording`): each part is
 *     found in it, whole and in order; what else it does goes between them.
 *
 * The rules:
 *   - a part is whole. Steps of its own go before, between or after its
 *     parts, never inside one: to add a step halfway through a part, distill
 *     that part finer first.
 *   - any depth. A part may itself be built from parts; a flow can't be
 *     built on itself, however far down.
 *   - when a part changes, every flow built on it (and on those) is marked
 *     unproven: its next passing run proves it again. Nothing is rebuilt —
 *     there is nothing copied to rebuild.
 */

import type { Flow, FlowPart, Step } from '../store/types.js';
import { collections, ensureSchema } from '../store/db.js';
import type { RawEvent, RawRecording } from '../core/recording.js';
import { stepKey } from '../core/step-ids.js';
import { align } from '../core/align.js';
import { matchTemplate, varsOf } from '../core/vars.js';
import { resolveFlow } from './variants.js';
import { assemble, partNames } from './assemble.js';
import { findBridge } from './bridge.js';
import { loadGraph } from '../plan/graph.js';

/** A step as a person can find it in an error: `click button "Next"`. */
const said = (s: Pick<Step, 'action' | 'role' | 'name' | 'testId' | 'css' | 'value'>) =>
  `${s.action}${s.role ? ` ${s.role}` : ''}${s.name ? ` "${s.name}"` : s.testId ? ` [${s.testId}]` : s.css ? ` [${s.css}]` : s.value ? ` ${s.value}` : ''}`;

/**
 * Pure: is `got` (a recorded step) the part's step `base`, whose name or value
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

/**
 * Pure: an assembled list of steps back into a recipe. Steps marked with a
 * part become a reference to it (by name, from `names`); the rest are the
 * flow's own, kept between them.
 */
export function recipeFrom(steps: Step[], names: string[]): FlowPart[] {
  const out: FlowPart[] = [];
  let last: number | undefined;
  for (const s of steps) {
    if (s.part !== undefined) {
      if (s.part !== last) out.push({ flow: names[s.part]! });
      last = s.part;
      continue;
    }
    last = undefined;
    const { part: _p, ...own } = s;
    const tail = out.at(-1);
    if (tail && 'steps' in tail) tail.steps.push(own);
    else out.push({ steps: [own] });
  }
  return out;
}

/** The flows a part's steps came from, in order, for an assembled list: their indices, each once. */
const partOrder = (steps: Step[]) => steps.flatMap((s, i) => (s.part !== undefined && steps[i - 1]?.part !== s.part ? [s.part] : []));

/** Every part, and part of a part, a flow is built from — to refuse a flow built on itself. */
async function allParts(app: string, slugs: string[], variant?: string, seen = new Set<string>()): Promise<Set<string>> {
  for (const slug of slugs) {
    if (seen.has(slug)) continue;
    seen.add(slug);
    const f = await resolveFlow(app, slug, variant);
    if (f?.parts) await allParts(app, partNames(f.parts), variant, seen);
  }
  return seen;
}

/** The parts, each assembled, or every problem with them. */
async function loadParts(app: string, slugs: string[], opts: { slug: string; variant?: string }): Promise<{ parts: Flow[]; problems: string[] }> {
  const problems: string[] = [];
  if (!slugs.length) problems.push('name at least one flow or segment to build on');
  if ((await allParts(app, slugs, opts.variant)).has(opts.slug)) problems.push(`'${opts.slug}' can't be built on itself — it is one of its own parts, or a part of one`);
  const parts: Flow[] = [];
  for (const slug of slugs) {
    const f = await resolveFlow(app, slug, opts.variant);
    if (!f) problems.push(`no flow or segment '${slug}' for app '${app}'`);
    else parts.push(await assemble(f, opts.variant));
  }
  return { parts, problems };
}

/** The defaults its parts give its variables, the first part's where two share a name. */
const partsVars = (parts: Pick<Flow, 'vars'>[]) => {
  const out: Record<string, string> = {};
  for (const p of parts) for (const [k, v] of Object.entries(p.vars ?? {})) out[k] ??= v;
  return out;
};

/** A recording of a flow built from `parts`: its steps, each marked with the part it comes from. */
function recordingOf(app: string, parts: Flow[], steps: Step[], vars: Record<string, string>, origin: string): RawRecording {
  const start = parts[0]!;
  return {
    version: 1, source: 'import', origin, appSlug: app,
    startUrl: start.startUrl, createdAt: new Date().toISOString(), hash: `parts-${Date.now().toString(36)}`,
    ...(start.requiresSession ? { entry: { requiresSession: true, ...(start.startState ? { startState: start.startState } : {}), ...(start.session ? { session: start.session } : {}) } } : {}),
    ...(Object.keys(vars).length ? { vars } : {}),
    events: steps.map((s, seq) => ({ ...s, seq, ts: seq })),
  };
}

export interface Built {
  /** The recording to prove: the parts' steps and its own, in order, each part's marked. */
  recording: RawRecording;
  /** The parts, by name, in order: what `part` in each step indexes. */
  parts: string[];
  /** How each gap between two parts was crossed, when it needed a step. */
  bridges: string[];
  /** States a part needs that no part before it makes true: the run must find them so already. */
  unmet: string[];
}

/**
 * A flow from its parts, in order, with steps of its own between them:
 * `["log-in", "add-a-mug", {"action": "click", "role": "link", "name": "Cart"}, "check-out"]`.
 * Where one part doesn't start where the last one ended, and no step of its
 * own goes between, the page map's way across is added (or it says it needs
 * one). `ownStep` turns an object into a step, or says what's wrong with it.
 * Throws, with every problem, if it can't be built.
 */
export async function buildFromParts(
  app: string, from: (string | Record<string, unknown>)[],
  opts: { slug: string; variant?: string; ownStep: (raw: Record<string, unknown>, at: string, url: string) => { step?: Step; problems: string[] } },
): Promise<Built> {
  await ensureSchema();
  const { parts, problems } = await loadParts(app, from.filter((p): p is string => typeof p === 'string'), opts);
  if (problems.length) throw new Error(`not saved:\n- ${problems.join('\n- ')}`);

  const graph = await loadGraph(app, opts.variant); // once: every bridge and the unmet states ask it
  const steps: Step[] = [];
  const bridges: string[] = [];
  let i = 0;
  let last: Flow | undefined;
  let ownSince = false;
  for (const [n, entry] of from.entries()) {
    if (typeof entry !== 'string') {
      const { step, problems: bad } = opts.ownStep(entry, `from[${n}]`, steps.at(-1)?.url ?? parts[0]?.startUrl ?? '');
      problems.push(...bad);
      if (step) steps.push(step);
      ownSince = true;
      continue;
    }
    const part = parts[i]!;
    const first = part.steps[0];
    if (last && !ownSince) {
      const bridge = await findBridge(app, last, part, graph);
      if (bridge.found) {
        steps.push(...bridge.steps);
        if (bridge.steps.length) bridges.push(`before '${part.slug}': ${bridge.how}`);
      } else {
        problems.push(
          `'${last.slug}' ends on ${bridge.evidence.from.endsOn ?? 'a page it never recorded'}, and '${part.slug}' starts on ${bridge.evidence.to.startsOn ?? 'a page it never recorded'}: ` +
          `put the step that gets there between them in from (e.g. {"action": "click", "role": "link", "name": "…"} or {"action": "goto", "value": "https://…"})` +
          (bridge.evidence.knownLinksFromHere.length ? ` — links seen from there: ${bridge.evidence.knownLinksFromHere.map((l) => `"${l.via.name}"`).join(', ')}` : ''),
        );
      }
    } else if (!last && !ownSince && first && first.action !== 'goto' && first.url) {
      // A segment cut from the middle of a recording doesn't open its own page.
      steps.push({ action: 'goto', value: first.url, url: first.url, resolution: 'synthesized' });
    }
    for (const { part: _p, ...s } of part.steps) steps.push({ ...s, part: i });
    last = part;
    ownSince = false;
    i++;
  }
  if (problems.length) throw new Error(`not saved:\n- ${problems.join('\n- ')}`);
  const names = parts.map((p) => p.slug);
  // A state a part needs that no part before it makes true: the run must find it already so.
  const unmet: string[] = [];
  for (const n of graph.needsFor(names)) {
    const makers = n.establishedBy.map((m) => `'${m}'`).join(' or ');
    unmet.push(`'${n.neededBy}' needs "${n.state}", which no part before it makes true${makers ? ` — ${makers} would` : ''}`);
  }
  return { recording: recordingOf(app, parts, steps, partsVars(parts), `parts:${names.join('+')}`), parts: names, bridges, unmet };
}

export interface Aligned {
  /** The new flow's steps: the parts' where they matched (marked with the part), the recording's elsewhere. */
  steps: Step[];
  /** Values the recording gave the parts' variables. */
  caught: Record<string, string>;
  problems: string[];
}

/**
 * Pure: line a recording up against the parts it is built from. Every part
 * must be in it, whole and in order; whatever else it does is its own, and
 * goes between them. Lined up by longest common run, so a step of its own
 * that looks like a part's step can't steal that step's place.
 */
export function alignToParts(parts: Pick<Flow, 'slug' | 'steps'>[], got: Omit<RawEvent, 'seq' | 'ts'>[]): Aligned {
  const base = parts.flatMap((p, i) => p.steps.map(({ part: _p, ...s }) => ({ ...s, part: i })));
  const fits = base.map((b) => got.map((g) => sameStep(b, g)));
  const pairs = new Map<number, number>(); // recording index → base index
  for (const { i, j } of align(base.length, got.length, (i, j) => fits[i]![j] !== null)) {
    if (i !== undefined && j !== undefined) pairs.set(j, i);
  }

  const problems: string[] = [];
  const matched = new Set(pairs.values());
  parts.forEach((p, n) => {
    const at = base.map((s, i) => ({ s, i })).filter(({ s }) => s.part === n);
    const missing = at.filter(({ i }) => !matched.has(i));
    if (missing.length) {
      problems.push(
        `it doesn't do ${missing.length === 1 ? 'this step' : 'these steps'} of '${p.slug}': ` +
        `${missing.slice(0, 5).map(({ s, i }) => `${i - at[0]!.i} ${said(s)}`).join('; ')}${missing.length > 5 ? '; …' : ''}. ` +
        'A flow built from others has all of their steps and only adds its own — or save it without them',
      );
      return;
    }
    // Whole: nothing of its own between a part's first step and its last.
    const where = [...pairs].filter(([, i]) => base[i]!.part === n).map(([j]) => j);
    const inside = got.slice(Math.min(...where), Math.max(...where) + 1).filter((_, k) => !pairs.has(Math.min(...where) + k));
    if (inside.length) {
      problems.push(`it does ${inside.length === 1 ? 'a step' : 'steps'} of its own inside '${p.slug}' (${inside.slice(0, 3).map(said).join('; ')}) — a part is used whole: distill '${p.slug}' finer, so the step goes between two of its pieces`);
    }
  });
  const caught: Record<string, string> = {};
  for (const [j, i] of pairs) {
    for (const [k, v] of Object.entries(fits[i]![j]!)) {
      if (caught[k] !== undefined && caught[k] !== v) problems.push(`{{${k}}} is "${caught[k]}" at one step and "${v}" at another`);
      caught[k] = v;
    }
  }
  const steps = got.map((g, j) => {
    const i = pairs.get(j);
    if (i !== undefined) return { ...base[i]!, ...(g.expectedSig ? { expectedSig: g.expectedSig } : {}) };
    const { id: _theirs, part: _p, ...own } = g;
    return own as Step;
  });
  return { steps, caught, problems };
}

/**
 * Turn a recording of the whole path into a flow built from `slugs`: their
 * steps where it does them, its own between them, and their variables set
 * to what the recording did. Throws, with every problem, if it can't.
 */
export async function alignRecording(rec: RawRecording, slugs: string[], opts: { slug: string; variant?: string }): Promise<{ recording: RawRecording; parts: string[] }> {
  await ensureSchema();
  const { parts, problems } = await loadParts(rec.appSlug, slugs, opts);
  if (problems.length) throw new Error(`not saved:\n- ${problems.join('\n- ')}`);
  const got = rec.events.map(({ seq: _s, ts: _t, ...e }) => e);
  const aligned = alignToParts(parts, got);
  if (aligned.problems.length) throw new Error(`not saved — it isn't built from ${slugs.map((s) => `'${s}'`).join(', ')}:\n- ${aligned.problems.join('\n- ')}`);
  return {
    recording: { ...rec, vars: { ...partsVars(parts), ...aligned.caught }, events: aligned.steps.map((s, i) => ({ ...s, seq: i, ts: i })) },
    parts: parts.map((p) => p.slug),
  };
}

/** The defaults a flow built from `parts` keeps of its own: those its parts don't already give. */
export const ownVars = (vars: Record<string, string> | undefined, parts: Pick<Flow, 'vars'>[], steps: Step[]) => {
  const inherited = partsVars(parts);
  const used = new Set(varsOf(steps));
  const own = Object.fromEntries(Object.entries(vars ?? {}).filter(([k, v]) => used.has(k) && inherited[k] !== v));
  return Object.keys(own).length ? own : undefined;
};

/**
 * Pure: after an edit of a flow built from parts, are its parts' steps all
 * still there, whole, in order, unchanged? An edit may change only its own.
 */
export function copyProblems(before: Step[], after: Step[], names: string[]): string[] {
  const problems: string[] = [];
  const of = (list: Step[]) => list.filter((s) => s.part !== undefined).map((s) => `${s.part}\u0000${stepKey(s)}`);
  if (of(before).join('\n') !== of(after).join('\n') || partOrder(before).join() !== partOrder(after).join()) {
    const touched = before.findIndex((s, i) => s.part !== undefined && (after[i]?.part !== s.part || stepKey(after[i]!) !== stepKey(s)));
    const n = touched >= 0 ? before[touched]!.part! : before.find((s) => s.part !== undefined)?.part ?? 0;
    problems.push(`step ${touched >= 0 ? touched : 0} comes from '${names[n]}', which this flow is built from — change it there, and this flow follows (steps of its own go between its parts, not inside one)`);
  }
  return problems;
}

/**
 * The flow `slug` changed: every flow built from it, and every flow built
 * from those, must be proven again. Nothing is rebuilt — they read it when
 * they run. Returns the flows marked.
 */
export async function markUsersUnproven(app: string, slug: string, seen = new Set<string>()): Promise<string[]> {
  const { flows } = await collections();
  const users = await flows.find({ app, 'parts.flow': slug }, { projection: { slug: 1, variantOf: 1 } }).toArray();
  const marked: string[] = [];
  for (const u of users) {
    if (seen.has(u.slug)) continue;
    seen.add(u.slug);
    await flows.updateOne({ _id: u._id! }, {
      $set: { proven: false, unprovenBecause: `'${slug}', which it is built from, changed — the next passing run proves it`, updatedAt: new Date() },
      $unset: { provenUpTo: '' },
    });
    marked.push(u.slug, ...(await markUsersUnproven(app, u.variantOf ?? u.slug, seen)));
  }
  return marked;
}

/**
 * Flows saved when a flow could extend just one other (`extends`): built from
 * it now, with their own steps before or after it. One whose own steps sit
 * inside it can't be — a part is used whole — so it keeps its steps and stops
 * following that flow, and says so. Once, when a newer version first opens
 * the database.
 */
export async function convertExtends(): Promise<void> {
  const { flows } = await collections();
  type Old = Flow & { extends?: { flow: string; inherited: string[]; vars?: Record<string, string> } };
  for await (const f of (flows.find({ extends: { $exists: true } } as never) as unknown as AsyncIterable<Old>)) {
    const ext = f.extends!;
    const inherited = new Set(ext.inherited);
    const at = f.steps.flatMap((s, i) => (s.id && inherited.has(s.id) ? [i] : []));
    const whole = at.length > 0 && at.length === ext.inherited.length && at.at(-1)! - at[0]! === at.length - 1;
    if (whole) {
      const before = f.steps.slice(0, at[0]);
      const after = f.steps.slice(at.at(-1)! + 1);
      const parts: FlowPart[] = [...(before.length ? [{ steps: before }] : []), { flow: ext.flow }, ...(after.length ? [{ steps: after }] : [])];
      await flows.updateOne({ _id: f._id! }, { $set: { parts, steps: [], ...(ext.vars ? { vars: ext.vars } : {}) }, $unset: { extends: '' } } as never);
    } else {
      await flows.updateOne({ _id: f._id! }, {
        $set: { proven: false, unprovenBecause: `it had steps of its own inside '${ext.flow}', so it no longer follows that flow — save it again from parts (distill '${ext.flow}' finer first) to follow it` },
        $unset: { extends: '' },
      } as never);
    }
  }
}
