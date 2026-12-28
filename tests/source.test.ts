import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findProjectRoot, type Root, SpecialError, SpecialSource } from "../src/source.ts";
import { createFixture, type Fixture, SPECIAL_BIN, writeFiles } from "./fixture.ts";

let fixture: Fixture;
let source: SpecialSource;

beforeEach(() => {
  fixture = createFixture();
  const roots: Root[] = [
    { name: "project", dir: fixture.project, global: false },
    { name: "playbook", dir: fixture.playbook, global: true },
  ];
  source = new SpecialSource(roots, SPECIAL_BIN);
});

afterEach(() => fixture.remove());

const inProject = (path: string) => join(fixture.project, path);

describe("all", () => {
  it("describes every doc and annotated code file of every root, without text", async () => {
    const { items, omitted, totalTokens } = await source.read({ all: true });
    const auth = items.find(({ address }) => address === "project:docs/L1-auth");
    expect(auth).toMatchObject({
      root: "project",
      path: "docs/L1-auth",
      kind: "doc",
      summary: "Session tokens and their refresh",
      meta: { scope: "L1" },
      depth: 0,
    });
    expect(auth?.sections.map(({ id }) => id)).toEqual(["token-schema", "refresh"]);
    expect(items.find(({ kind }) => kind === "code")?.address).toBe("project:src/token.rs");
    expect(items.some(({ root }) => root === "playbook")).toBe(true);
    expect(items.every((item) => !("text" in item))).toBe(true);
    expect(omitted).toEqual([]);
    expect(totalTokens).toBe(items.reduce((sum, { tokens }) => sum + tokens, 0));
  });

  it("is reused while files are unchanged and reloaded when one changes or appears", async () => {
    const [first] = (await source.read({ all: true })).items;
    expect((await source.read({ all: true })).items[0]).toBe(first);

    const added = async () =>
      (await source.read({ all: true })).items.find(({ address }) => address === "project:docs/L1-new");
    writeFiles(fixture.project, { "docs/L1-new.md": "---\nscope: L1\nsummary: New\n---\n# New\n" });
    expect((await added())?.summary).toBe("New");
    writeFiles(fixture.project, { "docs/L1-new.md": "---\nscope: L1\nsummary: Changed it\n---\n# New\n" });
    expect((await added())?.summary).toBe("Changed it");
  });

  it("is reloaded when a symlinked root is swapped, as Playbook does on sync", async () => {
    const link = join(fixture.dir, "current");
    symlinkSync(fixture.playbook, link);
    const linked = new SpecialSource([{ name: "linked", dir: link, global: true }], SPECIAL_BIN);
    expect((await linked.read({ all: true })).items.length).toBeGreaterThan(1);

    const next = join(fixture.dir, "next");
    writeFiles(next, { "special.conf.toml": 'version = "0.3"\n', "only.md": "# Only\n" });
    symlinkSync(next, `${link}.new`);
    renameSync(`${link}.new`, link);
    expect((await linked.read({ all: true })).items.map(({ path }) => path)).toEqual(["only"]);
  });

  it("adds text when asked for content", async () => {
    const { items } = await source.read({ all: true }, { content: true });
    expect(items.find(({ path }) => path === "docs/L0-app")?.text).toContain("It signs people in");
    expect(items.every(({ depth, text }) => depth === 0 && text !== undefined)).toBe(true);
  });
});

describe("forFile", () => {
  it("returns the file at depth 0 and what governs it at depth 1, narrowed to linked sections", async () => {
    const { items } = await source.read({ forFile: inProject("src/token.rs") });
    expect(items.map(({ address, depth }) => [address, depth])).toEqual([
      ["project:src/token.rs", 0],
      ["project:docs/L1-auth#token-schema", 1],
      ["playbook:languages/L1-rust", 1],
    ]);
    const [, section] = items;
    expect(section?.path).toBe("docs/L1-auth");
    expect(section?.tokens).toBe(section?.sections[0]?.tokens as number);
  });

  it("keeps those depths when it adds content", async () => {
    const { items } = await source.read({ forFile: inProject("src/token.rs") }, { content: true });
    expect(items.map(({ depth }) => depth)).toEqual([0, 1, 1]);
    expect(items[1]?.text).toContain("Tokens carry a user");
  });

  it("returns nothing for a file without docs", async () => {
    const response = await source.read({ forFile: inProject("src/plain.ts") });
    expect(response).toEqual({ items: [], omitted: [], totalTokens: 0 });
  });
});

describe("targets", () => {
  it("returns text by default, with the size of the section and the metadata of its file", async () => {
    const { items, totalTokens } = await source.read({ targets: ["project:docs/L1-auth#refresh"] });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      address: "project:docs/L1-auth#refresh",
      path: "docs/L1-auth",
      summary: "Session tokens and their refresh",
    });
    expect(items[0]?.text).toContain("Refresh before expiry");
    expect(items[0]?.tokens).toBe(totalTokens);
  });

  it("reads a file that is not in the index", async () => {
    const { items } = await source.read({ targets: ["src/plain.ts"] });
    expect(items[0]).toMatchObject({ address: "project:src/plain.ts", kind: "code", summary: "" });
    expect(items[0]?.text).toContain("plain = 1");
  });

  it("shares one token limit between the roots", async () => {
    const targets = ["project:docs/L1-auth", "playbook:relay/L0-relay"];
    const { items: linked } = await source.read({ targets }, { depth: 1, content: false });
    const app = linked.find(({ path }) => path === "docs/L0-app")?.tokens ?? 0;
    const auth = linked.find(({ path }) => path === "docs/L1-auth")?.tokens ?? 0;
    const { items, omitted } = await source.read({ targets }, { depth: 1, maxTokens: auth + app });
    expect(items.map(({ path }) => path)).toEqual(["docs/L1-auth", "docs/L0-app", "relay/L0-relay"]);
    expect(omitted.map(({ address }) => address)).toEqual(["playbook:relay/L1-coordination"]);
  });

  it("fails with SpecialError without roots and when aborted", async () => {
    await expect(new SpecialSource([]).read({ targets: ["x"] })).rejects.toBeInstanceOf(SpecialError);
    const aborted = source.read({ targets: ["project:docs/L0-app"] }, { signal: AbortSignal.abort() });
    await expect(aborted).rejects.toBeInstanceOf(SpecialError);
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
