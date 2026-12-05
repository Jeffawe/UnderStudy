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
 * `plainGraph` answers in TypeScript. A Relate graph engine (plan/relate.ts)
 * answers the same questions in Cypher; both must agree, and
 * test/graph.test.ts runs the same cases against each. UNDERSTUDY_GRAPH picks
 * one (see RELATE.md).
 */

import { collections } from '../store/db.js';
import type { Flow, Page } from '../store/types.js';
import { pickVariant } from '../flows/variants.js';
import { mergeLinks } from '../memory/pages.js';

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

/** States by name; flows in memory's order. */
export interface Gaps {
  /** Needed by some flow, made true by none: the user says whether it holds, or a flow is recorded that makes it true. */
  unmadeStates: { state: string; neededBy: string[] }[];
  /** Made true by some flow, needed by none. Not wrong — often a flow's outcome — but a misspelt name looks like this too. */
  unusedStates: { state: string; establishedBy: string[] }[];
  /** No page recorded where it starts or ends (a first step that waits or needs a person, or never proven), so no bridge can be found to or from it. */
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

export type Engine = Graph['engine'];

/** The engine when UNDERSTUDY_GRAPH doesn't say. `relate` on the relate branch; `plain` on main. */
export const DEFAULT_ENGINE: Engine = 'relate';

/** UNDERSTUDY_GRAPH=relate|plain, else the default. */
export function engineSetting(env = process.env): Engine {
  const raw = env.UNDERSTUDY_GRAPH?.trim().toLowerCase();
  if (!raw) return DEFAULT_ENGINE;
  if (raw === 'relate' || raw === 'plain') return raw;
  throw new Error(`UNDERSTUDY_GRAPH must be "relate" or "plain", not "${env.UNDERSTUDY_GRAPH}"`);
}

/** One app's graph, as a run on `variant` would see it, in the engine the settings choose. */
export async function loadGraph(app: string, variant?: string): Promise<Graph> {
  return makeGraph(await loadGraphData(app, variant));
}

let warned = false;

/**
 * A graph in the chosen engine. Relate is an optional dependency: if it can't
 * load (not installed, or no build for this platform), say so once on stderr
 * and answer with the plain engine — the same answers, without it. Anything
 * else Relate throws is a bug, and is thrown.
 */
export async function makeGraph(data: GraphData, engine = engineSetting()): Promise<Graph> {
  if (engine === 'relate') {
    const relate = await import('./relate.js');
    const why = await relate.loadRelate().then(() => undefined, (e: Error) => e.message.split('\n')[0]);
    if (!why) return relate.relateGraph(data);
    if (!warned) {
      warned = true;
      process.stderr.write(`understudy: the Relate graph engine can't load (${why}) — it uses the plain one. Install @relate/relate, or set UNDERSTUDY_GRAPH=plain.\n`);
    }
  }
  return plainGraph(data);
}

export async function loadGraphData(app: string, variant?: string): Promise<GraphData> {
  const c = await collections();
  const [flows, pages] = await Promise.all([
    c.flows.find({ app }, { projection: { slug: 1, variant: 1, title: 1, destructive: 1, proven: 1, requires: 1, establishes: 1, startState: 1, endState: 1 } }).toArray(),
    c.pages.find({ app }, { projection: { sig: 1, links: 1 } }).toArray(),
  ]);
  return { flows: pickVariant(flows, variant), pages: pages.map((p) => ({ sig: p.sig, links: mergeLinks(p.links) })) };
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
      const byName = (a: [string, unknown], b: [string, unknown]) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
      return {
        unmadeStates: [...needed].filter(([s]) => !made.has(s)).sort(byName).map(([state, neededBy]) => ({ state, neededBy })),
        unusedStates: [...made].filter(([s]) => !needed.has(s)).sort(byName).map(([state, establishedBy]) => ({ state, establishedBy })),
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
