/** The choice of a classifier, and the HTTP adapter against a local server that answers in the format of TypeSafe's published OpenAPI schema. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { JevClient, jevConfigFromEnv, resolveDecisionModel } from "../src/classifier.ts";

const CARDS = [
  { name: "relay/L0-relay", summary: "Coordinate agents" },
  { name: "page/L0-page", summary: "Publish a page" },
];

let server: Bun.Server<undefined>;
let respond: (body: Record<string, unknown>, request: Request) => Response | Promise<Response>;
let received: { path: string; authorization: string | null; body: Record<string, unknown> }[];

beforeEach(() => {
  received = [];
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const body = (await request.json()) as Record<string, unknown>;
      const authorization = request.headers.get("authorization");
      received.push({ path: new URL(request.url).pathname, authorization, body });
      return respond(body, request);
    },
  });
});

afterEach(() => server.stop(true));

const client = () => new JevClient({ apiKey: "k", baseUrl: server.url.origin, model: "jev-1.16.0" });
const signal = () => new AbortController().signal;

it("asks one noul question per card and returns the answers in card order", async () => {
  respond = () =>
    Response.json({
      model: "jev-1.16.0",
      answers: { card_1: { type: "noul", noul: 0.1 }, card_0: { type: "noul", noul: 0.9 } },
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  expect(await client().score("coordinate", CARDS, signal())).toEqual([0.9, 0.1]);
  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({
    path: "/v1/systemone",
    authorization: "Bearer k",
    body: {
      model: "jev-1.16.0",
      state: { request: "coordinate" },
      questions: { card_0: { type: "noul", instructions: { document: CARDS[0] } } },
    },
  });
});

it("rejects error statuses and malformed answers", async () => {
  respond = () => Response.json({ detail: "slow down" }, { status: 429 });
  await expect(client().score("x", CARDS, signal())).rejects.toThrow("HTTP 429");
  respond = () => Response.json({ answers: { card_0: { noul: 0.5 }, card_1: { noul: 7 } } });
  await expect(client().score("x", CARDS, signal())).rejects.toThrow("unexpected answer format");
});

it("stops waiting when aborted", async () => {
  respond = (_body, req) =>
    new Promise((resolve) => {
      req.signal.addEventListener("abort", () => resolve(new Response(null, { status: 499 })), {
        once: true,
      });
    });
  await expect(client().score("x", CARDS, AbortSignal.timeout(30))).rejects.toThrow();
});

it("reads its settings from the environment, and is off without a key", () => {
  expect(jevConfigFromEnv({ JEV_BASE_URL: "http://x" })).toBeUndefined();
  expect(jevConfigFromEnv({ TYPESAFE_API_KEY: "t" })).toEqual({
    apiKey: "t",
    baseUrl: "https://api.typesafe.ai",
    model: "jev-1.16.0",
  });
  expect(
    jevConfigFromEnv({ TYPESAFE_API_KEY: "t", JEV_API_KEY: "j", JEV_BASE_URL: "http://x" }),
  ).toMatchObject({ apiKey: "j", baseUrl: "http://x" });
});

describe("choice of a classifier", () => {
  /** Pi's registry with one classifier, which rates every card 0.8. Records which model was asked. */
  const registry = () => {
    const asked: string[] = [];
    const jev = { provider: "typesafe", id: "jev-1.16.0" };
    const fake = {
      getAvailableOfType: async () => [jev],
      getModelOfType: (_type: string, provider: string, id: string) =>
        provider === jev.provider && id === jev.id ? jev : undefined,
      classify: async (model: typeof jev) => {
        asked.push(`${model.provider}/${model.id}`);
        return { stopReason: "stop", answers: { card_0: { type: "bool", probability: 0.8 } } };
      },
    };
    return { asked, pi: fake as unknown as Parameters<typeof resolveDecisionModel>[0] };
  };

  it("uses the one that is named, and picks one when none is", async () => {
    for (const env of [{ PI_SPECIAL_CLASSIFIER: "typesafe/jev-1.16.0" }, {}]) {
      const { asked, pi } = registry();
      const { model, problem } = await resolveDecisionModel(pi, env);
      expect(problem).toBeUndefined();
      expect(await model?.score("x", CARDS.slice(0, 1), signal())).toEqual([0.8]);
      expect(asked).toEqual(["typesafe/jev-1.16.0"]);
    }
  });

  it("uses none when the named one is unknown or malformed, even if others are available", async () => {
    for (const name of ["other/model", "jev-1.16.0", "typesafe/"]) {
      const env = { PI_SPECIAL_CLASSIFIER: name, JEV_API_KEY: "k" };
      const { model, problem } = await resolveDecisionModel(registry().pi, env);
      expect(model).toBeUndefined();
      expect(problem).toContain(`Pi has no classifier "${name}"`);
    }
  });
});
