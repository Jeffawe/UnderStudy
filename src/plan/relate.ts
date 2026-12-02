/**
 * The planning graph in Relate (relatedb.ai): an embedded graph database, run
 * in this process. The same questions as `plainGraph` (plan/graph.ts), asked
 * in Cypher over a graph built from one app's documents:
 *
 *   (:Flow {slug, title, destructive, proven, i})
 *   (:Flow)-[:REQUIRES {i}]->(:State {name})<-[:ESTABLISHES]-(:Flow)
 *   (:Flow)-[:STARTS_ON]->(:Page {sig})<-[:ENDS_ON]-(:Flow)
 *   (:Page)-[:LINKS_TO {role, name, source, i}]->(:Page)
 *
 * `i` keeps memory's order, so both engines give the same answer in the same
 * order. The graph lives in memory unless `path` names a file (`.rl`), which
 * is a copy to open and inspect — documents stay the memory.
 *
 * `@relate/relate` is an optional dependency: loading it may fail, and the
 * caller then uses `plainGraph`.
 */

import type { Click, Gaps, Graph, GraphData, Maker, Need } from './graph.js';

type Relate = typeof import('@relate/relate');
let relate: Promise<Relate> | undefined;

/** The Relate library, or a rejection naming why it can't load. */
export const loadRelate = () => (relate ??= import('@relate/relate').then((m) => ((m as { default?: Relate }).default ?? m) as Relate));

export async function relateGraph(data: GraphData, opts: { path?: string } = {}): Promise<Graph> {
  const { Database } = await loadRelate();
  const conn = Database.open(opts.path ?? ':memory:').connect();
  const run = (cypher: string, params: Record<string, unknown> = {}) => conn.query(cypher, params as never).rows;

  if (opts.path) run('MATCH (n) DETACH DELETE n'); // a copy: rebuilt whole every time
  build(run, data);

  return {
    engine: 'relate',

    needsFor(chain, holds) {
      // Per flow in the chain, each state it requires that no flow before it
      // establishes; first by chain position, then by the flow's own order.
      const rows = run(`
        UNWIND range(0, size($chain) - 1) AS at
        MATCH (f:Flow {slug: $chain[at]})-[r:REQUIRES]->(s:State)
        WHERE NOT s.name IN $holds
          AND NOT EXISTS { MATCH (e:Flow)-[:ESTABLISHES]->(s) WHERE e.slug IN $chain[0..at] }
        WITH s, at, r.i AS k, f.slug AS neededBy ORDER BY at, k
        WITH s, collect({at: at, k: k, neededBy: neededBy})[0] AS first
        OPTIONAL MATCH (m:Flow)-[:ESTABLISHES]->(s)
        WITH s, first, m ORDER BY m.i
        RETURN s.name AS state, first.at AS at, first.k AS k, first.neededBy AS neededBy,
               collect(m {.slug, .title, .destructive, .proven}) AS makers
        ORDER BY at, k`, { chain, holds: [...holds] });
      return rows.map((r): Need => ({
        state: r.state as string, at: Number(r.at), neededBy: r.neededBy as string,
        establishedBy: (r.makers as { slug: string; title: string; destructive: boolean; proven: boolean }[]).map((m): Maker => ({
          slug: m.slug, title: m.title, ...(m.destructive ? { destructive: true as const } : {}), ...(m.proven ? {} : { unproven: true as const }),
        })),
      }));
    },

    route(from, to, { maxHops }) {
      if (from === to || maxHops < 1) return undefined;
      // One click: any link straight there.
      const [direct] = run(`
        MATCH (a:Page {sig: $from})-[r:LINKS_TO]->(b:Page {sig: $to})
        RETURN {from: a.sig, to: b.sig, role: r.role, name: r.name} AS click ORDER BY r.i LIMIT 1`, { from, to });
      if (direct) return [direct.click as Click];
      if (maxHops < 2) return undefined;
      // Longer: the fewest clicks through links a run walked. The filter sits
      // inside the pattern, so the search never follows any other link.
      const [walked] = run(`
        MATCH p = ALL SHORTEST (:Page {sig: $from}) (()-[r:LINKS_TO WHERE r.source = 'run']->()){2,${Math.floor(maxHops)}} (:Page {sig: $to})
        RETURN [x IN relationships(p) | {from: startNode(x).sig, to: endNode(x).sig, role: x.role, name: x.name}] AS clicks
        ORDER BY [x IN relationships(p) | x.i] LIMIT 1`, { from, to });
      return walked ? (walked.clicks as Click[]) : undefined;
    },

    gaps(): Gaps {
      const unmade = run(`
        MATCH (f:Flow)-[:REQUIRES]->(s:State) WHERE NOT EXISTS { (:Flow)-[:ESTABLISHES]->(s) }
        WITH s, f ORDER BY f.i
        RETURN s.name AS state, collect(f.slug) AS flows ORDER BY state`);
      const unused = run(`
        MATCH (f:Flow)-[:ESTABLISHES]->(s:State) WHERE NOT EXISTS { (:Flow)-[:REQUIRES]->(s) }
        WITH s, f ORDER BY f.i
        RETURN s.name AS state, collect(f.slug) AS flows ORDER BY state`);
      const pageless = run(`
        MATCH (f:Flow)
        WITH f, EXISTS { (f)-[:STARTS_ON]->() } AS starts, EXISTS { (f)-[:ENDS_ON]->() } AS ends
        WHERE NOT starts OR NOT ends
        RETURN f.slug AS slug, starts, ends ORDER BY f.i`);
      return {
        unmadeStates: unmade.map((r) => ({ state: r.state as string, neededBy: r.flows as string[] })),
        unusedStates: unused.map((r) => ({ state: r.state as string, establishedBy: r.flows as string[] })),
        flowsWithoutPages: pageless.map((r) => ({
          slug: r.slug as string, missing: [...(r.starts ? [] : ['start' as const]), ...(r.ends ? [] : ['end' as const])],
        })),
      };
    },
  };
}

/** Documents → nodes and edges. Every list carries its index as `i`, so order survives. */
function build(run: (cypher: string, params?: Record<string, unknown>) => unknown, data: GraphData): void {
  const flows = data.flows.map((f, i) => ({
    i, slug: f.slug, title: f.title, destructive: Boolean(f.destructive), proven: f.proven !== false,
    requires: f.requires ?? [], establishes: f.establishes ?? [], startState: f.startState ?? null, endState: f.endState ?? null,
  }));
  const links = data.pages.flatMap((p) => p.links.map((l) => ({ from: p.sig, to: l.to, role: l.via.role, name: l.via.name, source: l.source ?? null })));

  run(`UNWIND $flows AS f CREATE (:Flow {i: f.i, slug: f.slug, title: f.title, destructive: f.destructive, proven: f.proven})`, { flows });
  run(`
    UNWIND $flows AS f MATCH (fl:Flow {i: f.i})
    UNWIND range(0, size(f.requires) - 1) AS k
    MERGE (s:State {name: f.requires[k]}) CREATE (fl)-[:REQUIRES {i: k}]->(s)`, { flows });
  run(`
    UNWIND $flows AS f MATCH (fl:Flow {i: f.i})
    UNWIND f.establishes AS name
    MERGE (s:State {name: name}) CREATE (fl)-[:ESTABLISHES]->(s)`, { flows });
  run(`UNWIND $sigs AS sig MERGE (:Page {sig: sig})`, { sigs: data.pages.map((p) => p.sig) });
  run(`
    UNWIND range(0, size($links) - 1) AS i WITH i, $links[i] AS l
    MERGE (a:Page {sig: l.from}) MERGE (b:Page {sig: l.to})
    CREATE (a)-[:LINKS_TO {i: i, role: l.role, name: l.name, source: l.source}]->(b)`, { links });
  run(`
    UNWIND $flows AS f MATCH (fl:Flow {i: f.i}) WHERE f.startState IS NOT NULL
    MERGE (p:Page {sig: f.startState}) CREATE (fl)-[:STARTS_ON]->(p)`, { flows });
  run(`
    UNWIND $flows AS f MATCH (fl:Flow {i: f.i}) WHERE f.endState IS NOT NULL
    MERGE (p:Page {sig: f.endState}) CREATE (fl)-[:ENDS_ON]->(p)`, { flows });
}
