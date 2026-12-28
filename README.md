# context-router

Pi extension and routing core that surfaces relevant Playbook and project SPECial v0.3 docs at the moment an agent needs them, and lets the agent read individual sections by address.

## How it works

- **On `read` / `edit` / `write`:** queries `special ls --for <file>` (zero classifier calls) and appends up to two 1-line doc pointers to the tool result, once per session.
- **On each user or relay-triggered turn:** if remote classification is enabled for the project (`/context-router allow`), calls Pi's built-in `ctx.modelRegistry.classify()` (defaulting to TypeSafe Jev when configured in Pi's model registry, or any available classifier model) on top-level cards (`scope: root|L0` or `kind: capability`), pushing up to three pointers at `>= 0.75` confidence. Fails open within 500 ms.
- **Per-project opt-in:** stored in `~/.pi/agent/context-router.json` (`remote: "allowlist" | "all" | "off"`, plus `allow` / `deny` paths). Run `/context-router allow`, `/context-router deny`, or `/context-router status` in Pi. File hints and `docs_read`/`docs_find` work even when remote classification is off.
- **Explicit tools:** registers `docs_read(targets, depth?, max_tokens?, paths?)` and `docs_find(query)` so the agent pulls exact `#sections` or code `#regions` instead of whole files.

## Try it

```sh
pi -e ./src/pi-extension.ts
```

## Configuration

| Env var | Default | Purpose |
| --- | --- | --- |
| `CONTEXT_ROUTER_CLASSIFIER` | auto (`typesafe/jev-1.16.0`, else `typesafe/jev-latest`, else first available classifier in Pi) | Pin a specific `<provider>/<model>` classifier from Pi's model registry |
| `SPECIAL_BIN` | `special` on `PATH` | Path to the SPECial v0.3 CLI binary |
| `PLAYBOOK_DOCS` | `<pi agent dir>/docs` | Path to rendered Playbook SPECial v0.3 docs |
| `JEV_API_KEY` / `TYPESAFE_API_KEY` | _(unset)_ | Optional direct `JevClient` fallback when no Pi classifier is configured (also for future standalone MCP use) |

## Development

```sh
bun test
bunx tsc --noEmit
bunx biome check .
```

See [DESIGN.md](DESIGN.md) for architecture and calibration details.
