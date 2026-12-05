# AGENTS.md

**Understudy** runs end-to-end tests against the user's web apps. It learns
each app from browser recordings and keeps that knowledge as searchable memory
in a database (SQLite by default, or MongoDB and others), so the user can ask for
a goal such as "test login" and you use the remembered app instead of clicking
blindly through it.

This file is the Codex entry point. Keep it small. How to use Understudy comes
with its MCP server (its instructions and tool descriptions).

## Launch profile

When starting Codex specifically for this repository, use the scoped profile:

```bash
codex --profile understudy-only --cd /path/to/understudy
```

That profile is intentionally Understudy-only. Do not use broader profiles or
approve access outside this folder unless the user explicitly asks for that
specific task.

## Every session

- Settings (database, embedding model, login values) come from the environment,
  `--env-file`, or `understudy config`; check with `understudy doctor`. Never
  ask the user to paste a password into chat — it belongs in their env file.
- Memory first: `understudy_recall` is free. One goal runs one flow; a goal no
  flow does is built from the flows memory has (`understudy_save` with `from`).
- Be honest about the executor: say whether Understudy ran it or you drove it
  yourself, and record goals you reached yourself (`understudy_remember`
  with `reached`).
- Propose facts, lessons and findings in one batch at a natural pause, and
  write them only after the user approves.

Without MCP, every tool has a CLI equivalent: `understudy --help`.

## Changing the code

- Each module opens with a comment saying what it does and why — start there.
  The old CockroachDB version is on the `legacy-cockroach` branch.
- Keep it simple and readable: fewer concepts, plain names. Keep dependencies
  minimal unless the user approves a new one.
- Write memory through `remember` / `saveDistilled`, never by hand: they
  validate, embed, and refuse what would silently break retrieval.
- The MCP server loads `src/` once; reconnect it after changing source.

## Checks

```bash
npm run typecheck && npm run build
npm test            # SQLite; needs Playwright's headless Chromium
npm run test:mongo  # the same tests on a local MongoDB (MONGODB_URI)
understudy doctor   # connection, vector indexes, embedder
```

Tests use their own databases and empty them afterwards. Run the MongoDB ones
against local Community, not a free Atlas cluster: it has no room for the test
indexes.
