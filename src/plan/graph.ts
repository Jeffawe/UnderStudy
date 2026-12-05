/**
 * The graph-shaped questions memory is asked, behind one interface.
 *
 * Memory is stored as documents (any database), but some of what building a
 * flow from parts and recall need is about how they connect:
 *
 *   needsFor  which app states a chain of flows needs that nothing earlier in
 *             it makes true, and which flows make each true
 *             (Flow)-[:REQUIRES]->(State)<-[:ESTABLISHES]-(Flow)
 *   route     the clicks from one page to another, through the page map
 *             (Page)-[:LINKS_TO]->(Page)
 *   gaps      what's missing from memory itself: states nothing makes true,
 *             flows whose pages were never recorded
 *
 * A graph is built once per question from one app's documents (the flows a run on
 * that variant would see, and its pages), asked, and dropped. Apps hold
 * hundreds of documents, so building it is cheap, and it can never disagree
 * with the documents it came from.
 *
 * Relate (plan/relate.ts) answers, in Cypher. The interface is the seam another
 * engine would fill (a plain TypeScript one was removed, see RELATE.md).
 */

import { collections } from '../store/db.js';
import type { Flow, Page } from '../store/types.js';
import { pickVariant } from '../flows/variants.js';
import { mergeLinks } from '../memory/pages.js';
import { relateGraph } from './relate.js';

/** What a graph needs of a flow: never its steps or embedding. */
export type GraphFlow = Pick<Flow, 'slug' | 'requires' | 'establishes' | 'startState' | 'endState'>;
export type GraphPage = Pick<Page, 'sig' | 'links'>;
export interface GraphData { flows: GraphFlow[]; pages: GraphPage[] }

/** A state a flow in the chain needs, that nothing before it makes true. */
export interface Need {
  state: string;
  /** Where in the chain the flow needing it is. */
  at: number;
  neededBy: string;
  /** The flows that make it true. */
  establishedBy: string[];
}

/** One click of a route: on page `from`, the control that leads to page `to`. */
export interface Click { from: string; to: string; role: string; name: string }

/** States by name; flows in memory's order. */
export interface Gaps {
  /** Needed by some flow, made true by none: the user says whether it holds, or a flow is recorded that makes it true. */
  unmadeStates: { state: string; neededBy: string[] }[];
  /** Made true by some flow, needed by none. Not wrong — often a flow's outcome — but a misspelt name looks like this too. */
  unusedStates: { state: string; establishedBy: string[] }[];
  /** No page recorded where it starts or ends (a first step that waits or needs a person, or never proven), so no bridge can be found to or from it. */
  flowsWithoutPages: { slug: string; missing: ('start' | 'end')[] }[];
}

/** The most clicks a route may take. */
export const MAX_HOPS = 4;

export interface Graph {
  /** Unmet states along `chain` (flow slugs, in order), first first. */
  needsFor(chain: string[]): Need[];
  /**
   * The fewest clicks from page `from` to page `to`, at most MAX_HOPS, or
   * undefined. A one-click route may use any link; a longer one only links a
   * run walked: a link nobody checked is not a stepping stone.
   */
  route(from: string, to: string): Click[] | undefined;
  gaps(): Gaps;
}

/** One app's graph, as a run on `variant` would see it. */
export async function loadGraph(app: string, variant?: string): Promise<Graph> {
  return relateGraph(await loadGraphData(app, variant));
}

export async function loadGraphData(app: string, variant?: string): Promise<GraphData> {
  const c = await collections();
  const [flows, pages] = await Promise.all([
    c.flows.find({ app }, { projection: { slug: 1, variant: 1, requires: 1, establishes: 1, startState: 1, endState: 1 } }).toArray(),
    c.pages.find({ app }, { projection: { sig: 1, links: 1 } }).toArray(),
  ]);
  return { flows: pickVariant(flows, variant), pages: pages.map((p) => ({ sig: p.sig, links: mergeLinks(p.links) })) };
}

/** Gaps as lines a person reads (doctor, `understudy graph`); none when there are none. */
export function gapLines(gaps: Gaps): string[] {
  return [
    ...gaps.unmadeStates.map((g) => `state "${g.state}" is needed by ${g.neededBy.join(', ')}, but no flow establishes it — ask whether it holds, or record a flow that makes it true`),
    ...gaps.unusedStates.map((g) => `state "${g.state}" is established by ${g.establishedBy.join(', ')}, and no flow needs it (fine for an outcome; check the spelling otherwise)`),
    ...gaps.flowsWithoutPages.map((g) => `flow ${g.slug} has no recorded ${g.missing.join(' or ')} page, so no bridge is found ${g.missing.length === 2 ? 'to or from' : g.missing[0] === 'start' ? 'to' : 'from'} it`),
  ];
}

/**
 * The gaps that affect one flow: states it needs that nothing establishes,
 * and its own missing pages. States it makes that nothing needs are left out
 * — usually just its outcome.
 */
export function gapsOf(gaps: Gaps, slug: string): Gaps {
  return {
    unmadeStates: gaps.unmadeStates.filter((g) => g.neededBy.includes(slug)).map((g) => ({ ...g, neededBy: [slug] })),
    unusedStates: [],
    flowsWithoutPages: gaps.flowsWithoutPages.filter((g) => g.slug === slug),
  };
}
