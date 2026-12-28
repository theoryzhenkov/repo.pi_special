# pi-special

[Pi](https://github.com/earendil-works/pi) extension that surfaces the relevant [SPECial](https://github.com/theoryzhenkov/SPECial) v0.3 docs at the moment an agent needs them, and lets the agent read individual sections by address. It covers the docs of the current project and, if you have them, shared Playbook docs.

## How it works

- **On `read` / `edit` / `write`:** queries `special ls --for <file>` (zero classifier calls) and appends 1-line pointers for every doc governing that file to the tool result.
- **On each user or relay-triggered turn:** if remote classification is enabled for the project (`/special allow`), calls Pi's built-in `ctx.modelRegistry.classify()` (defaulting to TypeSafe Jev when configured in Pi's model registry, or any available classifier model) on all non-ephemeral docs (safety cap 200), pushing every match at `>= 0.75` confidence sorted by score. Stateless — no per-session deduplication. Fails open within 500 ms.
- **Per-project opt-in:** stored in `~/.pi/agent/pi-special.json` (`remote: "allowlist" | "all" | "off"`, plus `allow` / `deny` paths). Run `/special allow`, `/special deny`, or `/special status` in Pi. File hints and `docs_read`/`docs_find` work even when remote classification is off.
- **Explicit tools:** registers `docs_read(targets, depth?, max_tokens?, paths?)` and `docs_find(query)` so the agent pulls exact `#sections` or code `#regions` instead of whole files.

## Install

**With Nix**, the package brings its own pinned `special` v0.3:

```sh
nix build github:theoryzhenkov/repo.pi_special
pi -e ./result/src/pi-extension.ts
```

A flake uses `packages.<system>.default` and points Pi at that store path.

**Without Nix**, put `special` v0.3 on `PATH`, clone this repository, and run:

```sh
pi -e ./src/pi-extension.ts
```

## Configuration

| Env var | Default | Purpose |
| --- | --- | --- |
| `SPECIAL_BIN` | the pinned binary in the Nix package, else `special` on `PATH` | Path to the SPECial v0.3 CLI binary |
| `PLAYBOOK_DOCS` | `<pi agent dir>/docs`, if it has a `special.conf.toml` | Path to rendered Playbook SPECial v0.3 docs. Pi warns only when a path set here has no docs |
| `PI_SPECIAL_CLASSIFIER` | auto (`typesafe/jev-1.16.0`, else `typesafe/jev-latest`, else any other `typesafe` classifier, else the first available one) | Use only this `<provider>/<model>` classifier from Pi's model registry. If Pi does not know it, the classifier stays off and the footer says so: prompts never go to another provider instead |
| `PI_SPECIAL_POLICY` | `<pi agent dir>/pi-special.json` | Path to the policy file |
| `JEV_API_KEY` / `TYPESAFE_API_KEY` | _(unset)_ | Optional direct `JevClient` fallback when no Pi classifier is configured |
| `JEV_BASE_URL`, `JEV_MODEL` | `https://api.typesafe.ai`, `jev-1.16.0` | Settings of that fallback |

## Development

```sh
just setup           # once: creates .env and approves direnv
nix develop          # or direnv; has bun and special v0.3
just check           # lint, typecheck, and test
nix flake check      # builds the package
```

`PI_SPECIAL_EXTENSION=<path> bun test` runs the end-to-end tests against another copy of the extension, such as `result/src/pi-extension.ts`.

See [DESIGN.md](DESIGN.md) for architecture and calibration details.
