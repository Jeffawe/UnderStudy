/**
 * Keeping segments with the steps they were cut from when their flow's steps
 * change — an edit, or a flow that extends another being rebuilt.
 *
 * A segment holds a copy of steps [start, end) of its flow. After a change it
 * holds the same steps wherever they are now; a step added INSIDE that range
 * joins it, and then the segment must be proven again like its flow.
 * Segments are cut from main flows only, so a variant's change moves none.
 */

import type { Flow, Step } from '../store/types.js';
import { collections } from '../store/db.js';
import { stepKey } from '../core/step-ids.js';
import { MAIN } from './variants.js';

/**
 * `steps` is the flow now; `origin[j]` is the index its j-th step had before
 * (undefined: new). Returns the segments that changed.
 */
export async function moveSegments(flow: Pick<Flow, 'app' | 'slug' | 'variant'>, steps: Step[], origin: (number | undefined)[], why: string): Promise<string[]> {
  if (flow.variant) return [];
  const { flows } = await collections();
  const segments = await flows.find({ app: flow.app, kind: 'segment', 'from.flow': flow.slug, ...MAIN }).toArray();
  const now = new Date();
  const moved: string[] = [];
  for (const seg of segments) {
    const [start, end] = seg.from!.steps;
    const inside = origin.flatMap((o, j) => (o !== undefined && o >= start && o < end ? [j] : []));
    const from = inside.length ? inside[0]! : origin.filter((o) => o !== undefined && o < start).length;
    const to = inside.length ? inside.at(-1)! + 1 : from;
    const segSteps = steps.slice(from, to);
    const changed = segSteps.length !== seg.steps.length || segSteps.some((x, i) => stepKey(x) !== stepKey(seg.steps[i]!));
    if (!changed && from === start && to === end) continue;
    await flows.updateOne({ _id: seg._id! }, {
      $set: {
        'from.steps': [from, to], steps: segSteps, updatedAt: now,
        ...(changed ? { proven: false, unprovenBecause: why } : {}),
      },
    });
    moved.push(seg.slug);
  }
  return moved;
}

/** Pure: where each of `after`'s steps was in `before`, matched by id. */
export const originById = (before: Step[], after: Step[]): (number | undefined)[] => {
  const at = new Map(before.flatMap((s, i) => (s.id ? [[s.id, i] as const] : [])));
  return after.map((s) => (s.id ? at.get(s.id) : undefined));
};
