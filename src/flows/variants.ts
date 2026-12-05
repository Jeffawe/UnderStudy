/**
 * Variants: a flow's copy for one version of the app — a branch under test, a
 * preview deploy — kept beside the main flow.
 *
 * A copy is an ordinary flow with its own name, `<flow>@<variant>`
 * (`check-out@pr-7`), that says what it copies (`variantOf`) and for which
 * version (`variant`). Being its own flow, it has its own history, drift and
 * edits, and saving it never touches the main flow. Only two things look
 * past the name:
 *
 *   - resolving a flow for a variant: its copy where it has one, else the
 *     main flow — a branch that changed the intake form needs a copy of the
 *     intake flow only, and a flow built on it picks the copy up
 *   - recall, which shows a variant's copy in place of the main flow it
 *     copies, and no other variant's
 *
 * `promote` makes a copy the main flow once the branch has merged; `drop`
 * deletes it. Segments stay main-only: they are shared building blocks.
 */

import { collections } from '../store/db.js';
import type { Filter } from '../store/adapter.js';
import type { Flow, Run, Step } from '../store/types.js';
import { align } from '../core/align.js';

/** `feature/new-intake`, `pr-412`, `staging`. */
const VARIANT = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/;

/** Throws on a name that can't be a variant; returns it trimmed, or undefined for none. */
export function checkVariant(v: string | undefined): string | undefined {
  if (v === undefined || v.trim() === '') return undefined;
  const t = v.trim();
  if (!VARIANT.test(t)) throw new Error(`variant "${v}" — use letters, digits, . _ / - (a branch name works), up to 80`);
  return t;
}

/** The name of a flow's copy for a variant: `check-out@pr-7` (given either name). */
export const copyName = (slug: string, variant: string) => `${mainName(slug, variant)}@${variant}`;

/** The flow a copy copies: `check-out@pr-7` → `check-out` (a main flow's name is its own). */
export const mainName = (slug: string, variant: string) => (slug.endsWith(`@${variant}`) ? slug.slice(0, -(variant.length + 1)) : slug);

/**
 * The filter for one flow by name — the variant's copy, with a variant. It
 * names every field of the unique key (a copy's variant is in its name), so
 * the SQL stores read the one row instead of the app's flows.
 */
export function flowKey(app: string, slug: string, variant?: string) {
  const name = variant ? copyName(slug, variant) : slug;
  const at = name.indexOf('@');
  return at > 0 ? { app, slug: name, variant: name.slice(at + 1) } : { app, slug: name, variant: { $exists: false as const } };
}

/** Main flows only — for anything shared across versions (segments, calibration). */
export const MAIN = { variant: { $exists: false as const } };

/**
 * The flow a name means when running with this variant: its copy if it has
 * one, else the main flow.
 */
export async function resolveFlow(app: string, slug: string, variant?: string): Promise<Flow | null> {
  const { flows } = await collections();
  if (variant && !slug.endsWith(`@${variant}`)) {
    const own = await flows.findOne(flowKey(app, slug, variant));
    if (own) return own;
  }
  return flows.findOne(flowKey(app, slug));
}

/**
 * Pure: of flows found by a search, the ones this variant sees — its own
 * copies in place of the main flows they copy, and no other variant's.
 */
export function pickVariant<T extends Pick<Flow, 'slug' | 'variant' | 'variantOf'>>(found: T[], variant?: string): T[] {
  const own = new Set(found.filter((f) => variant && f.variant === variant).map((f) => f.variantOf));
  return found.filter((f) => (f.variant === undefined ? !own.has(f.slug) : f.variant === variant));
}

/**
 * The filter for runs made with this variant — or with none. A run on a
 * branch that used the main flow (no copy there) is still that branch's run,
 * and stays out of the main flow's history: a preview isn't production.
 */
export const runsOf = (variant?: string): Filter<Run> =>
  variant ? { variant } : { variant: { $exists: false } };

/**
 * Copies saved before a copy had its own name shared the main flow's: give
 * each its `<flow>@<variant>` name, and its runs the same. Once, when a newer
 * version first opens the database.
 */
export async function nameOldCopies(): Promise<void> {
  const { flows, runs } = await collections();
  for await (const f of flows.find({ variant: { $exists: true }, variantOf: { $exists: false } }, { projection: { slug: 1, variant: 1 } })) {
    const name = copyName(f.slug, f.variant!);
    await flows.updateOne({ _id: f._id! }, { $set: { slug: name, variantOf: f.slug } });
    for await (const r of runs.find({ variant: f.variant!, plan: f.slug }, { projection: { plan: 1 } })) {
      await runs.updateOne({ _id: r._id! }, { $set: { plan: r.plan.map((p) => (p === f.slug ? name : p)) } });
    }
  }
}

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
export async function promoteVariant(app: string, named: string, variant: string): Promise<Promoted> {
  const slug = mainName(named, variant);
  const { flows } = await collections();
  const v = await flows.findOne(flowKey(app, slug, variant));
  if (!v) throw new Error(`no variant "${variant}" of '${slug}' for app '${app}'`);
  const main = await flows.findOne(flowKey(app, slug));
  const { _id, variant: _v, variantOf: _of, ...rest } = v;
  await flows.replaceOne(
    flowKey(app, slug),
    { ...rest, slug, createdAt: main?.createdAt ?? v.createdAt, updatedAt: new Date() },
    { upsert: true },
  );
  await flows.deleteOne({ _id: _id! });
  // Imported here: extend.ts resolves flows through this module.
  await (await import('./parts.js')).markUsersUnproven(app, slug);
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
  const pairs = align(a.length, b.length, (i, j) => a[i] === b[j]);
  const out: string[] = [];
  for (let k = 0; k < pairs.length; k++) {
    const { i, j } = pairs[k]!;
    const next = pairs[k + 1];
    if (i !== undefined && j !== undefined) continue;
    // A step removed and one added in the same place is one step changed.
    if (i !== undefined && next?.i === undefined && next?.j !== undefined) {
      out.push(`step ${next.j}: ${a[i]} → ${b[next.j]}`);
      k++;
    } else if (j !== undefined) out.push(`step ${j} added: ${b[j]}`);
    else out.push(`main's step ${i} removed: ${a[i!]}`);
  }
  return out.length > max ? [...out.slice(0, max), `…and ${out.length - max} more`] : out;
}

/** How a variant differs from its main flow, or why there's nothing to compare. */
export async function variantDiff(app: string, named: string, variant: string, copyRead?: Flow): Promise<string[]> {
  const slug = mainName(named, variant);
  const { flows } = await collections();
  const [main, copy] = await Promise.all([flows.findOne(flowKey(app, slug)), copyRead ?? flows.findOne(flowKey(app, slug, variant))]);
  if (!copy) return [];
  if (!main) return ['no main flow: this exists only on the variant'];
  const diff = diffFromMain(main, copy);
  return diff.length ? diff : ['same steps as the main flow'];
}

/** Delete a variant's copy, so runs with that variant use the main flow again. */
export async function dropVariant(app: string, named: string, variant: string): Promise<{ flow: string; variant: string; dropped: boolean }> {
  const slug = mainName(named, variant);
  const { flows } = await collections();
  const { deletedCount } = await flows.deleteOne(flowKey(app, slug, variant));
  if (!deletedCount) throw new Error(`no variant "${variant}" of '${slug}' for app '${app}'`);
  // That variant's flows that extend this one now extend the main flow.
  await (await import('./parts.js')).markUsersUnproven(app, slug);
  return { flow: slug, variant, dropped: true };
}
