/** Decides which docs an agent hears about, and when. Holds one session's state; knows nothing about any harness. */

import type { DecisionModel } from "./jev.ts";
import { type Doc, pathInside, type ReadOptions, type Root, type SpecialClient } from "./special.ts";

export interface RouterOptions {
  client: SpecialClient;
  /** Without one, nothing is pushed per prompt and `find` ranks by keyword. */
  model?: DecisionModel | undefined;
  /** Lowest probability at which a card is pushed. */
  threshold?: number;
  /** Most cards sent to the model per prompt. */
  maxCards?: number;
  promptDeadlineMs?: number;
  findDeadlineMs?: number;
}

export interface Routed {
  /** What to show the agent, if anything. */
  text?: string;
  /** Why part of the work was skipped, for the user. Never blocks the agent. */
  problem?: string;
}

export interface DocsReadOptions extends ReadOptions {
  /** Limits linked docs only: requested targets are always returned. */
  maxTokens?: number | undefined;
}

/** Frontmatter that marks a short doc about one tool or skill: `kind: capability`. */
const CAPABILITY_KIND = "capability";
/** A capability card smaller than this is shown whole, as a pointer would cost nearly as much. */
const INLINE_BELOW_TOKENS = 150;
const MAX_PUSHED = 3;
const MAX_HINTED = 2;
const MAX_FIND_CANDIDATES = 150;
const MAX_FOUND = 8;
/** `find` is asked for explicitly, so it shows weaker matches than a push does. */
const FIND_THRESHOLD = 0.3;
const MAX_SUMMARY_CHARS = 200;

interface Entry {
  root: Root;
  doc: Doc;
}

interface Pointer {
  address: string;
  tokens: number;
  summary: string;
}

type Scores = { ok: true; scores: number[] } | { ok: false; problem: string };

export class Router {
  readonly #client: SpecialClient;
  readonly #model: DecisionModel | undefined;
  readonly #threshold: number;
  readonly #maxCards: number;
  readonly #promptDeadlineMs: number;
  readonly #findDeadlineMs: number;
  /** Addresses the agent has been shown or has read. */
  #delivered = new Set<string>();
  #checkedFiles = new Set<string>();

  constructor(options: RouterOptions) {
    this.#client = options.client;
    this.#model = options.model;
    this.#threshold = options.threshold ?? 0.75;
    this.#maxCards = options.maxCards ?? 40;
    this.#promptDeadlineMs = options.promptDeadlineMs ?? 500;
    this.#findDeadlineMs = options.findDeadlineMs ?? 2_000;
  }

  get delivered(): string[] {
    return [...this.#delivered];
  }

  /** Replace the session's state, after a resume or once a compaction has dropped earlier pointers. */
  restore(delivered: Iterable<string>): void {
    this.#delivered = new Set(delivered);
    this.#checkedFiles.clear();
  }

  /** Points to the docs that govern a file the agent touched. Asks once per file, and never calls the model. */
  async hintForFile(file: string): Promise<Routed> {
    if (this.#checkedFiles.has(file)) return {};
    this.#checkedFiles.add(file);
    try {
      const perRoot = await Promise.all(this.#client.roots.map((root) => this.#pointersFor(root, file)));
      // Filtering and marking happen without an await between them, so parallel calls cannot repeat a pointer.
      const fresh = perRoot.flat().filter((pointer) => !this.#isDelivered(pointer.address));
      const shown = fresh.slice(0, MAX_HINTED);
      if (shown.length === 0) return {};
      for (const { address } of shown) this.#delivered.add(address);
      const rest = fresh.length > shown.length ? ` (${fresh.length - shown.length} more: docs_find)` : "";
      return { text: `[docs for this file${rest}; open with docs_read]\n${shown.map(line).join("\n")}` };
    } catch (error) {
      this.#checkedFiles.delete(file);
      return { problem: message(error) };
    }
  }

  /** Points to top-level docs relevant to a prompt, with at most one model call. */
  async pushForPrompt(prompt: string, signal?: AbortSignal): Promise<Routed> {
    if (!this.#model || prompt.trim() === "") return {};
    try {
      const all = (await this.#entries()).filter(({ doc }) => cardRank(doc) !== undefined);
      all.sort((a, b) => (cardRank(a.doc) ?? 0) - (cardRank(b.doc) ?? 0));
      const cards = all.filter((entry) => !this.#isDelivered(address(entry))).slice(0, this.#maxCards);
      if (cards.length === 0) return {};
      const tooMany =
        all.length > this.#maxCards ? { problem: `${all.length} cards, limit ${this.#maxCards}` } : {};

      const result = await this.#score(prompt, cards, this.#promptDeadlineMs, signal);
      if (!result.ok) return { problem: result.problem };
      const chosen = byScore(cards, result.scores, this.#threshold).slice(0, MAX_PUSHED);
      if (chosen.length === 0) return tooMany;

      const lines = await Promise.all(chosen.map(({ entry }) => this.#lineOrBody(entry)));
      for (const { entry } of chosen) this.#delivered.add(address(entry));
      const heading = "[docs that may apply to this request; open with docs_read, ignore if they do not fit]";
      return { text: [heading, ...lines].join("\n"), ...tooMany };
    } catch (error) {
      return { problem: message(error) };
    }
  }

  /** Reads docs, sections, or code regions by address. Throws when a target does not exist. */
  async read(targets: string[], options: DocsReadOptions = {}): Promise<string> {
    const perRoot = new Map<Root, string[]>();
    for (const target of targets) {
      const { root, path } = await this.#resolve(target);
      perRoot.set(root, [...(perRoot.get(root) ?? []), path]);
    }
    const blocks: string[] = [];
    const omitted: string[] = [];
    let used = 0;
    for (const [root, paths] of perRoot) {
      const { maxTokens } = options;
      const result = await this.#client.read(root, paths, {
        ...options,
        maxTokens: maxTokens === undefined ? undefined : Math.max(0, maxTokens - used),
      });
      used += result.totalTokens;
      for (const item of result.items) {
        const name = `${root.name}:${item.target}`;
        const header = `${name} (${item.tokens}t${item.depth > 0 ? `, linked at depth ${item.depth}` : ""})`;
        blocks.push(item.text === undefined ? header : `=== ${header}\n${item.text.trimEnd()}`);
        if (item.text !== undefined) this.#delivered.add(name);
      }
      omitted.push(...result.omitted.map((item) => `${root.name}:${item.target} (${item.tokens}t)`));
    }
    if (omitted.length > 0) blocks.push(`[left out by max_tokens: ${omitted.join(", ")}]`);
    return blocks.join(options.paths ? "\n" : "\n\n");
  }

  /** Lists the docs that best match a query, over every doc of every root. */
  async find(query: string, signal?: AbortSignal): Promise<string> {
    const entries = await this.#entries();
    const keyword = keywordScores(
      query,
      entries.map(({ doc }) => doc),
    );
    const ranked = byScore(entries, keyword, 0);

    let how = "keyword match, as no Jev key is set";
    if (this.#model && ranked.length > 0) {
      const candidates = ranked.slice(0, MAX_FIND_CANDIDATES).map(({ entry }) => entry);
      const result = await this.#score(query, candidates, this.#findDeadlineMs, signal);
      if (result.ok) {
        return foundText("ranked by Jev", byScore(candidates, result.scores, FIND_THRESHOLD));
      }
      how = `keyword match, as ${result.problem}`;
    }
    return foundText(
      how,
      ranked.filter(({ score }) => score > 0),
    );
  }

  async #entries(): Promise<Entry[]> {
    const perRoot = await Promise.all(
      this.#client.roots.map(async (root) => (await this.#client.index(root)).map((doc) => ({ root, doc }))),
    );
    return perRoot.flat().filter(({ doc }) => doc.kind === "doc");
  }

  async #pointersFor(root: Root, file: string): Promise<Pointer[]> {
    const inside = pathInside(root, file);
    const [governing, index] = await Promise.all([
      this.#client.docsFor(root, file),
      this.#client.index(root),
    ]);
    const self = index.find((doc) => doc.path === inside);
    // Opening a doc directly counts as having been shown it.
    if (self?.kind === "doc") this.#delivered.add(`${root.name}:${self.path}`);

    const linked: Pointer[] = [];
    const whole: Pointer[] = [];
    for (const doc of governing) {
      const sections = linkedSections(doc, self, inside);
      if (sections.length === 0) whole.push(pointer({ root, doc }));
      for (const section of sections) {
        linked.push({
          ...pointer({ root, doc }),
          address: `${root.name}:${doc.path}#${section.id}`,
          tokens: section.tokens,
        });
      }
    }
    return [...linked, ...whole];
  }

  async #lineOrBody(entry: Entry): Promise<string> {
    const { root, doc } = entry;
    if (doc.meta.kind !== CAPABILITY_KIND || doc.tokens >= INLINE_BELOW_TOKENS) return line(pointer(entry));
    const { items } = await this.#client.read(root, [doc.path]);
    return `- ${address(entry)} (complete):\n${items[0]?.text?.trim() ?? ""}`;
  }

  async #resolve(target: string): Promise<{ root: Root; path: string }> {
    const { roots } = this.#client;
    const prefixed = roots.find((root) => target.startsWith(`${root.name}:`));
    if (prefixed) return { root: prefixed, path: target.slice(prefixed.name.length + 1) };
    const file = target.replace(/#.*$/, "").replace(/\.md$/, "");
    for (const root of roots) {
      if ((await this.#client.index(root)).some((doc) => doc.path === file)) return { root, path: target };
    }
    // Any file can be read, also one without links. `special` reports it if it does not exist.
    const [first] = roots;
    if (!first) throw new Error("no SPECial repository is available here");
    return { root: first, path: target };
  }

  /** Asks the model within a deadline that also holds for one that ignores its signal. */
  async #score(request: string, entries: Entry[], deadlineMs: number, signal?: AbortSignal): Promise<Scores> {
    if (!this.#model) return { ok: false, problem: "no model" };
    const controller = new AbortController();
    const abort = () => controller.abort(new Error("cancelled"));
    const timer = setTimeout(
      () => controller.abort(new Error(`no answer within ${deadlineMs} ms`)),
      deadlineMs,
    );
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    });
    // Rejecting after the race is over must not count as unhandled.
    aborted.catch(() => {});
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
      const cards = entries.map((entry) => ({ name: entry.doc.path, summary: entry.doc.summary }));
      const scores = await Promise.race([this.#model.score(request, cards, controller.signal), aborted]);
      if (scores.length !== entries.length) throw new Error("wrong number of answers");
      return { ok: true, scores };
    } catch (error) {
      return { ok: false, problem: `Jev failed: ${message(error)}` };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  /** Whether an address, or the whole doc around a section, has been shown. */
  #isDelivered(candidate: string): boolean {
    return this.#delivered.has(candidate) || this.#delivered.has(candidate.replace(/#.*$/, ""));
  }
}

/** Order among top-level cards, or undefined for a doc that is not one. */
function cardRank(doc: Doc): number | undefined {
  if (doc.meta.kind === CAPABILITY_KIND) return 0;
  if (doc.meta.scope === "root") return 1;
  if (doc.meta.scope === "L0") return 2;
  return undefined;
}

/** Sections of `doc` tied to the file by a link in either direction. */
function linkedSections(doc: Doc, file: Doc | undefined, filePath: string | undefined): Doc["sections"] {
  const ids = new Set<string>();
  for (const { target } of file?.links ?? []) {
    const [path, id] = target.split("#");
    if (path === doc.path && id) ids.add(id);
  }
  for (const { target, local } of doc.links) {
    if (local && target.split("#")[0] === filePath) ids.add(local);
  }
  return doc.sections.filter((section) => ids.has(section.id));
}

function byScore(entries: Entry[], scores: number[], atLeast: number): { entry: Entry; score: number }[] {
  return entries
    .map((entry, i) => ({ entry, score: scores[i] ?? 0 }))
    .filter(({ score }) => score >= atLeast)
    .sort((a, b) => b.score - a.score);
}

function words(value: string): string[] {
  return value.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
}

/** Matches in the path count most, then the summary, then section ids. Words that many docs share count less. */
function keywordScores(query: string, docs: Doc[]): number[] {
  const fields = docs.map((doc) => [
    { weight: 3, words: words(doc.path) },
    { weight: 2, words: words(doc.summary) },
    { weight: 1, words: words(doc.sections.map(({ id }) => id).join(" ")) },
  ]);
  const scores = docs.map(() => 0);
  for (const term of new Set(words(query))) {
    const matches = fields.map((ofDoc) =>
      ofDoc.reduce(
        (sum, field) => sum + (field.words.some((word) => sameStem(word, term)) ? field.weight : 0),
        0,
      ),
    );
    const rarity = Math.log(1 + docs.length / Math.max(1, matches.filter((match) => match > 0).length));
    for (const [i, match] of matches.entries()) scores[i] = (scores[i] ?? 0) + match * rarity;
  }
  return scores;
}

/** Whether words differ in their ending only, as "coordinate" and "coordinating" do, but "commit" and "common" do not. */
function sameStem(a: string, b: string): boolean {
  if (a === b) return true;
  const needed = Math.max(4, Math.min(a.length, b.length) - 1);
  return a.length >= needed && b.length >= needed && a.slice(0, needed) === b.slice(0, needed);
}

function foundText(how: string, found: { entry: Entry }[]): string {
  if (found.length === 0) return `No docs match (${how}).`;
  const lines = found.slice(0, MAX_FOUND).map(({ entry }) => line(pointer(entry)));
  return [`[${how}; open with docs_read]`, ...lines].join("\n");
}

const address = ({ root, doc }: Entry) => `${root.name}:${doc.path}`;

const pointer = (entry: Entry): Pointer => ({
  address: address(entry),
  tokens: entry.doc.tokens,
  summary: entry.doc.summary,
});

function line({ address, tokens, summary }: Pointer): string {
  const flat = summary.replace(/\s+/g, " ").trim();
  const short = flat.length > MAX_SUMMARY_CHARS ? `${flat.slice(0, MAX_SUMMARY_CHARS)}…` : flat;
  return `- ${address} (${tokens}t): ${short}`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
