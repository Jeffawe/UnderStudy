/**
 * A flow as it runs: its full list of steps, whatever it is made of.
 *
 * Everything that runs, checks or shows a flow's steps — a run, a replay, a
 * proof, the run's safety check, recall, a session started from a flow,
 * emit, building from parts — reads them through here, never from the stored
 * flow directly. A flow built from parts stores only the recipe
 * (`parts: [{ flow }, { steps }, …]`); this puts the list together, looking
 * each part up for the variant (its copy where it has one), at any depth.
 *
 * Writers are different: an edit, or the pages a run landed on, go to the
 * flow that holds the step — a part's steps in that part, a flow's own steps
 * in its recipe (flows/parts.ts, recipeFrom).
 */

import type { Flow, FlowPart, Step } from '../store/types.js';
import { resolveFlow } from './variants.js';

/** The names of the flows a recipe uses, in order. */
export const partNames = (parts: FlowPart[]) => parts.flatMap((p) => ('flow' in p ? [p.flow] : []));

/**
 * The flow with its full list of steps, for a run with this variant. Each
 * step that comes from a part says which (`part`: 0 for the first flow it is
 * built from, 1 for the next — as `partNames` lists them); its own steps say
 * nothing. `vars`: its parts' defaults (the first part's,
 * where two share a name), then its own.
 */
export async function assemble(flow: Flow, variant?: string, seen: ReadonlySet<string> = new Set()): Promise<Flow> {
  if (!flow.parts) return flow;
  if (seen.has(flow.slug)) throw new Error(`'${flow.slug}' is built on itself`);
  const inside = new Set([...seen, flow.slug]);
  const steps: Step[] = [];
  const vars: Record<string, string> = {};
  let i = -1;
  for (const p of flow.parts) {
    if (!('flow' in p)) {
      steps.push(...p.steps);
      continue;
    }
    i++;
    const stored = await resolveFlow(flow.app, p.flow, variant);
    if (!stored) throw new Error(`'${flow.slug}' is built on '${p.flow}', which no longer exists — save it again from its parts`);
    const part = await assemble(stored, variant, inside);
    for (const { part: _theirs, ...s } of part.steps) steps.push({ ...s, part: i });
    for (const [k, v] of Object.entries(part.vars ?? {})) vars[k] ??= v;
  }
  Object.assign(vars, flow.vars);
  return { ...flow, steps, ...(Object.keys(vars).length ? { vars } : {}) };
}
