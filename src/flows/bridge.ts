/**
 * Bridges: how to get from where one part of a flow ends to where the next
 * begins (flows/parts.ts).
 *
 * Two parts often came from different recordings, so no recording ever went
 * from one to the other. Three ways across, tried in order, cheapest first —
 * and if none works, the save says so and names what it knows, rather than
 * guessing:
 *
 *   1. no bridge needed   the next part opens its own page, or the last one
 *                         already ends exactly where the next starts
 *   2. the page map       runs once clicked their way from this page to that
 *                         one — click the same again (plan/graph.ts `route`:
 *                         one click by any link, up to four by links a run
 *                         walked)
 *   3. navigate           same site, plain address (no ids in it) — go there
 *
 * A bridge becomes a step of the flow's own, and the save proves it by
 * replaying the whole flow; a step the agent writes between two parts is
 * saved the same way, and walked by every run after.
 */

import { collections } from '../store/db.js';
import { pageOf } from '../core/sig.js';
import { loadGraph, type Graph } from '../plan/graph.js';
import type { Flow, Step } from '../store/types.js';

export type Bridge =
  | { found: true; steps: Step[]; how: string }
  | { found: false; evidence: BridgeEvidence };

/** What the save says when it found no way across, so the agent doesn't have to go digging. */
export interface BridgeEvidence {
  from: { slug: string; endsOn?: string };
  to: { slug: string; startsOn?: string; firstUrl?: string };
  /** Every known way out of the page `from` ends on. Empty = the page map has never left it. */
  knownLinksFromHere: { to: string; via: { role: string; name: string } }[];
}

/** `graph`: the app's, unless given (tests). */
export async function findBridge(app: string, from: Flow, to: Flow, graph?: Graph): Promise<Bridge> {
  const first = to.steps[0];

  // 1. No bridge needed.
  if (first?.action === 'goto') return { found: true, steps: [], how: `${to.slug} opens its own page` };
  const end = from.endState;
  const start = to.startState;
  if (end && start && end === start) return { found: true, steps: [], how: `${from.slug} ends where ${to.slug} starts` };

  // 2. The page map knows the clicks from this page to that one.
  const route = end && start ? (graph ?? await loadGraph(app, from.variant)).route(end, start, { maxHops: 4 }) : undefined;
  const lastUrl = from.steps.at(-1)?.url ?? from.startUrl;
  if (route?.length) {
    const origin = new URL(lastUrl).origin;
    return {
      found: true,
      // Each click on the page it is made on: the first where the last part ended.
      steps: route.map((c, i) => ({ action: 'click', role: c.role, name: c.name, url: i ? origin + pageOf(c.from) : lastUrl, resolution: 'synthesized' })),
      how: route.length === 1
        ? `the page map: "${route[0]!.name}" leads from ${pageOf(end!)} to ${pageOf(start!)}`
        : `the page map: ${route.map((c) => `"${c.name}"`).join(' → ')} leads from ${pageOf(end!)} to ${pageOf(start!)}, each click walked by a run`,
    };
  }

  // 3. Same site, and the start page has a plain address: go straight there.
  const target = start ? pageOf(start) : undefined;
  if (target && !target.includes(':') && first?.url) {
    const origin = new URL(lastUrl).origin;
    if (new URL(first.url).origin === origin) {
      const url = origin + target;
      return { found: true, steps: [{ action: 'goto', value: url, url, resolution: 'synthesized' }], how: `navigate to ${target}` };
    }
  }

  const here = end ? await (await collections()).pages.findOne({ app, sig: end }) : null;
  return {
    found: false,
    evidence: {
      from: { slug: from.slug, ...(end ? { endsOn: pageOf(end) } : {}) },
      to: { slug: to.slug, ...(start ? { startsOn: pageOf(start) } : {}), ...(first?.url ? { firstUrl: first.url } : {}) },
      knownLinksFromHere: here?.links ?? [],
    },
  };
}
