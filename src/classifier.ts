/**
 * The semantic router's model: an interface the router depends on, and two implementations. Pi's model registry
 * is preferred, as Pi then owns keys, providers, and cost tracking. `JevClient` calls TypeSafe directly.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type ModelRegistry = ExtensionContext["modelRegistry"];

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

/** `problem` says why there is no model although one was asked for. Neither is set when none is configured. */
export type ResolvedModel = { model?: DecisionModel; problem?: string };

/**
 * The classifier that `PI_SPECIAL_CLASSIFIER` names and no other, as prompts must not go to a provider nobody
 * chose. Without that setting, the best one Pi has, else Jev over HTTP if a key for it is set.
 */
export async function resolveDecisionModel(
  registry: ModelRegistry,
  env: Record<string, string | undefined>,
): Promise<ResolvedModel> {
  const spec = env.PI_SPECIAL_CLASSIFIER?.trim();
  if (spec) {
    const chosen = lookupClassifierSpec(registry, spec);
    if (!chosen) return { problem: `classifier off: Pi has no classifier "${spec}" (PI_SPECIAL_CLASSIFIER)` };
    return { model: piClassifier(registry, chosen) };
  }
  const available = await registry.getAvailableOfType("classifier");
  const best =
    available.find((m) => m.provider === "typesafe" && m.id === DEFAULT_MODEL) ??
    available.find((m) => m.provider === "typesafe" && m.id === "jev-latest") ??
    available.find((m) => m.provider === "typesafe") ??
    available[0];
  if (best) return { model: piClassifier(registry, best) };
  const jev = jevConfigFromEnv(env);
  return jev ? { model: new JevClient(jev) } : {};
}

function lookupClassifierSpec(registry: ModelRegistry, spec: string) {
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash === spec.length - 1) return undefined;
  return registry.getModelOfType("classifier", spec.slice(0, slash), spec.slice(slash + 1));
}

/** Asks a classifier from Pi's registry one yes/no question per card, in a single call. */
export function piClassifier(
  registry: ModelRegistry,
  model: Parameters<ModelRegistry["classify"]>[0],
): DecisionModel {
  return {
    async score(request, cards, signal) {
      const questions = Object.fromEntries(
        cards.map((card, i) => [
          questionId(i),
          {
            type: "bool" as const,
            instructions: `Should a coding agent consult document "${card.name}" (${card.summary}) before working on request?`,
            criteria: CRITERIA,
          },
        ]),
      );
      const result = await registry.classify(
        model,
        { state: { request: request.slice(0, MAX_REQUEST_CHARS) }, questions },
        { signal },
      );
      if (result.stopReason !== "stop") throw new Error(result.errorMessage || result.stopReason);
      return cards.map((_, i) => {
        const answer = result.answers[questionId(i)];
        if (answer?.type !== "bool" || !(answer.probability >= 0 && answer.probability <= 1)) {
          throw new Error("unexpected answer format");
        }
        return answer.probability;
      });
    },
  };
}
