/** Two small SPECial v0.3 repositories on disk, read by the real `special` binary, and a scripted model. */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Card, DecisionModel } from "../src/jev.ts";

export const SPECIAL_BIN =
  process.env.SPECIAL_BIN ??
  "/Users/theor/local/special/prj.special/.workspaces/repo.special-v03/cli/target/debug/special";

const CONFIG = 'version = "0.3"\nprofile = "standard"\n';

const PLAYBOOK = {
  "special.conf.toml": `${CONFIG}paths = ["."]\n`,
  "relay/L0-relay.md": `---
scope: L0
kind: capability
summary: Coordinate parallel agents with holds, messages, and watches
see:
  - relay/L1-coordination
---
# Relay

Call join first, then take a hold on what you change.
`,
  "relay/L1-coordination.md": `---
scope: L1
summary: Conventions for hold contexts and inboxes
---
# Coordination

${"Say why it is held. ".repeat(40)}

## Inbox {#inbox}

Watch your own inbox.
`,
  "page/L0-page.md": `---
scope: L0
kind: capability
summary: Publish an HTML page the user can open
---
# Page

${"Pages are published with the page command. ".repeat(30)}
`,
  "subagents/L0-subagents.md": `---
scope: L0
kind: capability
summary: Start another agent in a visible pane
---
# Subagents

Start one in a stacked pane.
`,
  "languages/L1-rust.md": `---
scope: L1
summary: Rust conventions
code:
  - "**/*.rs"
---
# Rust

Use edition 2024.
`,
};

const PROJECT = {
  "special.conf.toml": `${CONFIG}root = "docs/L0-app"\npaths = ["docs"]\n`,
  "docs/L0-app.md": `---
scope: L0
summary: What the app does
---
# App

It signs people in.
`,
  "docs/L1-auth.md": `---
scope: L1
summary: Session tokens and their refresh
see:
  - docs/L0-app
---
# Auth

General remarks.

## Token schema {#token-schema}

Tokens carry a user and an expiry.

## Refresh {#refresh}

Refresh before expiry.
`,
  "docs/L1-storage.md": `---
scope: L1
summary: How rows are stored
code:
  - src/store/**
---
# Storage

One table per kind.
`,
  "src/token.rs": "// @special: docs/L1-auth#token-schema\npub struct Token;\n",
  "src/store/rows.ts": "export const rows = [];\n",
  "src/plain.ts": "export const plain = 1;\n",
};

export interface Fixture {
  dir: string;
  playbook: string;
  project: string;
  remove(): void;
}

export function createFixture(): Fixture {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "context-router-")));
  const playbook = join(dir, "agent", "docs");
  const project = join(dir, "project");
  writeFiles(playbook, PLAYBOOK);
  writeFiles(project, PROJECT);
  return { dir, playbook, project, remove: () => rmSync(dir, { recursive: true }) };
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** Answers from a table by card name, and records what it was asked. */
export class FakeModel implements DecisionModel {
  readonly calls: { request: string; cards: Card[] }[] = [];
  probabilities: Record<string, number> = {};

  async score(request: string, cards: Card[]): Promise<number[]> {
    this.calls.push({ request, cards });
    return cards.map(({ name }) => this.probabilities[name] ?? 0.05);
  }
}
