/**
 * Variants: a flow's copy for one version of the app — a branch under test, a
 * preview deploy — kept beside the main flow under the same name.
 *
 * Testing a branch used to mean saving its version of a flow over the main
 * one, so the branch's change became everyone's baseline before it merged.
 * Now:
 *
 *   - a variant is its own flow document, `variant: "<name>"`; the main flow
 *     has no `variant` at all
 *   - anything run with a variant uses that variant's copy of a flow where it
 *     has one, and the main flow where it doesn't — a branch that changed the
 *     intake form needs a copy of the intake flow only
 *   - saving with a variant never touches the main flow
 *   - `promote` makes a variant the main flow, once the branch has merged
 *
 * Segments stay main-only: they are shared building blocks, and a branch's
 * copy of one would compete with the real one in every plan.
 */

import type { Filter } from '../store/adapter.js';
import { collections } from '../store/db.js';
import type { Flow, Run, Step } from '../store/types.js';

/** `feature/new-intake`, `pr-412`, `staging`. */
const VARIANT = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/;

/** Throws on a name that can't be a variant; returns it trimmed, or undefined for none. */
export function checkVariant(v: string | undefined): string | undefined {
  if (v === undefined || v.trim() === '') return undefined;
  const t = v.trim();
  if (!VARIANT.test(t)) throw new Error(`variant "${v}" — use letters, digits, . _ / - (a branch name works), up to 80`);
  return t;
}

/** The filter for one flow: the variant's copy, or (no variant) the main one. */
export const flowKey = (app: string, slug: string, variant?: string) =>
  variant ? { app, slug, variant } : { app, slug, variant: { $exists: false as const } };

/** Main flows only — for anything shared across versions (segments, calibration). */
export const MAIN = { variant: { $exists: false as const } };

/**
 * The flow a name means when running with this variant: its copy if it has
 * one, else the main flow.
 */
export async function resolveFlow(app: string, slug: string, variant?: string): Promise<Flow | null> {
  const { flows } = await collections();
  if (variant) {
    const own = await flows.findOne({ app, slug, variant });
    if (own) return own;
  }
  return flows.findOne(flowKey(app, slug));
}

/**
 * Pure: of flows found by a search, the ones this variant sees — its own
 * copies in place of the main flows they copy, and no other variant's.
 */
export function pickVariant<T extends Pick<Flow, 'slug' | 'variant'>>(found: T[], variant?: string): T[] {
  const own = new Set(found.filter((f) => variant && f.variant === variant).map((f) => f.slug));
  return found.filter((f) => (f.variant === undefined ? !own.has(f.slug) : f.variant === variant));
}

/** The filter for runs made with this variant — or with none. */
export const runsOf = (variant?: string): Filter<Run> =>
  variant ? { variant } : { variant: { $exists: false } };

export interface Promoted {
  flow: string;
  variant: string;
  /** There was a main flow, and the variant replaced it. */
  replaced: boolean;
  /** Segments cut from the old main flow, which still hold its old steps. */
  staleSegments: string[];
}

/**
 * Make a variant the main flow: its steps, proof and search entry replace the
 * main flow's (or become it, if there was none), and the variant is gone.
 */
export async function promoteVariant(app: string, slug: string, variant: string): Promise<Promoted> {
  const { flows } = await collections();
  const v = await flows.findOne({ app, slug, variant });
  if (!v) throw new Error(`no variant "${variant}" of '${slug}' for app '${app}'`);
  const main = await flows.findOne(flowKey(app, slug));
  const { _id, variant: _v, ...rest } = v;
  await flows.replaceOne(
    flowKey(app, slug),
    { ...rest, createdAt: main?.createdAt ?? v.createdAt, updatedAt: new Date() },
    { upsert: true },
  );
  await flows.deleteOne({ _id: _id! });
  // Imported here: extend.ts resolves flows through this module.
  await (await import('./extend.js')).refreshExtenders(app, slug);
  const segments = main ? await flows.find({ app, kind: 'segment', 'from.flow': slug, ...MAIN }, { projection: { slug: 1 } }).toArray() : [];
  return { flow: slug, variant, replaced: Boolean(main), staleSegments: segments.map((s) => s.slug) };
}

/** One step, as a line a person can compare: `check radio "Yes"`, `fill textbox "Email" = "a@b.c"`. */
function stepText(s: Step): string {
  const target = s.role && s.name ? `${s.role} ${JSON.stringify(s.name)}` : s.name ? JSON.stringify(s.name) : s.testId ? `[${s.testId}]` : s.css ? `[${s.css}]` : '';
  const what = s.valueRef ? ` = <${s.valueRef}>` : s.value !== undefined ? ` = ${JSON.stringify(s.value)}` : '';
  return `${s.action}${target ? ` ${target}` : ''}${what}`;
}

/**
 * Pure: how a variant's steps differ from the main flow's, one line per
 * change, numbered as in the variant (removed steps as in main). Lined up by
 * longest common run of steps, so an inserted step shows as one insertion,
 * not as every step after it changing.
 */
export function diffFromMain(main: Pick<Flow, 'steps'>, copy: Pick<Flow, 'steps'>, max = 12): string[] {
  const a = main.steps.map(stepText);
  const b = copy.steps.map(stepText);
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { i++; j++; continue; }
    // A step removed and one added in the same place is one step changed.
    if (i < a.length && j < b.length && lcs[i + 1]![j + 1] === lcs[i]![j]) {
      out.push(`step ${j}: ${a[i]} → ${b[j]}`); i++; j++;
    } else if (j < b.length && (i >= a.length || lcs[i]![j + 1]! > lcs[i + 1]![j]!)) {
      out.push(`step ${j} added: ${b[j]}`); j++;
    } else { out.push(`main's step ${i} removed: ${a[i]}`); i++; }
  }
  return out.length > max ? [...out.slice(0, max), `…and ${out.length - max} more`] : out;
}

/** How a variant differs from its main flow, or why there's nothing to compare. */
export async function variantDiff(app: string, slug: string, variant: string): Promise<string[]> {
  const { flows } = await collections();
  const [main, copy] = await Promise.all([flows.findOne(flowKey(app, slug)), flows.findOne({ app, slug, variant })]);
  if (!copy) return [];
  if (!main) return ['no main flow: this exists only on the variant'];
  const diff = diffFromMain(main, copy);
  return diff.length ? diff : ['same steps as the main flow'];
}

/** Delete a variant's copy, so runs with that variant use the main flow again. */
export async function dropVariant(app: string, slug: string, variant: string): Promise<{ flow: string; variant: string; dropped: boolean }> {
  const { flows } = await collections();
  const { deletedCount } = await flows.deleteOne({ app, slug, variant });
  if (!deletedCount) throw new Error(`no variant "${variant}" of '${slug}' for app '${app}'`);
  // That variant's flows that extend this one now extend the main flow.
  await (await import('./extend.js')).refreshExtenders(app, slug);
  return { flow: slug, variant, dropped: true };
}
