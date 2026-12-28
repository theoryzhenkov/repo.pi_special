import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import type { DecisionModel } from "../src/classifier.ts";
import { Router, type RouterOptions } from "../src/router.ts";
import { type DocSource, type Root, SpecialSource } from "../src/source.ts";
import { createFixture, FakeModel, type Fixture, SPECIAL_BIN, writeFiles } from "./fixture.ts";

let fixture: Fixture;
let project: Root;
let playbook: Root;
let source: SpecialSource;
let model: FakeModel;

beforeEach(() => {
  fixture = createFixture();
  project = { name: "project", dir: fixture.project, global: false };
  playbook = { name: "playbook", dir: fixture.playbook, global: true };
  source = new SpecialSource([project, playbook], SPECIAL_BIN);
  model = new FakeModel();
});

afterEach(() => fixture.remove());

const router = (options: Partial<RouterOptions> = {}) => new Router({ source, model, ...options });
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

  it("is stateless and repeats hints when the same file is touched again", async () => {
    const session = router();
    const first = await session.hintForFile(inProject("src/token.rs"));
    const second = await session.hintForFile(inProject("src/token.rs"));
    expect(first.text).toContain("L1-auth#token-schema");
    expect(second.text).toEqual(first.text);
  });

  it("applies only global docs to files outside the project", async () => {
    writeFiles(fixture.dir, { "elsewhere/src/store/x.rs": "" });
    const { text } = await router().hintForFile(join(fixture.dir, "elsewhere/src/store/x.rs"));
    expect(text).toContain("playbook:languages/L1-rust");
    expect(text).not.toContain("project:");
  });

  it("reports a missing binary instead of throwing", async () => {
    const broken = new Router({ source: new SpecialSource([project], "/nonexistent/special") });
    const { text, problem } = await broken.hintForFile(inProject("src/token.rs"));
    expect(text).toBeUndefined();
    expect(problem).toContain("ENOENT");
  });
});

describe("prompt routing", () => {
  it("offers the model all non-ephemeral docs across roots in one call", async () => {
    await router().pushForPrompt("work with other agents");
    expect(model.calls).toHaveLength(1);
    expect(model.calls[0]?.cards.map(({ name }) => name).sort()).toEqual([
      "docs/L0-app",
      "docs/L1-auth",
      "docs/L1-storage",
      "languages/L1-rust",
      "page/L0-page",
      "relay/L0-relay",
      "relay/L1-coordination",
      "subagents/L0-subagents",
    ]);
  });

  it("returns every match at or above threshold with scores, sorted highest-first, without capping at 3", async () => {
    model.probabilities = {
      "relay/L0-relay": 0.9,
      "docs/L1-auth": 0.88,
      "docs/L1-storage": 0.82,
      "page/L0-page": 0.75,
      "subagents/L0-subagents": 0.74,
    };
    const { text } = await router().pushForPrompt("coordinate auth storage and publish a page");
    expect(text).toContain("- playbook:relay/L0-relay (0.90, complete):\n# Relay\n\nCall join first");
    expect(text).toMatch(/- project:docs\/L1-auth \(0\.88, \d+t\):/);
    expect(text).toMatch(/- project:docs\/L1-storage \(0\.82, \d+t\):/);
    expect(text).toMatch(/- playbook:page\/L0-page \(0\.75, \d+t\): Publish an HTML page/);
    expect(text).not.toContain("Pages are published");
    expect(text).not.toContain("subagents");
    // Verify descending score order
    const relayPos = text?.indexOf("relay/L0-relay") ?? -1;
    const authPos = text?.indexOf("docs/L1-auth") ?? -1;
    const storagePos = text?.indexOf("docs/L1-storage") ?? -1;
    const pagePos = text?.indexOf("page/L0-page") ?? -1;
    expect(relayPos).toBeLessThan(authPos);
    expect(authPos).toBeLessThan(storagePos);
    expect(storagePos).toBeLessThan(pagePos);
  });

  it("is stateless and reminds again on subsequent prompts", async () => {
    model.probabilities = { "relay/L0-relay": 0.9 };
    const session = router();
    const first = await session.pushForPrompt("coordinate");
    const second = await session.pushForPrompt("coordinate more");
    expect(first.text).toContain("L0-relay");
    expect(second.text).toEqual(first.text);
    expect(model.calls[1]?.cards.map(({ name }) => name)).toContain("relay/L0-relay");
  });

  it("enforces the maxCards safety cap and reports it", async () => {
    const { problem } = await router({ maxCards: 2 }).pushForPrompt("anything");
    expect(model.calls[0]?.cards).toHaveLength(2);
    expect(problem).toBe("8 docs, limit 2");
  });

  it("gives up at the deadline when the model does not answer", async () => {
    const hanging: DecisionModel = { score: () => new Promise(() => {}) };
    const started = performance.now();
    const routed = await router({ model: hanging, promptDeadlineMs: 50 }).pushForPrompt("coordinate");
    expect(routed).toEqual({ problem: "classifier failed: no answer within 50 ms" });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("carries on when the model fails, and works on the next prompt", async () => {
    let failing = true;
    model.probabilities = { "relay/L0-relay": 0.9 };
    const flaky: DecisionModel = {
      score: async (request, cards) => {
        if (failing) throw new Error("HTTP 529");
        return model.score(request, cards);
      },
    };
    const session = router({ model: flaky });
    expect(await session.pushForPrompt("coordinate")).toEqual({ problem: "classifier failed: HTTP 529" });
    failing = false;
    expect((await session.pushForPrompt("coordinate")).text).toContain("L0-relay");
  });

  it("does nothing without a model", async () => {
    expect(await new Router({ source }).pushForPrompt("coordinate")).toEqual({});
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
    expect(await router().read(["project:docs/L0-app"], { content: false })).toMatch(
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
  it("ranks every doc with the model and includes scores", async () => {
    model.probabilities = { "docs/L1-storage": 0.6, "docs/L1-auth": 0.8 };
    const lines = (await router().find("where does state live")).split("\n");
    expect(lines[0]).toContain("ranked by classifier");
    expect(lines[1]).toMatch(/project:docs\/L1-auth \(0\.80, \d+t\)/);
    expect(lines[2]).toMatch(/project:docs\/L1-storage \(0\.60, \d+t\)/);
    expect(lines).toHaveLength(3);
  });

  it("falls back to keywords when the model fails or is absent", async () => {
    const failing: DecisionModel = { score: () => Promise.reject(new Error("offline")) };
    const failed = await router({ model: failing }).find("refreshing session tokens");
    expect(failed.split("\n")[0]).toContain("keyword match, as classifier failed: offline");
    expect(failed.split("\n")[1]).toContain("project:docs/L1-auth");
    expect(await new Router({ source }).find("refreshing session tokens")).toContain("project:docs/L1-auth");
  });

  it("says when nothing matches", async () => {
    expect(await new Router({ source }).find("zebra")).toStartWith("No docs match");
  });
});

it("works with any DocSource", async () => {
  const doc = { root: "wiki", kind: "doc" as const, tokens: 7, meta: {}, sections: [], links: [] };
  const wiki: DocSource = {
    read: async (selector) => {
      const depth = "forFile" in selector ? 1 : 0;
      const items = [{ ...doc, address: "wiki:deploy", path: "deploy", summary: "How to deploy", depth }];
      return { items, omitted: [], totalTokens: 7 };
    },
  };
  const session = new Router({ source: wiki });
  expect(await session.find("deploy")).toContain("- wiki:deploy (7t): How to deploy");
  expect((await session.hintForFile("/any/file")).text).toContain("wiki:deploy");
});
