/** The extension in a real Pi process, with a scripted chat model and a scripted Jev on one local server. */

import { afterEach, beforeEach, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFixture, type Fixture, SPECIAL_BIN } from "./fixture.ts";

const ROOT = join(import.meta.dir, "..");
const TIMEOUT_MS = 30_000;

const SCRIPT = 'const file = await tools.read({ path: "src/token.rs" }); return { length: file.length };';

type Json = Record<string, unknown>;
interface Message {
  role: string;
  content: unknown;
}

let fixture: Fixture;
let server: Bun.Server<undefined>;
let chats: Message[][];
let jevCalls: Json[];
let pi: Bun.Subprocess<"pipe", "pipe", "inherit">;
let output: string;

beforeEach(() => {
  fixture = createFixture();
  chats = [];
  jevCalls = [];
  output = "";
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: answer });
  const agentDir = join(fixture.dir, "agent");
  const provider = {
    baseUrl: `${server.url.origin}/v1`,
    api: "openai-completions",
    apiKey: "none",
    models: [{ id: "fake" }],
  };
  const classifierProvider = {
    baseUrl: `${server.url.origin}/v1`,
    apiKey: "test",
    models: [
      {
        id: "jev-1.16.0",
        type: "classifier",
        api: "typesafe-system-one",
        contextWindow: 64000,
        input: ["text"],
      },
    ],
  };
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({ providers: { fake: provider, typesafe: classifierProvider } }),
  );
  writeFileSync(
    join(agentDir, "context-router.json"),
    JSON.stringify({ remote: "allowlist", allow: [fixture.project] }),
  );
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["+codemode"] }));
  const args = [
    "--mode",
    "rpc",
    "-e",
    join(ROOT, "src/pi-extension.ts"),
    "--provider",
    "fake",
    "--model",
    "fake",
  ];
  pi = Bun.spawn([join(ROOT, "node_modules/.bin/pi"), ...args], {
    cwd: fixture.project,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: "1",
      SPECIAL_BIN,
      PLAYBOOK_DOCS: "",
      JEV_API_KEY: "",
      TYPESAFE_API_KEY: "",
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of pi.stdout) output += decoder.decode(chunk, { stream: true });
  })();
});

afterEach(async () => {
  pi.kill("SIGKILL");
  await pi.exited;
  await server.stop(true);
  fixture.remove();
});

/** Rates only the relay card as relevant. The chat model reads a file when asked to, and otherwise says "ok". */
async function answer(request: Request): Promise<Response> {
  const body = (await request.json()) as Json;
  if (new URL(request.url).pathname === "/v1/systemone") {
    jevCalls.push(body);
    const questions = Object.entries(body.questions as Record<string, unknown>);
    const noul = (question: unknown) => (JSON.stringify(question).includes("L0-relay") ? 0.95 : 0.02);
    const answers = questions.map(([id, question]) => [id, { type: "noul", noul: noul(question) }]);
    return Response.json({ model: "jev", answers: Object.fromEntries(answers), usage: {} });
  }
  const messages = body.messages as Message[];
  chats.push(messages);
  // The extension's own message may follow the prompt, so look at everything since the last answer.
  const unanswered = messages.slice(messages.findLastIndex(({ role }) => role === "assistant") + 1);
  const wantsFile = messages.at(-1)?.role !== "tool" && JSON.stringify(unanswered).includes("read the token");
  const scripted = JSON.stringify(unanswered).includes("in a script");
  const tool = scripted
    ? { name: "codemode", arguments: JSON.stringify({ code: SCRIPT }) }
    : { name: "read", arguments: JSON.stringify({ path: "src/token.rs" }) };
  const call = { index: 0, id: `call-${chats.length}`, type: "function", function: tool };
  const chunk = (delta: Json, finish_reason: string | null) =>
    `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "fake", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  const delta = wantsFile ? { tool_calls: [call] } : { content: "ok" };
  return new Response(
    chunk({ role: "assistant", ...delta }, null) +
      chunk({}, wantsFile ? "tool_calls" : "stop") +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function prompt(message: string): Promise<void> {
  const settled = () => output.split('"type":"agent_settled"').length;
  const before = settled();
  pi.stdin.write(`${JSON.stringify({ type: "prompt", message })}\n`);
  pi.stdin.flush();
  const deadline = Date.now() + TIMEOUT_MS / 2;
  while (settled() === before) {
    if (Date.now() > deadline) throw new Error(`Pi did not finish:\n${output}`);
    await Bun.sleep(10);
  }
}

it(
  "adds the relevant card to the prompt and the governing docs to the file's result, each once",
  async () => {
    await prompt("read the token file");
    expect(jevCalls).toHaveLength(1);
    expect(JSON.stringify(chats[0])).toContain("Call join first");
    const result = JSON.stringify(chats[1]?.at(-1));
    expect(result).toContain("pub struct Token");
    expect(result).toContain("project:docs/L1-auth#token-schema");
    expect(result).toContain("playbook:languages/L1-rust");

    await prompt("read the token file once more");
    expect(jevCalls).toHaveLength(2);
    const last = JSON.stringify(chats.at(-1));
    expect(last.split("Call join first")).toHaveLength(2);
    expect(last.split("[docs for this file")).toHaveLength(2);
  },
  TIMEOUT_MS,
);

it(
  "keeps the hint out of the file a script reads, and adds it to the script's own result",
  async () => {
    await prompt("read the token file in a script");
    const result = JSON.stringify(chats[1]?.at(-1));
    const { length } = await Bun.file(join(fixture.project, "src/token.rs")).text();
    expect(result).toMatch(new RegExp(`length[^0-9]+${length}[^0-9]`));
    expect(result).toContain("project:docs/L1-auth#token-schema");
  },
  TIMEOUT_MS,
);
