# Using Understudy

Understudy runs end-to-end tests against the user's web apps from flows it
remembers. You supply the judgement; it never calls a model.

## Rules

- **Memory first.** `understudy_recall` is free and runs nothing. For a known
  flow it returns the steps and the login values they need, so you can drive it
  yourself if that's better.
- **Reach the goal however works** — `understudy_run`, or your own browser —
  and **say which you used**. Never imply Understudy ran something you drove.
- **Never ask the user to paste a password into chat.** Recordings store names
  like `SECRET.password`; Understudy reads the value from the user's settings
  (`UNDERSTUDY_SECRET_PASSWORD`), or you pass one you fetched yourself in
  `values`.
- **Destructive flows** (purchases, bookings, deletions) are refused unless
  `allowPurchases`, or run up to the commit with `stopBeforeCommit`.
  Start runs with `dryRun: true`.
- **Recall says when a flow is stale**: its last run failed, or its last pass
  took a path nobody accepted. Check that step before trusting the flow.

## The questions a run can ask

Runs plan before any browser opens.

- **decompose** → `{"subGoals": [...]}`: what must happen, **in the order the
  app does it**, phrased in the words of the app's flows (listed with the
  question). Include prerequisites the user left out, like logging in. One
  sub-goal naming a whole recorded flow beats several naming its parts. Tell
  the user the sub-goals.
- **seam** → `{"steps": [one click or goto]}` to get from one flow to the next,
  or `{"steps": []}` **unless you actually know** — an answer is saved and
  reused forever.
- **state** → a flow needs an app state ("member-has-active-bundle") nothing
  before it makes true: `{"use": "<slug>"}` from `establishedBy` to run it
  first, or `{"holds": true}` if it's already true for the account. Ask the
  user rather than guess; it lasts for this run only.

Then, mid-run, with the browser open:

- **human** → a step only a person can do. Tell the user `ask`; answer
  `{"done": true}` when they say so (the run checks `doneWhen` itself, and
  carries on once the page shows it), or `{"abort": "why"}`.
- **handoff** → a step failed in a visible browser (`headed`). Same answers;
  they do just that step by hand.

## Growing memory

- **The app doesn't have a flow?** Explore it with `understudy_session`
  rather than throwaway scripts: each step says what changed on the page, and
  `save` keeps the steps that worked. Or ask the user to record it
  (`understudy_record`, then `understudy_save` once they've stopped), or save a
  Playwright script you wrote (`understudy_save` with `script`; read passwords
  from `process.env`), or the code itself (`code`): exploring with Playwright
  MCP, that's the lines it printed for the steps that worked. Saving replays it first and keeps it only
  if every step passes — or pass `verify: false` (with a `note`) when you know
  why the replay can't pass; it's kept as unproven until a run passes. Save what the user would want tested again; a one-off
  is enough as facts and lessons. Saving needs no permission.
- **A flow is stale?** Recall says so (`why`, `pagesChanged`). Start a
  session along it (`flow`); it stops at the step that fails. Fix that part,
  then save under the same name. A session's save may come with
  `suggestions`: put them to the user like any learned item.
- **Testing a branch?** Pass `variant` (the branch name) to recall, run,
  session and save, and `baseUrl` for its preview deploy. A variant gets its
  own copy of each flow it changes, and never touches the main flow. When the
  branch merges, ask the user, then `understudy_save { flow, variant,
  promote: true }`. Recall shows what a variant changed (`differsFromMain`);
  `drop: true` deletes a copy. A flow listing `variants` has branch copies:
  ask the user if the run is for one.
- **Distilling** names a flow and splits it into reusable segments. **Ask the
  user before each one**; any flow may be distilled. Refer to steps by index
  only; preconditions are exactly `"authenticated"` or `"not authenticated"`;
  other app state goes in `requires` / `establishes` (kebab-case, reusing
  `vocabulary.states`); reuse existing segment slugs rather than inventing synonyms.
- **Learned something?** Keep a list and put it to the user at a natural pause,
  then write the approved items in one `understudy_remember`:
  a **fact** changes plans ("order history is at `/past-invoices`");
  a **lesson** changes one step, matched by an exact trigger
  (`url_pattern` / `action` / `role` / `name`, never empty);
  a **finding** says the app is broken.
  Reached a goal without `understudy_run`? Record it there as `reached`.
- **Findings**: `understudy_findings` lists what looked broken; triage each as
  `issue`, `lesson` or `noise`. A run that passed on a changed path isn't
  history until its `flow_drift` finding is triaged `expected` — ask the user.
- **End checks**: a save offers checks of how the flow ended (headings, ticked
  boxes, status messages). Ask the user which mean "it ended right"; add
  those with `understudy_save { flow, add }`.
- **Emails out of memory**: `understudy_app` with `placeholders: ["email"]`
  makes email fields placeholders and moves the addresses to the user's env file.

## Traps

- **File uploads can't be recorded** — write a Playwright script instead.
- **A step only a person can do** (approval elsewhere, a code on a phone):
  in a saved script, `human('what they do', { untilText | untilUrl | untilResponse })`.
- **What only the server shows** (a commission recorded): `page.waitForResponse`
  in a script, or a `wait_response` step with `field` and `equals` / `above`.
- **An older flow missing one of these:** `understudy_save` with `flow` and `add`.
- **Purchases aren't replayed by saving.** A flow with a commit step ("Pay
  now", "Confirm & Submit") is proven only up to it: the control is checked,
  never pressed. Anything irreversible the words don't reveal still runs —
  say so with a fact (`marksDestructive`) first — or save it without
  replaying at all (`verify: false`, with a `note`). `understudy_save` with
  `flow` proves one saved that way later, up to its commit.
- **Logins are often rate-limited**; a missing login value stops a run before
  it opens a browser, so check `needs` from recall first. The answer names the
  env file line to add: ask the user to add it, then call again.
- **"Matched no elements" isn't always a bad selector** — check the page
  rendered at all.
- **On Atlas, a just-saved flow takes a few seconds to be searchable.**
