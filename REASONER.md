# Using Understudy

Understudy runs end-to-end tests of the user's web apps from flows it
remembers. It calls no model: you answer its questions.

## Rules

- **Recall first.** `understudy_recall` is free and runs nothing. It returns a
  flow's steps (each with an `id`), the login values they need (`needs`), its
  `{{variables}}` and their defaults (`vars`), and whether it's **stale** (last
  run failed, or passed on a path nobody accepted; `why`, `pagesChanged`).
  Check a stale step before trusting it. `gaps` says what memory lacks around
  it: a state no flow establishes means ask the user whether it holds, or
  record the flow that makes it true.
- **Another value?** Pass it in `values` (`{"bundle": "Starter"}`); unpassed
  variables use their defaults. One run per value.
- **Reach the goal however works** (`understudy_run` or your own browser) and
  **say which you used**. Never imply Understudy ran what you drove.
- **Never ask for a password in chat.** Steps name `SECRET.password`; the value
  comes from the user's env (`UNDERSTUDY_SECRET_PASSWORD`) or your `values`.
- **Logins are often rate-limited.** A missing login value stops a run before
  a browser opens and names the env line: ask the user to add it, then retry.
- **Destructive flows** (purchases, bookings, deletions) are refused unless
  `allowPurchases`, or run up to the commit with `stopBeforeCommit`. Start
  with `dryRun: true`.
- **Testing a branch?** Pass `variant` (the branch name) to every call, and
  `baseUrl` for its preview deploy. A copy never touches the main flow. A flow
  listing `variants` has branch copies: ask the user which the run is for.
- **Ask the user first** before distilling, promoting a variant, triaging
  `expected`, or remembering anything. Saving a flow needs no permission.

## Questions a run asks

It plans before any browser opens. Reply with `understudy_answer`.

| Question | Answer |
| --- | --- |
| decompose | `{"subGoals": [...]}` in the order the app does it, in the words of its flows (listed). Add prerequisites like logging in. One sub-goal naming a whole flow beats several naming its parts. Tell the user. |
| seam | `{"steps": [one click or goto]}` between two flows, or `{"steps": []}` **unless you actually know**: answers are saved forever. |
| state | `{"use": "<slug>"}` from `establishedBy`, or `{"holds": true}`. Ask the user; lasts this run. |
| human | A step only a person can do: tell the user `ask`, then `{"done": true}` when they say so, or `{"abort": "why"}`. |
| handoff | A step failed in a `headed` browser: same answers, they do that step. |

## Adding to memory

**A new flow.** Saving replays it in a fresh browser and keeps it only if
every step passes. A commit step ("Pay now") is checked, never pressed.

| You have | Call |
| --- | --- |
| Steps that worked in your own browser (Playwright MCP) | `understudy_save { name, code }`: the lines it printed |
| A Playwright script | `understudy_save { name, script }`; passwords from `process.env` |
| Nothing yet | `understudy_session`: `start` → `step` / `look` → `save` |
| A user who'll record it | `understudy_record`, then `understudy_save` when they stop |
| A flow that can't replay safely | add `verify: false` and a `note`; unproven until a run passes |

Save what the user would test again; a one-off is enough as facts.

**A saved flow.**

| To | Call |
| --- | --- |
| Fix a step you know is wrong | `understudy_save { flow, edit: [{ at, set }] }` (`at`: index or id; `null` clears a field) or `{ at, remove: true }`; it replays at once |
| Repair a stale one | `understudy_session { flow }` stops at the failing step; fix it, save under the same name |
| Make a value a variable | `edit` the step's `name` or `value` to `"{{bundle}}"` and pass `vars: {"bundle": "Family"}`, the value it was recorded with |
| Make a follow-up of a flow | save the whole path with `extends: "<flow>"`: it keeps that flow's steps by reference, and adds only its own (one level; never removes). Steps marked `from` are that flow's: change them there |
| Add a wait, check or person's step | `understudy_save { flow, add }` |
| Prove it as it stands | `understudy_save { flow }` |
| Keep a branch's version | any save with `variant`; when merged, `promote: true`; `drop: true` deletes the copy |
| Pin how it should end | a save offers end checks: ask which mean "it ended right", add them |

**Knowledge.** Put what you learned to the user at a natural pause.

| What | Call |
| --- | --- |
| Segments | `understudy_distill` → `understudy_save_distilled`. Steps by index; preconditions exactly `"authenticated"` / `"not authenticated"`; other state in `requires` / `establishes` (kebab-case, from `vocabulary.states`); reuse segment slugs. |
| Facts, lessons, findings | one `understudy_remember`. A fact changes plans; a lesson changes one step (exact trigger: `url_pattern` / `action` / `role` / `name`, never empty); a finding says the app is broken; `reached` records a goal done without `understudy_run`. |
| Triage | `understudy_findings`: `issue`, `lesson` or `noise`. A pass on a changed path isn't history until its `flow_drift` is `expected`. |
| App settings | `understudy_app`: `placeholders: ["email"]` moves emails to the env file; `timeoutMs` for slow apps. |

Runs and seam answers add history and page links on their own.

## Traps

- **File uploads can't be recorded**: write a script.
- **In a script**, `` `${bundle} bundle` `` with `const bundle = 'Family'` is
  a variable defaulting to Family. A person's step is `human('what they do', { untilText |
  untilUrl | untilResponse })`; a server-only result is `page.waitForResponse`
  (or a `wait_response` step with `field` and `equals` / `above`).
- **Irreversible but the words don't say so?** It would run when saved: first
  remember a fact with `marksDestructive`, or save with `verify: false`.
- **"Matched no elements"** may mean the page didn't render at all.
- **On Atlas**, a just-saved flow takes a few seconds to be searchable.
