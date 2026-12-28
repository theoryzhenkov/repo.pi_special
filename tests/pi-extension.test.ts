/** The extension in a real Pi process, with a scripted chat model and a scripted Jev on one local server. */

import { afterEach, beforeEach, expect, it } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFixture, type Fixture } from "./fixture.ts";

const ROOT = join(import.meta.dir, "..");
/** Set to test an installed copy, such as the one that Nix builds. */
const EXTENSION = process.env.PI_SPECIAL_EXTENSION || join(ROOT, "src/pi-extension.ts");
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
let pi: Bun.Subprocess<"pipe", "pipe", "inherit"> | undefined;
let output: string;

beforeEach(() => {
  fixture = createFixture();
  chats = [];
  jevCalls = [];
  output = "";
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: answer });
  const agentDir = agentPath("");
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
    join(agentDir, "pi-special.json"),
    JSON.stringify({ remote: "allowlist", allow: [fixture.project] }),
  );
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["+codemode"] }));
});

const agentPath = (path: string) => join(fixture.dir, "agent", path);

function startPi(env: Record<string, string> = {}): void {
  const args = ["--mode", "rpc", "-e", EXTENSION, "--provider", "fake", "--model", "fake"];
  const started = Bun.spawn([join(ROOT, "node_modules/.bin/pi"), ...args], {
    cwd: fixture.project,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentPath(""),
      PI_OFFLINE: "1",
      PLAYBOOK_DOCS: "",
      JEV_API_KEY: "",
      TYPESAFE_API_KEY: "",
      PI_SPECIAL_CLASSIFIER: "",
      PI_SPECIAL_POLICY: "",
      ...env,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  pi = started;
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of started.stdout) output += decoder.decode(chunk, { stream: true });
  })();
}

afterEach(async () => {
  pi?.kill("SIGKILL");
  await pi?.exited;
  pi = undefined;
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

/** Sends a prompt or a slash command, and waits until Pi has written `awaited` once more. */
async function prompt(message: string, awaited = '"type":"agent_settled"'): Promise<void> {
  const seen = () => output.split(awaited).length;
  const before = seen();
  pi?.stdin.write(`${JSON.stringify({ type: "prompt", message })}\n`);
  pi?.stdin.flush();
  const deadline = Date.now() + TIMEOUT_MS / 2;
  while (seen() === before) {
    if (Date.now() > deadline) throw new Error(`Pi did not finish:\n${output}`);
    await Bun.sleep(10);
  }
}

it(
  "adds the relevant card to the prompt and the governing docs to the file's result, statelessly on each turn",
  async () => {
    startPi();
    await prompt("read the token file");
    expect(jevCalls).toHaveLength(1);
    expect(JSON.stringify(chats[0])).toContain("0.95, complete");
    expect(JSON.stringify(chats[0])).toContain("Call join first");
    const result = JSON.stringify(chats[1]?.at(-1));
    expect(result).toContain("pub struct Token");
    expect(result).toContain("project:docs/L1-auth#token-schema");
    expect(result).toContain("playbook:languages/L1-rust");

    await prompt("read the token file once more");
    expect(jevCalls).toHaveLength(2);
    const last = JSON.stringify(chats.at(-1));
    expect(last.split("Call join first")).toHaveLength(3);
    expect(last.split("[docs for this file")).toHaveLength(3);
  },
  TIMEOUT_MS,
);

it(
  "keeps the hint out of the file a script reads, and adds it to the script's own result",
  async () => {
    startPi();
    await prompt("read the token file in a script");
    const result = JSON.stringify(chats[1]?.at(-1));
    const { length } = await Bun.file(join(fixture.project, "src/token.rs")).text();
    expect(result).toMatch(new RegExp(`length[^0-9]+${length}[^0-9]`));
    expect(result).toContain("project:docs/L1-auth#token-schema");
  },
  TIMEOUT_MS,
);

it(
  "stops asking the classifier once the project is denied",
  async () => {
    startPi();
    await prompt("/special deny", "classifier denied for");
    expect(JSON.parse(readFileSync(agentPath("pi-special.json"), "utf8"))).toEqual({
      remote: "allowlist",
      allow: [],
      deny: [fixture.project],
    });
    await prompt("hello");
    expect(jevCalls).toHaveLength(0);
  },
  TIMEOUT_MS,
);

it(
  "warns about missing Playbook docs only when PLAYBOOK_DOCS names them",
  async () => {
    rmSync(fixture.playbook, { recursive: true });
    startPi();
    await prompt("hello");
    expect(output).not.toContain("No Playbook docs");
    pi?.kill("SIGKILL");
    await pi?.exited;

    startPi({ PLAYBOOK_DOCS: "/nonexistent/docs" });
    await prompt("hello");
    expect(output).toContain("No Playbook docs: /nonexistent/docs");
  },
  TIMEOUT_MS,
);

it(
  "sends nothing to another classifier when the configured one is unknown, and says so",
  async () => {
    startPi({ PI_SPECIAL_CLASSIFIER: "other/model" });
    await prompt("hello");
    expect(jevCalls).toHaveLength(0);
    expect(output).toContain("docs: classifier off: Pi has no classifier");
    await prompt("/special status", "): classifier off: Pi has no classifier");
  },
  TIMEOUT_MS,
);
