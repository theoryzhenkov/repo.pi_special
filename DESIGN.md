# Context router

The router tells a coding agent which docs exist at the moment they matter, in one or two lines, and lets it read single sections by address. It covers the Playbook docs and the docs of the current project, both as SPECial v0.3 repositories.

It replaces the doc tables in `AGENTS.md`, which agents overlook once they are busy with a task.

## When docs reach the agent

| Moment | What happens | Jev calls |
| --- | --- | --- |
| `read`, `edit`, or `write` succeeds | Up to two pointers to docs that govern the file are added to the tool's result | 0 |
| The user sends a prompt | Jev rates the top-level cards, and up to three at 0.75 or above are shown | 1, or 0 if every card has been shown |
| The agent calls `docs_find` | All docs are ranked | 1 |
| The agent calls `docs_read` | Docs, sections, or code regions are returned | 0 |

A pointer looks like this:

```text
- project:docs/L1-auth#token-schema (140t): Session tokens and their refresh
```

A pointer is shown once per session. Opening a doc also counts, whether through `docs_read` or directly. After a compaction the model no longer sees the earlier pointers, so they may appear again.

**Top-level cards** are docs with `scope: root`, `scope: L0`, or `kind: capability`, leaving out ephemeral ones. At most 40 go to Jev, capability cards first; the footer says when there were more. A capability card under 150 tokens is shown whole, because a pointer to it would cost nearly as much.

## Parts

```text
pi-extension.ts   Pi events, tools, session state, footer
      │
  router.ts       what to show, thresholds, deadlines, deduplication
   │      │
special.ts  jev.ts
   │          │
 special    POST /v1/systemone
```

Only `pi-extension.ts` imports Pi. An MCP server could reuse the other three files for `docs_read` and `docs_find`. The two pushes need harness events, which MCP does not have.

**`SpecialClient`** runs the `special` binary in each root and checks for `schema: 2`, so an older binary produces a clear error. It keeps one index per root and compares file and directory times before reusing it. The resolved root path is part of that comparison, since Playbook replaces its docs by swapping a symlink. A new doc in a directory that had none can take up to 30 seconds to appear.

**`DecisionModel`** has one method: given a request and a list of cards, return a probability for each. `JevClient` implements it with one yes/no question per card in a single HTTP request, the pattern TypeSafe documents for comparing one input with many records.

**`Router`** owns the deadline (500 ms per prompt, 2 s for `docs_find`) and applies it even to a model that ignores cancellation. A timeout, an error, or a malformed answer means nothing is pushed and the footer says why. `docs_find` falls back to keywords and says so in its result.

## Decisions worth knowing

- **Hints go into the tool result,** so the model sees them together with the file. When a codemode script reads the file, the hint goes into the script's result instead. The script gets only the file.
- **Globs have two reaches.** A Playbook guide with `code: ["**/*.rs"]` applies to any Rust file. A project's globs apply only inside that project.
- **An untrusted project supplies no docs.** Its summaries would enter the prompt without anyone asking, so the extension checks Pi's project trust first.
- **The project root is the nearest `special.conf.toml`,** searching no further than the enclosing `.jj` or `.git`.
- **The model is pinned to `jev-1.16.0`.** `jev-latest` currently means 1.14.0 and will move, while a threshold is only valid for the version it was tuned on. TypeSafe guarantees 1.16.0 until December 2028.
- **`max_tokens` limits linked docs only.** This is how `special read` works: requested targets are always returned. Pi's usual 50 KB cut applies on top.

## Configuration

| Variable | Default |
| --- | --- |
| `JEV_API_KEY`, else `TYPESAFE_API_KEY` | None. Without a key, prompts push nothing and `docs_find` uses keywords |
| `JEV_BASE_URL` | `https://api.typesafe.ai` |
| `JEV_MODEL` | `jev-1.16.0` |
| `SPECIAL_BIN` | `special` on `PATH` |
| `PLAYBOOK_DOCS` | `docs` in Pi's agent directory |

To try it: `pi -e ./src/pi-extension.ts`.

## What the current Playbook docs lack

I ran the router on a copy of today's Playbook docs with a v0.3 config added.

- **File hints for languages do nothing yet.** None of the 32 docs has `code` globs. `languages/L1-rust` needs `code: ["**/*.rs"]`, and the other language guides need the same.
- **There are only 8 top-level cards.** `page` and `subagents` have none, so no prompt can lead to them. They need cards with `kind: capability`.
- **Summaries describe contents, not occasions.** The "Trigger" column in `AGENTS.md` says when a doc applies, which is what Jev is asked. Playbook could render it into the frontmatter as `when`, and the router could send it with the summary.

## Not tested

No Jev key was available. The HTTP adapter was tested against a local server that follows TypeSafe's published schema, and never against Jev itself. The question's wording, the 0.75 threshold, and the 500 ms deadline are therefore starting points. An unauthenticated request to the API took about 135 ms from this machine, which includes connecting but no model time.

Restoring what was shown after a resume, a compaction, or `/tree` is tested in the router but not in a running Pi.

## Open questions and resolved defaults

- **Classifier backend (resolved):** The Pi extension uses `ctx.modelRegistry.classify()` (preferring `typesafe/jev-1.16.0`, then `typesafe/jev-latest`, then any available classifier in Pi's registry, or `CONTEXT_ROUTER_CLASSIFIER=<provider>/<model>`). Pi owns credentials, provider switching, and cost tracking. `JevClient` stays as an optional fallback (when `JEV_API_KEY` is explicitly set) and for a future standalone MCP server.
- **Data boundary (resolved):** Per-project opt-in via `~/.pi/agent/context-router.json` (`/context-router allow|deny|status`, default `remote: "allowlist"`). Checked once on session start (zero per-turn overhead). Untrusted projects supply no project docs.
- **Turn scope (resolved):** Routes both user prompts (`messageType === "user"`) and custom/relay-triggered turns (`messageType === "custom"`, excluding `context-router`'s own messages).
- **Repository name (resolved):** `repo.context_router` (core router, SPECial client, and Jev client are harness-agnostic; only `src/pi-extension.ts` imports Pi).
- **Calibration (next):** Label ~50 past prompts locally (kept outside this public repo in `drafts/eval/`) to tune the threshold cleanly without `AGENTS.md` doc-table contamination.
