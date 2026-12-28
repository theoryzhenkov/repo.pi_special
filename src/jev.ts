/** The semantic router's model: an interface the router depends on, and TypeSafe's Jev behind it. */

export interface Card {
  name: string;
  summary: string;
}

export interface DecisionModel {
  /**
   * The probability, from 0 to 1, that someone working on `request` should consult each card, in the order of
   * `cards`. Rejects on failure and when `signal` aborts; the router owns the deadline and the fallback.
   */
  score(request: string, cards: Card[], signal: AbortSignal): Promise<number[]>;
}

export interface JevConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

/** Pinned rather than `jev-latest`: a threshold tuned on one version need not suit the next. */
const DEFAULT_MODEL = "jev-1.16.0";
const DEFAULT_BASE_URL = "https://api.typesafe.ai";
/** Enough for any typed prompt. A pasted log beyond it adds latency, not meaning. */
const MAX_REQUEST_CHARS = 16_000;

const QUESTION = "Should a coding agent consult `document` before working on `request`?";
const CRITERIA = {
  true: "The request uses, changes, or asks about something that the document covers",
  false: "The document is about something else, or shares only general vocabulary with the request",
};

/** Undefined without a key, which turns semantic routing off. */
export function jevConfigFromEnv(env: Record<string, string | undefined>): JevConfig | undefined {
  const apiKey = env.JEV_API_KEY || env.TYPESAFE_API_KEY;
  if (!apiKey) return undefined;
  return {
    apiKey,
    baseUrl: env.JEV_BASE_URL || DEFAULT_BASE_URL,
    model: env.JEV_MODEL || DEFAULT_MODEL,
  };
}

export class JevClient implements DecisionModel {
  readonly #config: JevConfig;

  constructor(config: JevConfig) {
    this.#config = config;
  }

  /** One request, with one yes/no question ("noul") per card. */
  async score(request: string, cards: Card[], signal: AbortSignal): Promise<number[]> {
    const questions = Object.fromEntries(
      cards.map((card, i) => [
        questionId(i),
        { type: "noul", instructions: { document: card, question: QUESTION }, criteria: CRITERIA },
      ]),
    );
    const response = await fetch(new URL("/v1/systemone", this.#config.baseUrl), {
      method: "POST",
      headers: { authorization: `Bearer ${this.#config.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: this.#config.model,
        state: { request: request.slice(0, MAX_REQUEST_CHARS) },
        questions,
      }),
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    const reply = (await response.json()) as { answers?: Record<string, { noul?: unknown } | undefined> };
    return cards.map((_, i) => {
      const probability = reply?.answers?.[questionId(i)]?.noul;
      if (typeof probability !== "number" || !(probability >= 0 && probability <= 1)) {
        throw new Error("unexpected answer format");
      }
      return probability;
    });
  }
}

const questionId = (index: number) => `card_${index}`;
