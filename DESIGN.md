---
summary: "How pi-special decides which docs an agent hears about: modules, the DocSource interface, decisions, and packaging."
code:
  - src/**
  - flake.nix
---
# pi-special

pi-special tells a coding agent which docs exist at the moment they matter, in one or two lines, and lets it read single sections by address. It covers the Playbook docs and the docs of the current project, both as SPECial v0.3 repositories.

It replaces the doc tables in `AGENTS.md`, which agents overlook once they are busy with a task.

## When docs reach the agent

| Moment | What happens | Jev calls |
| --- | --- | --- |
| `read`, `edit`, or `write` succeeds | Up to two pointers to docs that govern the file are added to the tool's result | 0 |
| The user sends a prompt | Jev rates the top-level cards, and up to three at 0.75 or above are shown | 1, or 0 if every card has been shown or the project has not opted in |
| The agent calls `docs_find` | All docs are ranked | 1, or 0 if the project has not opted in |
| The agent calls `docs_read` | Docs, sections, or code regions are returned | 0 |

A pointer looks like this:

```text
- project:docs/L1-auth#token-schema (140t): Session tokens and their refresh
```

A pointer is shown once per session. Opening a doc also counts, whether through `docs_read` or directly. After a compaction the model no longer sees the earlier pointers, so they may appear again.

**Top-level cards** are docs with `scope: root`, `scope: L0`, or `kind: capability`, leaving out ephemeral ones. At most 40 go to Jev, capability cards first; the footer says when there were more. A capability card under 150 tokens is shown whole, because a pointer to it would cost nearly as much.

## Parts {#parts}

```text
pi-extension.ts     Pi events, tools, /special, session state, footer
   │       │
   │    policy.ts   which projects may use a remote classifier
   │
router.ts           what to show, thresholds, deadlines, deduplication
   │           │
source.ts   classifier.ts
   │           │
special     Pi's model registry, else POST /v1/systemone
```

`router.ts` depends on two interfaces, `DocSource` and `DecisionModel`, and only `pi-extension.ts` chooses what implements them. `source.ts`, `router.ts`, and `policy.ts` do not import Pi, and `classifier.ts` imports only its types. An MCP server could reuse them for `docs_read` and `docs_find`. The two pushes need harness events, which MCP does not have.

### DocSource {#doc-source}

**`DocSource`** has one method, `read(selector, opts?)`. The selector says which docs, the options how much of each:

| Selector | Returns | Behind it in `SpecialSource` |
| --- | --- | --- |
| `{ all: true }` | Every doc and annotated code file | `special ls --code`, cached |
| `{ forFile }` | The file itself at depth 0 if it is a doc or annotated, then the docs about it at depth 1, narrowed to the sections that links name | `special ls --for` |
| `{ targets }` | Docs, sections, or code regions by address | `special read` |

| Option | Meaning |
| --- | --- |
| `content` | Whether items carry their text. The default is yes for `targets` and no for the others |
| `depth` | Also return linked docs, this many hops away from the selected ones |
| `maxTokens` | Limits linked docs only, over all roots together |
| `signal` | Cancels the call |

Every selector returns the same `{ items, omitted, totalTokens }`. An item's `address` can be passed back as a target, and carries its root's name as a prefix.

**`SpecialSource`** runs the `special` binary in each root and checks for `schema: 2`, so an older binary produces a clear error. It keeps one index per root and compares file and directory times before reusing it. The resolved root path is part of that comparison, since Playbook replaces its docs by swapping a symlink. A new doc in a directory that had none can take up to 30 seconds to appear.

**`DecisionModel`** has one method: given a request and a list of cards, return a probability for each. The adapter for Pi's `modelRegistry.classify()` and `JevClient` both implement it with one yes/no question per card in a single request, the pattern TypeSafe documents for comparing one input with many records.

**`Router`** owns the deadline (500 ms per prompt, 2 s for `docs_find`) and applies it even to a model that ignores cancellation. A timeout, an error, or a malformed answer means nothing is pushed and the footer says why. `docs_find` falls back to keywords and says so in its result.

## Packaging {#packaging}

The Nix package is the TypeScript source, as Pi loads it directly and provides the peer dependencies. One line differs: `src/default-bin.ts` says `"special"` in git, and the build replaces that with the store path of the pinned v0.3 binary. So a Nix install works without `special` on `PATH`, any other install looks there, and `SPECIAL_BIN` overrides both. The build fails if the line to replace is gone.

The binary comes from the `repo.nix_project` input, which also puts it into the dev shell. Tests and package therefore use the same version.

## Decisions worth knowing {#decisions}

- **Hints go into the tool result,** so the model sees them together with the file. When a codemode script reads the file, the hint goes into the script's result instead. The script gets only the file.
- **Globs have two reaches.** A Playbook guide with `code: ["**/*.rs"]` applies to any Rust file. A project's globs apply only inside that project.
- **Missing Playbook docs are normal.** The extension warns about them only when `PLAYBOOK_DOCS` is set, since most users have none.
- **An untrusted project supplies no docs.** Its summaries would enter the prompt without anyone asking, so the extension checks Pi's project trust first.
- **The project root is the nearest `special.conf.toml`,** searching no further than the enclosing `.jj` or `.git`.
- **The model is pinned to `jev-1.16.0`.** `jev-latest` currently means 1.14.0 and will move, while a threshold is only valid for the version it was tuned on. TypeSafe guarantees 1.16.0 until December 2028.
- **`max_tokens` limits linked docs only.** This is how `special read` works: requested targets are always returned. Pi's usual 50 KB cut applies on top.

Environment variables are listed in the [README](README.md#configuration).

## What the current Playbook docs lack

I ran the router on a copy of today's Playbook docs with a v0.3 config added.

- **File hints for languages do nothing yet.** None of the 32 docs has `code` globs. `languages/L1-rust` needs `code: ["**/*.rs"]`, and the other language guides need the same.
- **There are only 8 top-level cards.** `page` and `subagents` have none, so no prompt can lead to them. They need cards with `kind: capability`.
- **Summaries describe contents, not occasions.** The "Trigger" column in `AGENTS.md` says when a doc applies, which is what Jev is asked. Playbook could render it into the frontmatter as `when`, and the router could send it with the summary.

## Not tested

No Jev key was available. The HTTP adapter was tested against a local server that follows TypeSafe's published schema, and never against Jev itself. The question's wording, the 0.75 threshold, and the 500 ms deadline are therefore starting points. An unauthenticated request to the API took about 135 ms from this machine, which includes connecting but no model time.

Restoring what was shown after a resume, a compaction, or `/tree` is tested in the router but not in a running Pi.

## Open questions and resolved defaults

- **Classifier backend (resolved):** The Pi extension uses `ctx.modelRegistry.classify()` (preferring `typesafe/jev-1.16.0`, then `typesafe/jev-latest`, then any available classifier in Pi's registry, or `PI_SPECIAL_CLASSIFIER=<provider>/<model>`). Pi owns credentials, provider switching, and cost tracking. `JevClient` stays as an optional fallback (when `JEV_API_KEY` is explicitly set) and for a future standalone MCP server.
- **Data boundary (resolved):** Per-project opt-in via `~/.pi/agent/pi-special.json` (`/special allow|deny|status`, default `remote: "allowlist"`). Checked once on session start (zero per-turn overhead). Untrusted projects supply no project docs.
- **Turn scope (resolved):** Routes both user prompts (`messageType === "user"`) and custom/relay-triggered turns (`messageType === "custom"`, excluding `pi-special`'s own messages).
- **Repository name (resolved):** `repo.pi_special`, after the harness and the docs format it connects. It was `repo.context_router` before.
- **Calibration (next):** Label ~50 past prompts locally (kept outside this public repo in `drafts/eval/`) to tune the threshold cleanly without `AGENTS.md` doc-table contamination.
