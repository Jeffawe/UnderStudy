# understudy

![understudy — record a flow once, replay it as a test](https://understudy.jeffawe.dev/og.png)

[![npm](https://img.shields.io/npm/v/@jeffawe/understudy)](https://www.npmjs.com/package/@jeffawe/understudy)

End-to-end tests for your own web apps, without clicking through every flow by
hand. Record a flow once. Understudy remembers it, replays it as a test,
notices when the app changes, and can run goals you describe in words, even
goals that need pieces of several recordings.

It works on its own from the command line, and plugs into an AI agent (Claude
Code, Codex, Cursor) over MCP. With an agent, Understudy never calls a model
itself: the agent is the model.

## How it works

```text
record  →  save  →  replay / run  →  findings
```

- **record**: click through a flow in your browser with the
  [Understudy recorder](https://chromewebstore.google.com/detail/understudy-recorder/mdobdjogkgimabdpmbmhhcdeoahoapjf)
  extension, or import a Playwright script. Passwords are never stored: a
  password field is kept as a name like `SECRET.password`.
- **save**: the flow is replayed in a fresh browser first and kept only if
  every step passes, so memory holds only flows known to work.
- **replay / run**: `replay` runs a flow by name; `run` finds the flow for a
  goal you describe ("go to my basket") and runs it.
- **findings**: every run reports console errors, failed requests, values that
  didn't stick, and whether the flow took a different path than last time.

A step can also wait for a person (a code from your phone), wait for a server
response, or check how the flow ended. Anything that buys, books or deletes is
marked destructive and only runs when you allow it.

## Set up

You need **Node 22+** and a **MongoDB** with vector search: a free
[Atlas](https://www.mongodb.com/atlas) cluster, or MongoDB Community with
`mongot`.

```bash
npm install -g @jeffawe/understudy
npx playwright install --only-shell chromium
understudy config set MONGODB_URI="mongodb+srv://…" EMBED_KEY="…"
```

Settings are written to `~/.understudy/understudy.env`, which only you can
read. Already keep them in a file? Use `understudy config --env-file <path>`.

| Setting | What it's for |
| --- | --- |
| `MONGODB_URI` | your Atlas or local MongoDB |
| `EMBED_KEY` | optional: a [Voyage](https://www.voyageai.com) key, to match goals by meaning rather than by flow name |
| `UNDERSTUDY_<NAME>` | login values, e.g. `UNDERSTUDY_SECRET_PASSWORD` for `SECRET.password`. Not set? The terminal asks for it. |

Another embedding model works too: set `EMBED_URL`, `EMBED_MODEL` and
`EMBED_DIMS` for any OpenAI-style `/v1/embeddings` endpoint (OpenAI, Ollama…),
then run `understudy calibrate <app> --template` to fit matching to it.

No Chrome? `understudy record myapp --new-browser --url https://your-app.example`
records in a browser Understudy opens (run `npx playwright install chromium`
once first).

## Use it

```bash
understudy record myapp                     # record with the extension
understudy save <hash> "log in as a member" # replay it, keep it if it passes
understudy import myapp login.spec.ts       # or start from a Playwright script
understudy flows myapp                      # what it knows how to do
understudy replay myapp log-in-as-a-member  # run one flow
understudy run myapp "sign in"              # find the flow for a goal, run it
understudy findings myapp                   # what looked broken
understudy emit myapp log-in-as-a-member    # export as a Playwright test
```

`understudy --help` lists everything else.

## With an agent

Add the MCP server; settings come from your env file, so keys never go in the
agent's config or the chat:

```bash
claude mcp add understudy -- npx -y -p @jeffawe/understudy understudy-mcp --env-file ~/.understudy/understudy.env
```

```json
{ "mcpServers": { "understudy": {
    "command": "npx",
    "args": ["-y", "-p", "@jeffawe/understudy", "understudy-mcp", "--env-file", "~/.understudy/understudy.env"]
} } }
```

The agent can then recall and run flows, save what it explored, split flows
into reusable pieces, and write down what it learns.
[REASONER.md](REASONER.md) is how an agent should use it. Mid-run it may ask
you to do a step only a person can do; answer in the chat.

## Where your data goes

Understudy has no server, no account and no telemetry.

- **Recordings** stay in `~/.understudy`; the extension sends only to
  Understudy on `127.0.0.1`.
- **Flows, notes and findings** go to your MongoDB.
- **Your embedding model** sees only short search texts (flow names, goals),
  never steps, typed values or cookies.
- **Passwords** are never stored.

Recorder privacy policy:
[understudy.jeffawe.dev/privacy.html](https://understudy.jeffawe.dev/privacy.html).

## Learn more

- [understudy.jeffawe.dev](https://understudy.jeffawe.dev): the overview
- [REASONER.md](REASONER.md): for agents
- [extension/README.md](extension/README.md): the Chrome recorder

## License

Apache-2.0, see [LICENSE](LICENSE).
