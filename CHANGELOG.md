# Changelog

What changed in each release of `@jeffawe/understudy`. Newest first.

## 0.9.3 — 2026-12-11

### Fixed
- **A finding you triaged stops coming back in reports.** A run, a save and a
  session's save listed every finding they saw, so the same dozen came back each
  time. Triaged ones are now only counted (`knownFindings`).
- **A random id in an address is no longer a new page.** `cs_test_…`,
  `ord_8f3a9c…` and other opaque ids are `:id` in a page's route, so a Stripe
  checkout stopped showing as "changed path" on every run; findings on such
  routes are one finding too. Pages with such ids start a fresh baseline.
- **`vars` on a new flow.** They were dropped without a word, and a `{{variable}}`
  with no default only failed at its step, after logging in. `vars` are now the
  new flow's defaults, and a missing one is refused before a browser opens.
- A failed save says how to keep it unproven and fix it with `{ flow, edit }`,
  instead of sending the whole flow again.

## 0.9.2 — 2026-12-09

### Fixed
- **Recall brings the notes along.** A flow named exactly came back with no
  facts or lessons, just as it was about to be run, and without an embedding
  model recall never returned any. With a model, they are the closest in
  meaning; without one, up to 20, those sharing words with the goal first.

## Unreleased (Relate)

On the `relate` branch, not in any npm release.

### Added
- **A Relate graph engine** (`src/plan/relate.ts`): the graph questions about
  how flows connect — routes through the page map, the states parts need,
  what memory lacks — in Cypher, over an in-memory graph of the app's flows,
  states and pages, using the embedded Relate database (`@relate/relate`, a
  dependency). It is the only engine: if Relate can't load, recall, build and
  `doctor` say so. A build asks one graph for all its bridges and unmet states.
- **`understudy graph <app>`** writes an app's graph to a Relate file
  (`--out <file.rl>`) to open and query, and lists what memory is missing:
  states nothing establishes, states nothing needs, flows with no recorded page.
- **Relate as a store**: `UNDERSTUDY_DB=relate:<file.rl>` keeps memory as a
  graph in one Relate file: every document, and the flows, states, pages,
  links, runs and findings between them. A Relate file opens in one process at
  a time, so Understudy works in a SQLite copy of it (shared by the MCP server
  and the CLI) and rewrites the file shortly after changes, and on exit. With
  no copy yet (a fresh clone) it is built from the file. `understudy flush`
  writes it now; a file changed underneath is refused until `--force` or
  `--reload`. `npm run test:relate` runs the suite on it.
- **Gaps in recall and doctor.** Recall (with steps, as agents get it) lists
  what memory lacks around the flow it found, in `gaps`, and says so in `why`
  when the flow needs a state no flow establishes. `understudy doctor` says
  which graph engine answers, and each app's gaps.
- **Building from parts names the states it can't make true.** A part that
  needs a state no earlier part establishes is listed in `unmet` (the CLI's
  `build` prints it): the run must find it already so. `understudy build`
  takes `--no-verify` to save without the proving replay.

### Changed
- **A bridge between two parts can be a few clicks.** When no single link
  joins one part to the next, building from parts chains up to 4 links from
  the page map, but only links a run has walked. The graph answers it
  (`src/plan/graph.ts`), and the states parts need (above).
- **Page links say how they're known.** A run's links are saved as walked
  (`source: "run"`); older links have none. Only walked links are chained
  into longer bridges.

## 0.9.1 — 2026-12-08

### Added
- **A flow can be kept whole** (`save --whole`, `understudy_save { whole: true }`,
  or later `edit <app> <flow> --whole` / `--no-whole`). A flow that is one piece
  by nature, such as a tour made for a video, is never distilled into
  segments: `distill` and `understudy_distill` refuse it, and `flows` shows
  "kept whole". Marking it isn't an edit, so it stays proven; a re-save keeps
  the mark.

### Fixed
- **A wrong app name says so.** `recall` answered "no flow matches it", which
  reads as nothing recorded. It now says there is no such app and lists the
  ones memory has, and so does a run that is blocked for this reason.

## 0.9.0 — 2026-12-05

### Added
- **Code for the exported test only** (`hints: { emitOnly: true }` on a code
  step). `emit` writes it where it stands; a run skips it. For what only the
  test file can supply: narration for a video (`await say('…')`), an
  annotation, a helper. A run never meets the names it uses, so nothing needs
  a stand-in. `edit` and `understudy_save` check it like the rest of a step.
- **A visible cursor in headed runs.** Playwright never moves the real mouse,
  so a `--headed` run showed the page changing with nothing pointing at what
  was clicked. A headed browser now draws a dot that follows the mouse and a
  ring that pulses on each click. It sits outside `<body>`, hidden from the
  aria tree, and works under a strict Content-Security-Policy. The recorder,
  where a person drives, doesn't draw it.

### Fixed
- `emit` no longer warns "has no usable locator" for each code step: it has no
  locator to find, and is written as it stands.

## 0.8.1 — 2026-12-05

### Fixed
- **On SQL databases, an ObjectId stayed an ObjectId** only when Understudy
  made it: a document inserted with its own `_id`, or an id set by an update,
  came back as a plain object. Stores copied documents with `structuredClone`,
  which drops the ObjectId type; they now copy them keeping it.

### Changed
- The docs, the site and the MCP server's comments no longer name particular
  agents or clients: any MCP client works.

## 0.8.0 — 2026-12-05

**Upgrade every machine that shares a database.** The first time this version
opens one, flows that extended another become flows built on it, and each
variant's copy gets its own name; older versions don't read either.

**If an agent uses Understudy, its setup changes:**
- `understudy_answer` is `understudy_run` with `runId` and `answer`.
- `understudy_record` is `understudy_session` with `do: "record"`.
- `understudy_save_distilled` is `understudy_distill` with `distilled`.
- `understudy_calibrate` and `understudy calibrate` are gone.
- REASONER.md is no longer shipped: drop any `@REASONER.md` import. The MCP
  server hands the agent its rules itself.
- `run` runs one flow, and the planner is gone: a goal no flow does is built
  from parts (`understudy_save` with `from`).

### Changed
- **A flow can be built from others, at any depth.** `understudy_save { name,
  from: ["log-in", "add-a-mug", {step}, "check-out"] }` (or `understudy build
  <app> "<name>" <part>…`) puts saved flows and segments together in order,
  with steps of its own between them, and proves the whole by replaying it.
  Where one part doesn't start where the last ended, the page map's way across
  is added, or the save says where each side is. It stores its parts by name,
  not copies of their steps: a fix to a part runs in every flow built from it
  at once, and those flows (and flows built on them) are marked unproven
  until a run passes. On a branch, each part's copy for that branch is used
  where one exists. This replaces `extends` (one flow, one level): a script,
  code or hash with `from` (`--from` on the CLI) is a recording that holds
  those flows whole, with its own steps between them; a step inside one is
  refused (distill that flow finer first). A flow that extended another is
  converted when first opened, unless its own steps sat inside that flow:
  then it keeps its steps, and says it no longer follows the flow.
- **Distilling makes a flow into its segments.** Each segment holds its steps
  and the flow is the list of them (steps no segment covers stay between),
  so a segment is fixed in one place and can be edited like any flow.
  Segments may no longer overlap. A segment name another recording already
  gave: the same steps share one segment; a close change (same start and end
  page, a few steps different) replaces it, lists what changed, and the flows
  using it must be proven again; the same steps typing other values, or a
  different piece of the app, are refused, saying why. A recording distilled
  before this is made into its segments when first opened, where they still
  match it and don't overlap.
- **`run` runs one flow.** A goal runs the flow recall calls known, or the
  `flow` you name; one no flow clearly does is blocked, with the closest flows.
  The planner is gone: no decompose, seam or state questions, no `--sub-goal`,
  no `understudy answer` on the CLI. A goal no flow does is a flow to build
  from parts.
  `understudy run` on the CLI is the same run as `understudy_run`: the same
  checks, a recorded run, and the same answer when it can't run.
- **A variant's copy is a flow of its own**, named `<flow>@<variant>` and
  saying which flow it copies (`variantOf`). It has its own history, and can
  be run, edited or exported by that name. `variant` on a call still picks a
  branch's copies where they exist.
- `add` takes a click (`role`, `name`), a `goto` or `code`, as well as waits,
  checks and a person's steps.
- **Faster to start.** Playwright loads only when a browser opens, so
  `understudy --version`, `flows` and the MCP server start in about a quarter
  of the time. A database is migrated once and marked, not scanned on every
  start (about 300 ms less with 100 flows). `understudy flows` reads the
  runs once, not once per flow.
- `dotenv` is no longer a dependency; Node reads the env files itself.
- **Eight MCP tools, not twelve.** `understudy_answer` is `understudy_run`
  with `runId` and `answer`; `understudy_save_distilled` is
  `understudy_distill` with `distilled`; `understudy_record` is
  `understudy_session` with `do: "record"`; `understudy_calibrate` is gone
  (below). Tool definitions are about 10,000 characters, from 12,200.
- **REASONER.md is gone.** Its rules are the MCP server's instructions, which
  every MCP client hands the agent (about 900 characters, from 6,100 loaded
  every chat); the rest was in the tool descriptions already.
- **Something that pops up on its own** (a cookie banner, `confirm()`) is a
  code step, as in a Playwright test: `page.on('dialog', …)` or
  `page.addLocatorHandler(…)`, on for the rest of the run. A script's
  `addLocatorHandler` is kept as one.
- **`understudy calibrate` is gone.** With an embedding model other than the
  default, a match by meaning is now at most "unsure": recall lists the
  closest flows and the agent picks one by name, instead of fitting cutoffs.
- A flow's `corrections` (written by distilling, read by nothing) is gone.

### Added
- **Code steps** (`action: "code"`): Playwright code, run as written with
  `page`, `context`, `request` and `expect` — a mocked response, a call to the
  server that sets data up, a dialog to accept, a loop or a branch. One step
  to drift and distilling, whatever it does. Replays run at the app's own
  address, so `request.post('/api/…')` and `page.goto('/x')` work.

### Fixed (importing a script)
- **A script read as something else was saved without a word.** A loop's
  body was read once (and a name from the loop became `""`), an `if` was
  always taken, and `request.*`, `page.on(…)`, `goBack()` and `reload()`
  vanished. Each is now a code step, kept whole; one that reads a variable
  from outside it (other than a literal `const`) refuses the save, naming it.
  `hover()`, `page.route()` and `page.evaluate()` are code steps too, rather
  than refusing the save.
- **A file with two tests was merged into one flow**, second test first. It
  is refused, naming them: one file, one test.

### Fixed
- **Controls with ": " in their name were missing** from `look`, step diffs and
  kept outlines ("Normal: 98.6 - 100.4 F", "Step 2: Review"): Playwright
  quotes those lines, and the outline skipped them.
- **"Check out" was taken for a commit**, so running up to the commit stopped
  at the cart. A link's words never make it a commit (a payment site still
  does), and "checkout" / "check out" no longer count; "Place order" does.
- **`emit` wrote a regex name as a string** (`/^Cart/` became `'^Cart'`), so
  the exported test matched nothing.
- **Recall warned that unchanged pages "looked different"**: another product
  on `/products/:id`, or `/` signed out, counted as a change. A look another
  saved flow expects no longer does.
- **Drift missed a page a step only passes through** (an upsell that
  redirects on to checkout by itself). Such pages are now in the run's path,
  as `/offer#passed`, and on the step as `passedThrough`. A flow with one sees
  it as new drift once, on its first run after this version.
- **A response wait set up before two clicks** was replayed after the second,
  missing the first one's answer. It now counts from where it was set up
  (`fromActionsBack`), in replay and in `emit`.
- **`emit` and save now agree**: a test `emit` printed saves back the same.
  `const X = process.env.X` reads env `X` (it was looked up under another
  name), and its regex and field checks on responses are read back instead of
  refused.

### Changed
- **The MongoDB driver isn't installed with Understudy any more.** The first
  time MongoDB is the database, Understudy installs `mongodb` into
  `~/.understudy/drivers` (a few seconds, once), as it does for the SQL
  databases. A default install is about 6 MB smaller. Existing MongoDB setups
  carry on: they install the driver on first use (`UNDERSTUDY_NO_INSTALL=1`
  stops that; run `npm install -g mongodb` yourself).
  `bson` (the `ObjectId` every database uses for ids) stays.
- **`typescript` isn't installed with Understudy either.** Only reading a
  Playwright script needs it (`import`, and `understudy_save` with `script` or
  `code`), so it installs into `~/.understudy/drivers` the first time one is
  read (needs the network, a few seconds, once; `UNDERSTUDY_NO_INSTALL=1`
  stops it). Together with MongoDB, a default install is 49 MB, not 78.
- An unproven flow needs a clearly better match (0.05) to rank above a proven
  one in recall, not just a tie.
- A session's `select` step says what it picked (`selected`).
- A `wait_url` step waits at least 30 s unless it says otherwise; it ends as
  soon as the address matches.
- **Faster on every database.** Setting up collections and indexes happens
  once per process, not on every save, edit and remember (on MongoDB that was
  about a dozen round trips each time). On SQL databases a lookup by a
  unique key (an app, a flow, a page, a finding) reads one row instead of
  every row of the app, and a run writes its pages in one transaction. A run
  reads the app's lessons once, not before every step; recall reads its best
  flow once.
- **`pixelmatch` is gone**, and `pngjs` is no longer installed with
  Understudy. Visual checkpoints were never switched on by anything: a
  script's `toHaveScreenshot()` / `checkpoint()` still becomes a step that
  lets the page settle there, and no picture is compared.
- A session step that needs a login value nobody set now answers like a run
  does (`missingLoginValues`: which line goes in which file), and a session
  started along a flow refuses a commit a fact names the same way a run does.
- About 900 lines of code nothing reached are removed (replay's model
  questions, retries, preludes and visual verdicts from the old design).

## 0.7.0 — 2026-12-02

### Added
- **Any database, SQLite by default.** Memory goes in a SQLite file in
  `~/.understudy` unless `UNDERSTUDY_DB` names another: `sqlite:<path>`, or a
  `mongodb://` / `mongodb+srv://` string. No Docker or Atlas needed to start.
  SQLite searches by meaning in memory, so it needs no vector index.
- **Postgres, MySQL, MariaDB, SQL Server and Oracle** too:
  `UNDERSTUDY_DB=postgres://…` (also `mysql://`, `mariadb://`, `sqlserver://`,
  `oracle://`). Services that speak their protocols work the same way
  (CockroachDB, Neon, Supabase, PlanetScale, RDS…). Their drivers (`pg`,
  `mysql2`, `mssql`, `oracledb`) aren't installed with Understudy: the first
  use installs the one it needs into `~/.understudy/drivers`, unless
  `UNDERSTUDY_NO_INSTALL` is set.
- Each database is an adapter (`src/store/adapter.ts`) that answers the same
  queries. In a SQL database Understudy's tables are named
  `<UNDERSTUDY_DB_NAME>_<collection>` (`understudy_flows`), so it can share a
  database; in MongoDB, `UNDERSTUDY_DB_NAME` is the database.

### Changed
- `MONGODB_URI` and `MONGODB_DB` still work, so existing MongoDB setups carry
  on unchanged. Nothing is moved from MongoDB to SQLite.
- Needs Node 22.13 or newer (for the built-in `node:sqlite`).
- `understudy doctor` and `understudy config` name the database in use.

## 0.6.0 — 2026-12-01

**Upgrade every machine that shares a database.** Steps get ids the first time
a newer version opens it, and flows can carry `vars` and `extends`, which
older versions ignore.

### Added
- **Step edits.** `understudy_save { flow, edit }` (and `understudy edit --at
  … --set '{…}' | --remove`) changes a saved step's fields or removes it, so a
  repair is one call. Steps are named by index or by id; a flow is replayed
  straight after, and is unproven until a run passes.
- **Step ids.** Every step has a short `id` (recall shows it) that stays with
  it when steps around it change, and when the flow is saved again.
- **Variables.** A step's `name` or `value` can hold `{{bundle}}`, with the
  flow's default in `vars` (the value it was proven with). A run passes
  `values: {"bundle": "Starter"}` to use another. Runs with other values are
  kept apart in history, don't prove the flow, and a failure says which values
  it used. `understudy_save { flow, vars }` / `--var bundle=Family` sets them.
- **Flows that extend another.** Saving with `extends: "<flow>"` keeps that
  flow's steps by reference and adds the recording's own between them. When
  that flow changes, every flow extending it is rebuilt and must be proven
  again; one whose own steps lost their place says so instead of guessing.
  One level only, and only adding. Segments cut from it follow the rebuild.
- **Variables in scripts.** Script import reads `` `${bundle} bundle` `` and a
  bare `bundle` as a variable, defaulting to the script's own
  `const bundle = 'Family'`. `emit` writes them back the same way, so an
  exported test reads back as the same flow.

### Changed
- A run with other values than the defaults doesn't expect the flow's
  recorded pages from the first step those values change, so it doesn't
  report pages it was never going to see.
- A run says which `values` no step used (`ignoredValues`), usually a misspelt
  variable.
- Shorter descriptions on `understudy_calibrate`, `understudy_findings` and
  `understudy_session` to make room under the tool size limit.

## 0.5.1 — 2026-12-01

### Fixed
- A session takes a step just as recall shows it, with `nth`, `n` and
  `placeholder`, not only `hints.nth` and `valueRef`. A check added to a flow
  can use `hints.nth` too, and suggested waits keep it.

### Changed
- Requires `@modelcontextprotocol/sdk` 1.32.2 or later, which clears the
  security advisories on earlier versions.
- `dom-accessibility-api` is no longer installed with the package. Only the
  build uses it.

## 0.5.0 — 2026-12-01

**Upgrade every machine that shares a database.** The flows index changes so a
flow can have branch variants, and older versions don't know about them.

### Added
- **Agent sessions.** `understudy_session` lets an agent explore an app in a
  browser Understudy drives, instead of writing throwaway scripts. `step` runs
  one step and says what changed: controls that appeared, went or changed
  state, the address, API calls and errors. `look` lists the page's controls
  with no field values. `save` keeps the steps that worked, proven by a
  replay in a fresh browser. Starting along a saved flow (`flow`, `upTo`)
  stops at the step that fails, which is how a stale flow gets repaired.
- **Branch variants.** Pass `variant` (e.g. a branch name) to recall, run,
  save and sessions. A variant gets its own copy of the flows it changes,
  beside the main ones, and uses the main flow wherever it has no copy.
  Saving to a variant never touches the main flow, and its run history is
  its own. `promote` (`understudy_save { flow, variant, promote: true }`,
  `understudy promote`) makes a variant the main flow once the branch merges,
  and `drop` (`understudy_save { flow, variant, drop: true }`,
  `understudy drop`) deletes a copy so the variant uses the main flow again.
  Recall and `understudy flows` show how a variant's steps differ from the
  main flow's.
  `baseUrl` / `--base-url` runs flows against the app at another address,
  such as a preview deploy.
- **Page-ready checks.** `toBeEnabled`, `toBeDisabled`, `toBeEditable` and
  `toBeFocused` are kept from scripts and replayed, and can be added to a
  saved flow. A `{ timeout }` on a check or a wait lets that one step wait
  longer than the rest: the way to wait for a slow login, instead of a sleep.
- **What changed on a page.** Runs and sessions keep each page's controls
  (never field values). A session says how a page differs from the last time
  it looked otherwise (`sinceLastSeen`). Recall warns when one of the best
  flow's pages has looked different since it last passed (`pagesChanged`).
- **Suggestions when a session saves.** Waits for steps that worked only on
  the second try or ran slow, facts for follow-up questions it revealed, and
  controls that stayed disabled (maybe an app state the flow needs). They are
  for the user to approve; nothing is written by itself.
- **Save from code.** `understudy_save { code }` takes Playwright code as
  text, with no file and no test wrapper needed: for example, the lines
  Playwright MCP printed while an agent explored, pasted as they came.
- **Run up to the commit.** `understudy_run { stopBeforeCommit: true }` and
  `--until-commit` run a flow or plan that would buy or book something, up to
  that step. The step's control is checked, and never pressed.
- **Stale-flow warnings in recall.** Each flow shows when it last passed and
  last failed. When the best match's last run failed, or its last pass took a
  path nobody accepted yet, recall says so in `why`. The CLI marks these
  `LAST RUN FAILED` and `path not accepted`.
- **Step timeout setting.** `UNDERSTUDY_TIMEOUT_MS` sets it for every app.
  `understudy app <app> --timeout <ms>` or `understudy_app { timeoutMs }`
  sets it for one app. The default is still 10 s.
- **Fuller steps in recall.** An agent driving a flow itself now gets each
  step's lookup type, scope, text filter, frame, `exact`, `force`, what an
  assert checks, and when a human step is done. `recall --steps` shows them.
- Script import keeps `locator.waitFor()` as a check, and
  `waitForResponse(/regex/)` as a response wait.

### Changed
- **A wait that can't be kept now stops the save**, instead of being dropped.
  This covers a predicate `waitForURL`, `waitForRequest`, `waitForEvent`, and
  a `waitForResponse` that's never awaited. Without the wait, the next step
  runs too early. Checks that can't be kept (`toHaveCount`…) are still only
  reported. `waitForLoadState('networkidle')` is now reported as not kept.
- Clicking a control named "Book" now counts as committing something, like
  "Pay" and "Place order".

### Fixed
- `understudy emit` reads a login value a script got from `process.env.X`
  from `X` again. It used to read `UNDERSTUDY_ENV_X`, which nobody sets.
- An imported `press('Enter')` in a password field was stored as the
  password, so replay pressed the password instead of Enter. Re-save flows
  imported that way.
- A click written as a role selector, `locator('role=button[name="Book"]')`
  (as Playwright MCP prints it), is now read as that role and name. It used
  to be stored as CSS with no name, so a commit button written this way
  wasn't seen as one, and saving pressed it.
- Old select steps saved from `selectOption({ label: … })` no longer ask for a
  login value named after the option. They pick it, with no re-saving needed.
- Some old forced clicks no longer appear to need a login value called
  `{ force: true }` in recall.

## 0.4.0 — 2026-11-25

- `understudy calibrate` / `understudy_calibrate` fits when recall calls a
  goal known, per app and embedding model. `reembed` re-fits every app that
  has kept goals.
- `reembed` no longer leaves a database half-switched when it fails.

## 0.3.0 — 2026-11-25

- A flow that buys something is proven up to its commit step when saved.
  `understudy prove` / `understudy_save { flow }` proves a saved one the same
  way.
- Human steps (`human('…', { untilText | untilUrl | untilResponse })`),
  server response waits (`wait_response`), app-state preconditions
  (`requires` / `establishes`), and adding steps to a saved flow
  (`understudy edit`, `understudy_save { flow, add }`).
- Accept a changed path by triaging its `flow_drift` finding as `expected`.
- Saving offers end checks: headings, ticked boxes and status messages seen
  when the flow ended.
- On a tie, recall ranks a person's recording ahead of an agent's.
- Fixed: script import options, and the addresses steps record.

## 0.2.2 — 2026-11-23

- Script import keeps assertions instead of dropping them.
- Fixed placeholder and label lookups.
- Data now lives under `~/.understudy`.
- A failed assertion says what it saw, and every failed step names its
  locator. Console warnings are no longer findings.

## 0.2.1 — 2026-11-21

- Links to the recorder on the Chrome Web Store, and uses npm's preferred bin
  paths.
- Exits quietly when output is piped into `head`.

## 0.2.0 — 2026-11-20

- First published release. It has the MongoDB memory, the Chrome, Edge and
  Firefox recorder extension, and the MCP server.
- Flows can be saved unproven, and recall warns about them.
- Login values that are missing are asked for in the terminal, and agents are
  told which env line to add.
