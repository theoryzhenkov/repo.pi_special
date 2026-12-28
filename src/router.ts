/** Decides which docs an agent hears about, and when. Holds one session's state; knows nothing about any harness. */

import type { DecisionModel } from "./classifier.ts";
import type { DocItem, DocSource, ReadOptions } from "./source.ts";

export interface RouterOptions {
  source: DocSource;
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

type Scores = { ok: true; scores: number[] } | { ok: false; problem: string };

export class Router {
  readonly #source: DocSource;
  readonly #model: DecisionModel | undefined;
  readonly #threshold: number;
  readonly #maxCards: number;
  readonly #promptDeadlineMs: number;
  readonly #findDeadlineMs: number;
  /** Addresses the agent has been shown or has read. */
  #delivered = new Set<string>();
  #checkedFiles = new Set<string>();

  constructor(options: RouterOptions) {
    this.#source = options.source;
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
      const { items } = await this.#source.read({ forFile: file });
      // Filtering and marking happen without an await between them, so parallel calls cannot repeat a pointer.
      for (const { address, depth, kind } of items) {
        // Opening a doc directly counts as having been shown it.
        if (depth === 0 && kind === "doc") this.#delivered.add(address);
      }
      const fresh = items.filter(({ address, depth }) => depth > 0 && !this.#isDelivered(address));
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
      const all = (await this.#docs(signal)).filter((doc) => cardRank(doc) !== undefined);
      all.sort((a, b) => (cardRank(a) ?? 0) - (cardRank(b) ?? 0));
      const cards = all.filter(({ address }) => !this.#isDelivered(address)).slice(0, this.#maxCards);
      if (cards.length === 0) return {};
      const tooMany =
        all.length > this.#maxCards ? { problem: `${all.length} cards, limit ${this.#maxCards}` } : {};

      const result = await this.#score(prompt, cards, this.#promptDeadlineMs, signal);
      if (!result.ok) return { problem: result.problem };
      const chosen = byScore(cards, result.scores, this.#threshold).slice(0, MAX_PUSHED);
      if (chosen.length === 0) return tooMany;

      const lines = await Promise.all(chosen.map(({ doc }) => this.#lineOrBody(doc)));
      for (const { doc } of chosen) this.#delivered.add(doc.address);
      const heading = "[docs that may apply to this request; open with docs_read, ignore if they do not fit]";
      return { text: [heading, ...lines].join("\n"), ...tooMany };
    } catch (error) {
      return { problem: message(error) };
    }
  }

  /** Reads docs, sections, or code regions by address. Throws when a target does not exist. */
  async read(targets: string[], options: ReadOptions = {}): Promise<string> {
    const { items, omitted } = await this.#source.read({ targets }, options);
    const blocks: string[] = [];
    for (const { address, tokens, depth, text } of items) {
      const header = `${address} (${tokens}t${depth > 0 ? `, linked at depth ${depth}` : ""})`;
      blocks.push(text === undefined ? header : `=== ${header}\n${text.trimEnd()}`);
      if (text !== undefined) this.#delivered.add(address);
    }
    if (omitted.length > 0) {
      const names = omitted.map(({ address, tokens }) => `${address} (${tokens}t)`);
      blocks.push(`[left out by max_tokens: ${names.join(", ")}]`);
    }
    return blocks.join(options.content === false ? "\n" : "\n\n");
  }

  /** Lists the docs that best match a query, over every doc of every root. */
  async find(query: string, signal?: AbortSignal): Promise<string> {
    const docs = await this.#docs(signal);
    const ranked = byScore(docs, keywordScores(query, docs), 0);

    let how = "keyword match, as no classifier is enabled";
    if (this.#model && ranked.length > 0) {
      const candidates = ranked.slice(0, MAX_FIND_CANDIDATES).map(({ doc }) => doc);
      const result = await this.#score(query, candidates, this.#findDeadlineMs, signal);
      if (result.ok) {
        return foundText("ranked by classifier", byScore(candidates, result.scores, FIND_THRESHOLD));
      }
      how = `keyword match, as ${result.problem}`;
    }
    return foundText(
      how,
      ranked.filter(({ score }) => score > 0),
    );
  }

  async #docs(signal?: AbortSignal): Promise<DocItem[]> {
    const { items } = await this.#source.read({ all: true }, { signal });
    return items.filter(({ kind }) => kind === "doc");
  }

  async #lineOrBody(doc: DocItem): Promise<string> {
    if (doc.meta.kind !== CAPABILITY_KIND || doc.tokens >= INLINE_BELOW_TOKENS) return line(doc);
    const { items } = await this.#source.read({ targets: [doc.address] });
    return `- ${doc.address} (complete):\n${items[0]?.text?.trim() ?? ""}`;
  }

  /** Asks the model within a deadline that also holds for one that ignores its signal. */
  async #score(request: string, docs: DocItem[], deadlineMs: number, signal?: AbortSignal): Promise<Scores> {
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
      const cards = docs.map(({ path, summary }) => ({ name: path, summary }));
      const scores = await Promise.race([this.#model.score(request, cards, controller.signal), aborted]);
      if (scores.length !== docs.length) throw new Error("wrong number of answers");
      return { ok: true, scores };
    } catch (error) {
      return { ok: false, problem: `classifier failed: ${message(error)}` };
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
function cardRank(doc: DocItem): number | undefined {
  if (doc.meta.kind === CAPABILITY_KIND) return 0;
  if (doc.meta.scope === "root") return 1;
  if (doc.meta.scope === "L0") return 2;
  return undefined;
}

function byScore(docs: DocItem[], scores: number[], atLeast: number): { doc: DocItem; score: number }[] {
  return docs
    .map((doc, i) => ({ doc, score: scores[i] ?? 0 }))
    .filter(({ score }) => score >= atLeast)
    .sort((a, b) => b.score - a.score);
}

function words(value: string): string[] {
  return value.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
}

/** Matches in the path count most, then the summary, then section ids. Words that many docs share count less. */
function keywordScores(query: string, docs: DocItem[]): number[] {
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

function foundText(how: string, found: { doc: DocItem }[]): string {
  if (found.length === 0) return `No docs match (${how}).`;
  const lines = found.slice(0, MAX_FOUND).map(({ doc }) => line(doc));
  return [`[${how}; open with docs_read]`, ...lines].join("\n");
}

function line({ address, tokens, summary }: DocItem): string {
  const flat = summary.replace(/\s+/g, " ").trim();
  const short = flat.length > MAX_SUMMARY_CHARS ? `${flat.slice(0, MAX_SUMMARY_CHARS)}…` : flat;
  return `- ${address} (${tokens}t): ${short}`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
