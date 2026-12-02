# Relate graph engine

Branch `relate`, for the Relate by Neo4j hackathon (due 2026-12-11): the
graph-shaped parts of planning answered by a graph.

## Decided 2026-12-02

- **Relate is an engine, not a store.** Documents stay in whatever database is
  used. Per plan, the flows the run would see (`pickVariant`) and their pages
  are loaded into an in-memory Relate graph and queried. `graph.rl` is only an
  export to inspect. Reason: a `.rl` file allows one process at a time (even
  readers), and the CLI and MCP server share memory.
- **Optional, behind a `Graph` interface** (`needsFor`, `route`, `gaps`), with a
  plain-TypeScript implementation that is today's behaviour and the test
  oracle. On by default on `relate`, off on `main`. `@relate/relate`
  (Apache-2.0, ~24 MB native) installs like the other drivers.
- **v1 graph:** Flow, State, Page, Finding, Run nodes; REQUIRES, ESTABLISHES,
  CUT_FROM, EXTENDS, STARTS_ON/ENDS_ON, LINKS_TO {role, name, source, seen},
  PLANNED, RAISED. No Step nodes until a question needs them. `authenticated`
  stays a precondition, not a State.
- **Page links get `source`** (`run` | `agent`); links saved before that have
  none and are left out of trusted routes. Writers only add (`$addToSet`, since
  the update language can't change one array element on every database), so
  a link may be stored once per source; `mergeLinks` keeps the strongest. No
  `seen` count: nothing read it, and counting needs an in-place update.
- **`gaps()`** (states nobody establishes, states nobody needs, flows without
  page states) shows in `understudy doctor` and in recall.
- **Why not the headline: multi-hop seams.** On the user's memory (2 apps, 140
  flow pairs) 86% need no bridge, and the 20 that ask all involve a flow with
  no page state, so no route exists to find. Gaps and state chains lead.
  Found doing it: `member-has-active-bundle` is required by two flows and
  established by none.

## Built

1. `Graph` interface and `plainGraph` (`src/plan/graph.ts`); planner states
   and seams ask it.
2. Relate engine (`src/plan/relate.ts`), passing the same cases plus a
   randomized cross-check against `plainGraph` (`test/graph.test.ts`).
3. `UNDERSTUDY_GRAPH=relate|plain` (default `relate` here; set
   `DEFAULT_ENGINE` to `plain` on main), falling back to plain when Relate
   can't load. `understudy graph <app> --out <file.rl>` exports the graph and
   prints gaps. The full suite passes on both engines.

4. Page links record `source`: runs `run`, seam answers `agent`, merged on
   read (`src/memory/pages.ts` `mergeLinks`).

5. Gaps in recall (`gaps`, with steps only: the planner's own recall skips
   building a graph) and in `understudy doctor`.

## Next

6. Demo app and data; README in the hackathon template; separate repo.
