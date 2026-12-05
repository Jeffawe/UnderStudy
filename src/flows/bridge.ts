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
 *   2. the page map       a run once clicked something on this page that led
 *                         to that one — click it again
 *   3. navigate           same site, plain address (no ids in it) — go there
 *
 * A bridge becomes a step of the flow's own, and the save proves it by
 * replaying the whole flow; a step the agent writes between two parts is
 * saved the same way, and walked by every run after.
 */

import { collections } from '../store/db.js';
import { pageOf } from '../core/sig.js';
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

export async function findBridge(app: string, from: Flow, to: Flow): Promise<Bridge> {
  const first = to.steps[0];

  // 1. No bridge needed.
  if (first?.action === 'goto') return { found: true, steps: [], how: `${to.slug} opens its own page` };
  const end = from.endState;
  const start = to.startState;
  if (end && start && end === start) return { found: true, steps: [], how: `${from.slug} ends where ${to.slug} starts` };

  // 2. The page map knows a control on this page that leads there.
  const { pages } = await collections();
  const here = end ? await pages.findOne({ app, sig: end }) : null;
  const link = start ? here?.links.find((l) => l.to === start) : undefined;
  const lastUrl = from.steps.at(-1)?.url ?? from.startUrl;
  if (link) {
    return {
      found: true,
      steps: [{ action: 'click', role: link.via.role, name: link.via.name, url: lastUrl, resolution: 'synthesized' }],
      how: `the page map: "${link.via.name}" leads from ${pageOf(end!)} to ${pageOf(start!)}`,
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

  return {
    found: false,
    evidence: {
      from: { slug: from.slug, ...(end ? { endsOn: pageOf(end) } : {}) },
      to: { slug: to.slug, ...(start ? { startsOn: pageOf(start) } : {}), ...(first?.url ? { firstUrl: first.url } : {}) },
      knownLinksFromHere: here?.links ?? [],
    },
  };
}
