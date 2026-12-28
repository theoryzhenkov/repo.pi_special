import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DecisionModel } from "../src/jev.ts";
import { Router, type RouterOptions } from "../src/router.ts";
import { findProjectRoot, type Root, SpecialClient } from "../src/special.ts";
import { createFixture, FakeModel, type Fixture, SPECIAL_BIN, writeFiles } from "./fixture.ts";

let fixture: Fixture;
let project: Root;
let playbook: Root;
let client: SpecialClient;
let model: FakeModel;

beforeEach(() => {
  fixture = createFixture();
  project = { name: "project", dir: fixture.project, global: false };
  playbook = { name: "playbook", dir: fixture.playbook, global: true };
  client = new SpecialClient([project, playbook], SPECIAL_BIN);
  model = new FakeModel();
});

afterEach(() => fixture.remove());

const router = (options: Partial<RouterOptions> = {}) => new Router({ client, model, ...options });
const inProject = (path: string) => join(fixture.project, path);

describe("file hints", () => {
  it("points to the linked section and to the global guide for the file type, without the model", async () => {
    const { text, problem } = await router().hintForFile(inProject("src/token.rs"));
    expect(problem).toBeUndefined();
    expect(text).toContain("project:docs/L1-auth#token-schema");
    expect(text).toContain("playbook:languages/L1-rust");
    expect(text?.split("\n")).toHaveLength(3);
    expect(model.calls).toHaveLength(0);
  });

  it("points to a doc whose globs cover the file", async () => {
    const { text } = await router().hintForFile(inProject("src/store/rows.ts"));
    expect(text).toContain("project:docs/L1-storage");
  });

  it("stays silent for files without docs", async () => {
    expect(await router().hintForFile(inProject("src/plain.ts"))).toEqual({});
  });

  it("shows a doc once per session, also when files are touched in parallel", async () => {
    writeFiles(fixture.project, { "src/a.rs": "", "src/b.rs": "" });
    const session = router();
    const files = ["src/a.rs", "src/b.rs", "src/a.rs"].map((path) => session.hintForFile(inProject(path)));
    const texts = (await Promise.all(files)).flatMap(({ text }) => text ?? []);
    expect(texts).toHaveLength(1);
    expect(await session.hintForFile(inProject("src/a.rs"))).toEqual({});
  });

  it("shows it again once the session's state is reset", async () => {
    const session = router();
    await session.hintForFile(inProject("src/token.rs"));
    session.restore([]);
    expect((await session.hintForFile(inProject("src/token.rs"))).text).toContain("L1-auth#token-schema");
  });

  it("applies only global docs to files outside the project", async () => {
    writeFiles(fixture.dir, { "elsewhere/src/store/x.rs": "" });
    const { text } = await router().hintForFile(join(fixture.dir, "elsewhere/src/store/x.rs"));
    expect(text).toContain("playbook:languages/L1-rust");
    expect(text).not.toContain("project:");
  });

  it("does not point to a doc the agent has opened itself", async () => {
    const session = router();
    await session.hintForFile(join(fixture.playbook, "languages/L1-rust.md"));
    const { text } = await session.hintForFile(inProject("src/token.rs"));
    expect(text).not.toContain("L1-rust");
  });

  it("reports a missing binary instead of throwing", async () => {
    const broken = new Router({ client: new SpecialClient([project], "/nonexistent/special") });
    const { text, problem } = await broken.hintForFile(inProject("src/token.rs"));
    expect(text).toBeUndefined();
    expect(problem).toContain("ENOENT");
  });
});

describe("prompt routing", () => {
  it("offers the model top-level cards only, in one call", async () => {
    await router().pushForPrompt("work with other agents");
    expect(model.calls).toHaveLength(1);
    expect(model.calls[0]?.cards.map(({ name }) => name).sort()).toEqual([
      "docs/L0-app",
      "page/L0-page",
      "relay/L0-relay",
      "subagents/L0-subagents",
    ]);
  });

  it("shows cards at or above the threshold, inlining only small capability cards", async () => {
    model.probabilities = { "relay/L0-relay": 0.9, "page/L0-page": 0.75, "subagents/L0-subagents": 0.74 };
    const { text } = await router().pushForPrompt("coordinate, then publish a page");
    expect(text).toContain("Call join first");
    expect(text).toMatch(/- playbook:page\/L0-page \(\d+t\): Publish an HTML page/);
    expect(text).not.toContain("Pages are published");
    expect(text).not.toContain("subagents");
  });

  it("neither repeats a card nor asks about it again", async () => {
    model.probabilities = { "relay/L0-relay": 0.9 };
    const session = router();
    expect((await session.pushForPrompt("coordinate")).text).toContain("L0-relay");
    expect(await session.pushForPrompt("coordinate more")).toEqual({});
    expect(model.calls[1]?.cards.map(({ name }) => name)).not.toContain("relay/L0-relay");
  });

  it("limits the menu and says so", async () => {
    const { problem } = await router({ maxCards: 2 }).pushForPrompt("anything");
    expect(model.calls[0]?.cards).toHaveLength(2);
    expect(problem).toBe("4 cards, limit 2");
  });

  it("gives up at the deadline when the model does not answer", async () => {
    const hanging: DecisionModel = { score: () => new Promise(() => {}) };
    const started = performance.now();
    const routed = await router({ model: hanging, promptDeadlineMs: 50 }).pushForPrompt("coordinate");
    expect(routed).toEqual({ problem: "Jev failed: no answer within 50 ms" });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("carries on when the model fails, and can still show the card later", async () => {
    let failing = true;
    model.probabilities = { "relay/L0-relay": 0.9 };
    const flaky: DecisionModel = {
      score: async (request, cards) => {
        if (failing) throw new Error("HTTP 529");
        return model.score(request, cards);
      },
    };
    const session = router({ model: flaky });
    expect(await session.pushForPrompt("coordinate")).toEqual({ problem: "Jev failed: HTTP 529" });
    failing = false;
    expect((await session.pushForPrompt("coordinate")).text).toContain("L0-relay");
  });

  it("does nothing without a model", async () => {
    expect(await new Router({ client }).pushForPrompt("coordinate")).toEqual({});
  });
});

describe("docs_read", () => {
  it("returns exactly the section asked for", async () => {
    const text = await router().read(["project:docs/L1-auth#token-schema"]);
    expect(text).toMatch(
      /^=== project:docs\/L1-auth#token-schema \(\d+t\)\n## Token schema \{#token-schema\}\n\nTokens carry a user and an expiry\.$/,
    );
  });

  it("follows links to the given depth", async () => {
    expect(await router().read(["project:docs/L1-auth"])).not.toContain("It signs people in");
    const deeper = await router().read(["project:docs/L1-auth"], { depth: 1 });
    expect(deeper).toContain("linked at depth 1");
    expect(deeper).toContain("It signs people in");
  });

  it("leaves out linked docs beyond the token limit, and names them", async () => {
    const text = await router().read(["playbook:relay/L0-relay"], { depth: 1, maxTokens: 50 });
    expect(text).toContain("Call join first");
    expect(text).not.toContain("Say why it is held");
    expect(text).toMatch(/\[left out by max_tokens: playbook:relay\/L1-coordination \(\d+t\)\]/);
  });

  it("reads from both roots at once, and finds the root of an address without a prefix", async () => {
    const text = await router().read(["docs/L0-app", "relay/L1-coordination#inbox"]);
    expect(text).toContain("=== project:docs/L0-app");
    expect(text).toContain("=== playbook:relay/L1-coordination#inbox");
  });

  it("lists sizes without text", async () => {
    expect(await router().read(["project:docs/L0-app"], { paths: true })).toMatch(
      /^project:docs\/L0-app \(\d+t\)$/,
    );
  });

  it("names a target that does not exist", async () => {
    await expect(router().read(["project:docs/L1-auth#nope"])).rejects.toThrow(
      "target not found: docs/L1-auth#nope",
    );
  });
});

describe("docs_find", () => {
  it("ranks every doc with the model", async () => {
    model.probabilities = { "docs/L1-storage": 0.6, "docs/L1-auth": 0.8 };
    const lines = (await router().find("where does state live")).split("\n");
    expect(lines[0]).toContain("ranked by Jev");
    expect(lines[1]).toContain("project:docs/L1-auth");
    expect(lines[2]).toContain("project:docs/L1-storage");
    expect(lines).toHaveLength(3);
  });

  it("falls back to keywords when the model fails or is absent", async () => {
    const failing: DecisionModel = { score: () => Promise.reject(new Error("offline")) };
    const failed = await router({ model: failing }).find("refreshing session tokens");
    expect(failed.split("\n")[0]).toContain("keyword match, as Jev failed: offline");
    expect(failed.split("\n")[1]).toContain("project:docs/L1-auth");
    expect(await new Router({ client }).find("refreshing session tokens")).toContain("project:docs/L1-auth");
  });

  it("says when nothing matches", async () => {
    expect(await new Router({ client }).find("zebra")).toStartWith("No docs match");
  });
});

describe("index", () => {
  it("is reused while files are unchanged and reloaded when one changes or appears", async () => {
    const first = await client.index(project);
    expect(await client.index(project)).toBe(first);

    writeFiles(fixture.project, { "docs/L1-new.md": "---\nscope: L1\nsummary: New\n---\n# New\n" });
    const second = await client.index(project);
    expect(second.map(({ path }) => path)).toContain("docs/L1-new");

    writeFiles(fixture.project, { "docs/L1-new.md": "---\nscope: L1\nsummary: Changed it\n---\n# New\n" });
    const third = await client.index(project);
    expect(third.find(({ path }) => path === "docs/L1-new")?.summary).toBe("Changed it");
  });

  it("is reloaded when a symlinked root is swapped, as Playbook does on sync", async () => {
    const link = join(fixture.dir, "current");
    symlinkSync(fixture.playbook, link);
    const root: Root = { name: "linked", dir: link, global: true };
    expect((await client.index(root)).length).toBeGreaterThan(1);

    const next = join(fixture.dir, "next");
    writeFiles(next, { "special.conf.toml": 'version = "0.3"\n', "only.md": "# Only\n" });
    symlinkSync(next, `${link}.new`);
    renameSync(`${link}.new`, link);
    expect((await client.index(root)).map(({ path }) => path)).toEqual(["only"]);
  });
});

describe("project root", () => {
  it("is found from a subdirectory, but not past a repository boundary", () => {
    expect(findProjectRoot(inProject("src/store"))).toBe(fixture.project);
    mkdirSync(inProject("nested/.jj"), { recursive: true });
    expect(findProjectRoot(inProject("nested"))).toBeUndefined();
    writeFileSync(inProject("nested/special.conf.toml"), 'version = "0.3"\n');
    expect(findProjectRoot(inProject("nested"))).toBe(inProject("nested"));
    rmSync(inProject("nested"), { recursive: true });
  });
});
