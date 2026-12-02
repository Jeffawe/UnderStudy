/**
 * The graph-shaped questions planning asks of memory, behind one interface.
 *
 * Memory is stored as documents (any database), but some of what the planner
 * needs is about how they connect:
 *
 *   needsFor  which app states a chain of flows needs that nothing earlier in
 *             it makes true, and which flows make each true
 *             (Flow)-[:REQUIRES]->(State)<-[:ESTABLISHES]-(Flow)
 *   route     the clicks from one page to another, through the page map
 *             (Page)-[:LINKS_TO]->(Page)
 *   gaps      what's missing from memory itself: states nothing makes true,
 *             flows whose pages were never recorded
 *
 * A graph is built once per plan from one app's documents (the flows a run on
 * that variant would see, and its pages), asked, and dropped. Apps hold
 * hundreds of documents, so building it is cheap, and it can never disagree
 * with the documents it came from.
 *
 * `plainGraph` answers in TypeScript. A Relate graph engine answers the same
 * questions in Cypher (see RELATE.md); both must agree, and test/graph.test.ts
 * runs the same cases against each.
 */

import { collections } from '../store/db.js';
import type { Flow, Page } from '../store/types.js';
import { pickVariant } from '../flows/variants.js';

/** What a graph needs of a flow: never its steps or embedding. */
export type GraphFlow = Pick<Flow, 'slug' | 'title' | 'destructive' | 'requires' | 'establishes' | 'startState' | 'endState'> & { proven?: boolean | undefined };
export type GraphPage = Pick<Page, 'sig' | 'links'>;
export interface GraphData { flows: GraphFlow[]; pages: GraphPage[] }

/** A flow that makes a state true, as a state question shows it. */
export interface Maker { slug: string; title: string; destructive?: true; unproven?: true }

/** A state a flow in the chain needs, that nothing before it makes true. */
export interface Need {
  state: string;
  /** Where in the chain the flow needing it is. */
  at: number;
  neededBy: string;
  establishedBy: Maker[];
}

/** One click of a route: on page `from`, the control that leads to page `to`. */
export interface Click { from: string; to: string; role: string; name: string }

export interface Gaps {
  /** Needed by some flow, made true by none: a plan can only be told it already holds. */
  unmadeStates: { state: string; neededBy: string[] }[];
  /** Made true by some flow, needed by none. Not wrong — often a flow's outcome — but a misspelt name looks like this too. */
  unusedStates: { state: string; establishedBy: string[] }[];
  /** No page recorded where it starts or ends (a first step that waits or needs a person, or never proven), so no seam can be found to or from it. */
  flowsWithoutPages: { slug: string; missing: ('start' | 'end')[] }[];
}

export interface Graph {
  readonly engine: 'plain' | 'relate';
  /** Unmet states along `chain` (flow slugs, in order), first first. `holds`: states the agent said are already true. */
  needsFor(chain: string[], holds: Iterable<string>): Need[];
  /**
   * The fewest clicks from page `from` to page `to`, at most `maxHops`, or
   * undefined. A one-click route may use any link; a longer one only links a
   * run has walked — an agent's answer is trusted for its own seam, not as a
   * stepping stone nobody checked.
   */
  route(from: string, to: string, opts: { maxHops: number }): Click[] | undefined;
  gaps(): Gaps;
}

/** One app's graph, as a run on `variant` would see it. */
export async function loadGraph(app: string, variant?: string): Promise<Graph> {
  return plainGraph(await loadGraphData(app, variant));
}

export async function loadGraphData(app: string, variant?: string): Promise<GraphData> {
  const c = await collections();
  const [flows, pages] = await Promise.all([
    c.flows.find({ app }, { projection: { slug: 1, variant: 1, title: 1, destructive: 1, proven: 1, requires: 1, establishes: 1, startState: 1, endState: 1 } }).toArray(),
    c.pages.find({ app }, { projection: { sig: 1, links: 1 } }).toArray(),
  ]);
  return { flows: pickVariant(flows, variant), pages };
}

const maker = (f: GraphFlow): Maker => ({
  slug: f.slug, title: f.title, ...(f.destructive ? { destructive: true as const } : {}), ...(f.proven === false ? { unproven: true as const } : {}),
});

export function plainGraph(data: GraphData): Graph {
  const bySlug = new Map(data.flows.map((f) => [f.slug, f]));
  const links = new Map(data.pages.map((p) => [p.sig, p.links]));

  return {
    engine: 'plain',

    needsFor(chain, holds) {
      const held = new Set(holds);
      const made = new Set<string>();
      const needs: Need[] = [];
      for (const [at, slug] of chain.entries()) {
        const flow = bySlug.get(slug);
        for (const state of flow?.requires ?? []) {
          if (made.has(state) || held.has(state) || needs.some((n) => n.state === state)) continue;
          needs.push({ state, at, neededBy: slug, establishedBy: data.flows.filter((f) => f.establishes?.includes(state)).map(maker) });
        }
        for (const state of flow?.establishes ?? []) made.add(state);
      }
      return needs;
    },

    route(from, to, { maxHops }) {
      // Breadth first: the first time `to` is reached is by the fewest clicks.
      const cameFrom = new Map<string, Click>();
      let frontier = [from];
      for (let hop = 1; hop <= maxHops && frontier.length; hop++) {
        const next: string[] = [];
        for (const sig of frontier) {
          for (const l of links.get(sig) ?? []) {
            if (l.to === from || cameFrom.has(l.to)) continue;
            const click = { from: sig, to: l.to, role: l.via.role, name: l.via.name };
            if (l.to === to && (hop === 1 || l.source === 'run')) return [...pathTo(cameFrom, sig, from), click];
            if (l.source !== 'run') continue; // only walked links lead further
            cameFrom.set(l.to, click);
            next.push(l.to);
          }
        }
        frontier = next;
      }
      return undefined;
    },

    gaps() {
      const needed = new Map<string, string[]>();
      const made = new Map<string, string[]>();
      for (const f of data.flows) {
        for (const s of f.requires ?? []) needed.set(s, [...(needed.get(s) ?? []), f.slug]);
        for (const s of f.establishes ?? []) made.set(s, [...(made.get(s) ?? []), f.slug]);
      }
      return {
        unmadeStates: [...needed].filter(([s]) => !made.has(s)).map(([state, neededBy]) => ({ state, neededBy })),
        unusedStates: [...made].filter(([s]) => !needed.has(s)).map(([state, establishedBy]) => ({ state, establishedBy })),
        flowsWithoutPages: data.flows
          .map((f) => ({ slug: f.slug, missing: [...(f.startState ? [] : ['start' as const]), ...(f.endState ? [] : ['end' as const])] }))
          .filter((f) => f.missing.length),
      };
    },
  };
}

/** The clicks from `from` to `sig`, following the breadcrumbs back. */
function pathTo(cameFrom: Map<string, Click>, sig: string, from: string): Click[] {
  const path: Click[] = [];
  for (let at = sig; at !== from; ) {
    const c = cameFrom.get(at)!;
    path.unshift(c);
    at = c.from;
  }
  return path;
}
