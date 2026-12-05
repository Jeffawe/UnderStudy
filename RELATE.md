# Relate graph engine

Branch `relate`, for the Relate by Neo4j hackathon (due 2026-12-11): the
graph-shaped questions about memory answered by a graph.

## Decided 2026-12-02

- **Relate is an engine, not a store.** Documents stay in whatever database is
  used. Per question, the flows the run would see (`pickVariant`) and their pages
  are loaded into an in-memory Relate graph and queried. `graph.rl` is only an
  export to inspect. Reason: a `.rl` file allows one process at a time (even
  readers), and the CLI and MCP server share memory.
- **Behind a `Graph` interface** (`needsFor`, `route`, `gaps`) so another
  engine could answer too. `@relate/relate` (Apache-2.0, ~24 MB native) is a
  dependency. (First decided as optional, with a plain-TypeScript engine as
  oracle and fallback; removed 2026-12-05, below.)
- **v1 graph:** Flow, State, Page, Finding, Run nodes; REQUIRES, ESTABLISHES,
  CUT_FROM, BUILT_FROM {at}, STARTS_ON/ENDS_ON, LINKS_TO {role, name, source},
  RAN, RAISED. No Step nodes until a question needs them. `authenticated`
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

## Also a store (decided 2026-12-03)

The user wanted Relate as a database option too: `UNDERSTUDY_DB=relate:<file.rl>`
(`src/store/relatedb.ts`, `src/store/relate-sync.ts`). The one-process lock is
handled inside the adapter, so nothing else changes and other databases don't
have it:
- **Working copy**: a SQLite file per `.rl` (`~/.understudy/relate/<hash>.db`)
  that every process reads and writes. Writes are counted in its own
  `relate_sync` collection.
- **Flush**: 1.5 s after the last write, and on close, a child process builds a
  new `.rl` beside the old (its name must end in `.rl`, or Relate makes a
  directory store) and renames it over: every document as a node with its JSON
  in `doc`, plus the graph. A lock file keeps it to one flush at a time. The
  child ending is what releases the file.
- **Hydrate**: no working copy, so one is built from the `.rl`'s documents,
  and linked into place only if none appeared meanwhile.
- **A `.rl` changed underneath** (size or mtime differs from the last flush):
  opening refuses; `understudy flush --force` keeps the working copy,
  `--reload` takes the file. No merging.
- Found doing it: SQL stores turned ObjectIds into plain objects when copying a
  document that already had one (`structuredClone`); fixed for every store.

## Planner removed (2026-12-04, merged from main)

Main dropped the planner: a run is one flow, and a goal no flow covers is a
new flow built from parts (`understudy build`, `understudy_save { from }`).
The graph now answers for that:
- `route`: a bridge between two parts is up to four clicks through the page
  map (`src/flows/bridge.ts`), not only one.
- `needsFor`: a build lists states a part needs that no earlier part makes
  true (`unmet`).
- `gaps`: in recall and doctor, worded for asking the user or recording the
  flow that makes a state true.
- Edges: `EXTENDS` became `BUILT_FROM {at}` (one per part, a variant's copy
  when it has one); `PLANNED {at}` became `RAN`. The demo (Small Goods) lives
  in the understudy-relate repo, not here.

## Plain engine removed (2026-12-05)

Only Relate answers now; the plain TypeScript version, `UNDERSTUDY_GRAPH` and
the fallback are gone, and so is what only the planner used:
- `needsFor(chain)` has no `holds` (it was for state answers), and `route(from,
  to)` no `maxHops` (always `MAX_HOPS`, 4). `Need.establishedBy` is slugs.
- The graph carries only what the questions read: no flow title, destructive
  or proven.
- A build loads the graph once, not once per bridge.
- No fallback: with Relate unable to load, recall, build and `doctor` say so
  (`doctor` exits 1).
- Back to discuss: a plain engine as a fallback and oracle (the randomized
  cross-check against it went with it), and whether the graph is optional.
- Tried and dropped: one shared in-memory database, wiped each time. Slower
  every round (21 → 59 ms over 600 builds); a fresh one per question stays at
  about 19 ms, and its memory levels off.

## Built

1. `Graph` interface (`src/plan/graph.ts`).
2. Relate engine (`src/plan/relate.ts`), tested on a gym memory (`test/graph.test.ts`).
3. `understudy graph <app> --out <file.rl>` exports the graph and prints gaps.
4. Page links record `source`: runs write `run` (agent seam answers wrote
   `agent`, kept readable), merged on read (`src/memory/pages.ts` `mergeLinks`).

5. Gaps in recall (`gaps`, with steps only) and in `understudy doctor`.

## Next

6. Demo app and data; README in the hackathon template; separate repo.
