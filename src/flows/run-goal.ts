/**
 * Running a goal: find the flow that does it, check it may run, run it.
 *
 *   start(goal) ─▶ which flow? ─▶ safe? ─▶ ready ─▶ runGoal()
 *                  (recall, or     (commits,
 *                   the one named)  sign-in)
 *
 * One goal is one flow. A goal no single flow does is not planned here: the
 * agent builds that flow from the ones memory has (`understudy_save` with
 * `from`), which proves it and keeps it. Understudy calls no model, so it
 * never decides how flows fit together; the agent, which is the model, does.
 *
 * Everything is checked before a browser opens. A run then goes to the end
 * without pausing, except for a step only a person can do, or a failed step
 * handed to a person in a headed browser (onHuman / onStuck).
 */

import { withDefaults } from '../core/vars.js';
import { ObjectId } from 'bson';
import { collections } from '../store/db.js';
import type { Flow, Run } from '../store/types.js';
import { recall, type FlowMatch } from '../memory/recall.js';
import { destructiveControls } from '../memory/notes.js';
import { commitSteps } from './destructive.js';
import { checkVariant, resolveFlow } from './variants.js';
import { assemble } from './assemble.js';
import type { ExecuteOptions } from './execute.js';
import { checkBaseUrl, runFlow } from './save.js';
import { defined } from '../core/defined.js';

export interface RunRequest {
  app: string;
  goal: string;
  /** Run this flow, skipping the match: for a goal recall was unsure about. */
  flow?: string;
  dryRun?: boolean;
  allowPurchases?: boolean;
  /**
   * A flow that commits something real runs up to its first commit step, whose
   * control is checked and never pressed — the whole form, without the booking.
   */
  stopBeforeCommit?: boolean;
  /** Use this variant's copy of the flow, where it has one (flows/variants.ts). */
  variant?: string;
  /** Run the app at this address — a branch's preview deploy — instead of the one the flow was saved on. */
  baseUrl?: string;
}

export type RunState =
  | { status: 'blocked'; runId: string; why: string; detail?: unknown }
  | {
      status: 'planned'; runId: string; flow: string; dryRun: boolean;
      /** App states the flow needs: true already for this account, or made true by another flow first. */
      requires?: string[];
    };

/** The closest flows, for a goal that didn't clearly match one. */
const closest = (flows: FlowMatch[]) => flows.slice(0, 3).map((f) => ({ slug: f.slug, title: f.title, score: Number(f.score.toFixed(3)) }));

export async function start(req: RunRequest): Promise<RunState> {
  const { runs } = await collections();
  const variant = checkVariant(req.variant);
  checkBaseUrl(req.baseUrl);
  const run: Run = {
    app: req.app, goal: req.goal, mode: 'run', status: 'planned', ...(variant ? { variant } : {}), plan: [], steps: [], sigSequence: [],
    events: [], findings: [], durationMs: 0, startedAt: new Date(),
    planning: {
      ...(req.dryRun ? { dryRun: true } : {}),
      ...(req.allowPurchases ? { allowPurchases: true } : {}),
      ...(req.stopBeforeCommit ? { stopBeforeCommit: true } : {}),
      ...(req.baseUrl ? { baseUrl: req.baseUrl } : {}),
    },
  };
  const { insertedId } = await runs.insertOne(run);
  return choose({ ...run, _id: insertedId }, req.flow);
}

async function block(run: Run, why: string, detail?: unknown): Promise<RunState> {
  const { runs } = await collections();
  await runs.updateOne({ _id: run._id! }, { $set: { status: 'blocked', blockedBecause: why, endedAt: new Date() } });
  return { status: 'blocked', runId: run._id!.toHexString(), why, ...(detail ? { detail } : {}) };
}

/** The flow for the goal, and whether it may run. */
async function choose(run: Run, named?: string): Promise<RunState> {
  const { flows } = await collections();
  if (!(await flows.countDocuments({ app: run.app }, { limit: 1 }))) {
    return block(run, `"${run.app}" has no saved flows yet — record one (understudy_session do:record, then understudy_save), or drive it yourself and save the script (understudy_save with code)`);
  }

  let flow: Flow | null;
  if (named) {
    flow = await resolveFlow(run.app, named, run.variant);
    if (!flow) return block(run, `no flow '${named}' for app '${run.app}'`);
  } else {
    // Only a KNOWN match runs: a near miss runs the wrong test, confidently.
    const r = await recall(run.app, run.goal, run.variant ? { variant: run.variant } : {});
    if (r.verdict !== 'known' || !r.best) {
      return block(
        run,
        `no flow clearly does "${run.goal}" (${r.why}) — run one of the closest by name, or build one from the flows memory has (save with from)`,
        { closest: closest(r.flows) },
      );
    }
    flow = await resolveFlow(run.app, r.best.slug, run.variant);
    if (!flow) return block(run, `'${r.best.slug}' no longer exists`);
  }
  try { flow = await assemble(flow, run.variant); } catch (e) { return block(run, (e as Error).message); }

  // Safety: refuse anything that commits something real, unless allowed —
  // or unless the run stops before it (see runGoal).
  const planning = run.planning ?? {};
  if (!planning.allowPurchases && !planning.stopBeforeCommit) {
    if (flow.destructive) return block(run, `${flow.slug} is destructive (${flow.destructiveBecause}) — stop before the commit to run everything up to it, or allow purchases to run it`);
    // Not marked destructive, but a fact says one of its controls commits something.
    const [hit] = commitSteps(withDefaults(flow.steps, flow.vars), await destructiveControls(run.app));
    if (hit) return block(run, `${flow.slug} step ${hit.index}: ${hit.reason} — stop before the commit, or allow purchases`);
  }

  // It must be able to start from a cold browser (or a saved session).
  if (flow.preconditions.includes('authenticated') && !flow.requiresSession) {
    return block(run, `${flow.slug} needs a signed-in browser — build a flow that logs in first and then does it (save with from)`);
  }

  const { runs } = await collections();
  await runs.updateOne({ _id: run._id! }, { $set: { plan: [flow.slug] } });
  return {
    status: 'planned', runId: run._id!.toHexString(), flow: flow.slug, dryRun: Boolean(planning.dryRun),
    ...(flow.requires?.length ? { requires: flow.requires } : {}),
  };
}

/** Run a run that's ready: its flow, with lessons, the outcome on the same run document. */
export async function runGoal(runId: string, opts: Pick<ExecuteOptions, 'values' | 'headed' | 'onHuman' | 'onStuck'> = {}) {
  const { runs } = await collections();
  const run = await runs.findOne({ _id: new ObjectId(runId) });
  if (!run || run.status !== 'planned' || !run.plan.length) throw new Error(`run ${runId} isn't ready to run (it is ${run?.status ?? 'missing'})`);
  const flow = await resolveFlow(run.app, run.plan[0]!, run.variant);
  if (!flow) throw new Error(`'${run.plan[0]}' no longer exists`);
  const p = run.planning ?? {};
  const out = await runFlow(flow, defined({
    ...opts, variant: run.variant, baseUrl: p.baseUrl, allowPurchases: p.allowPurchases,
    stop: p.stopBeforeCommit && !p.allowPurchases ? 'commit' as const : undefined,
    run: { id: run._id!, goal: run.goal },
  }));
  return { executed: out, recorded: out.run, flow: flow.slug, nowProven: out.newlyProven ? [flow.slug] : [], ...(out.commit ? { commit: out.commit } : {}) };
}
