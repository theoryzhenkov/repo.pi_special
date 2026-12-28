/** Pi glue: connects Pi's events, tools, per-project policy, and modelRegistry.classify() to the router. */

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type Card, type DecisionModel, JevClient, jevConfigFromEnv } from "./jev.ts";
import { isRemoteAllowed, loadPolicy, policyPath, setProjectAccess } from "./policy.ts";
import { type Routed, Router } from "./router.ts";
import { findProjectRoot, hasConfig, type Root, SpecialClient } from "./special.ts";

/** Names the injected messages, the saved state, and the footer status. */
const TYPE = "context-router";
const FILE_TOOLS = new Set(["read", "edit", "write"]);
const DEFAULT_MAX_TOKENS = 4_000;
const MAX_REQUEST_CHARS = 16_000;

const BOOL_CRITERIA = {
  true: "The request uses, changes, or asks about something that the document covers",
  false: "The document is about something else, or shares only general vocabulary with the request",
};

interface Saved {
  delivered: string[];
}

export default function contextRouter(pi: ExtensionAPI): void {
  let router: Router | undefined;
  let saved = "";
  let projectDir = "";
  let policyFile = "";
  /** Hints from calls made inside another tool, such as codemode, by the ID of that tool's call. */
  const nestedHints = new Map<string, string[]>();

  const save = () => {
    const delivered = router?.delivered ?? [];
    if (JSON.stringify(delivered) === saved) return;
    saved = JSON.stringify(delivered);
    pi.appendEntry(TYPE, { delivered } satisfies Saved);
  };

  const restore = (ctx: ExtensionContext) => {
    const delivered = deliveredOnBranch(ctx);
    saved = JSON.stringify(delivered);
    router?.restore(delivered);
  };

  const report = (ctx: ExtensionContext, { problem }: Routed) =>
    ctx.ui.setStatus(TYPE, problem && `docs: ${problem}`);

  const initRouter = async (ctx: ExtensionContext) => {
    projectDir = findProjectRoot(ctx.cwd) ?? resolve(ctx.cwd);
    policyFile = process.env.CONTEXT_ROUTER_POLICY || policyPath(getAgentDir());
    const policy = loadPolicy(policyFile);
    const access = isRemoteAllowed(policy, projectDir);
    const model = access.allowed ? await resolveDecisionModel(ctx, process.env) : undefined;
    router = new Router({
      client: new SpecialClient(findRoots(ctx), process.env.SPECIAL_BIN || "special"),
      model,
    });
    ctx.ui.setStatus(TYPE, access.allowed ? undefined : `docs: ${access.reason}`);
    restore(ctx);
  };

  pi.on("session_start", async (_event, ctx) => {
    await initRouter(ctx);
  });
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("session_compact", (_event, ctx) => restore(ctx));

  pi.on("before_agent_start", async (event, ctx) => {
    if (!router) return;
    const text = extractTriggerText(event);
    if (!text) return;
    const routed = await router.pushForPrompt(text, ctx.signal);
    if (routed.problem) report(ctx, routed);
    if (!routed.text) return;
    save();
    return { message: { customType: TYPE, content: routed.text, display: true } };
  });

  pi.on("tool_result", async (event, ctx) => {
    const hints = nestedHints.get(event.toolCallId) ?? [];
    nestedHints.delete(event.toolCallId);
    const path = event.input.path;
    if (router && FILE_TOOLS.has(event.toolName) && !event.isError && typeof path === "string") {
      const routed = await router.hintForFile(absolutePath(path, ctx.cwd));
      if (routed.problem) report(ctx, routed);
      if (routed.text) hints.push(routed.text);
      save();
    }
    if (hints.length === 0) return;
    if (event.parentToolCallId) {
      // This result goes to a script, which must get the file and nothing else.
      const waiting = nestedHints.get(event.parentToolCallId) ?? [];
      nestedHints.set(event.parentToolCallId, [...waiting, ...hints]);
      return;
    }
    return {
      content: [...event.content, { type: "text", text: hints.join("\n") }],
      ...(event.structuredContent !== undefined && { structuredContent: event.structuredContent }),
    };
  });
  pi.on("agent_end", () => nestedHints.clear());

  pi.registerCommand("context-router", {
    description: "Allow, deny, or inspect remote classifier routing for this project",
    handler: async (args, ctx) => {
      const cmd = args.trim().toLowerCase() || "status";
      if (cmd === "allow" || cmd === "deny") {
        setProjectAccess(policyFile, projectDir, cmd);
        await initRouter(ctx);
        ctx.ui.notify(`context-router: ${cmd}ed classifier for ${projectDir}`, "info");
        return;
      }
      const policy = loadPolicy(policyFile);
      const access = isRemoteAllowed(policy, projectDir);
      ctx.ui.notify(
        `context-router (${projectDir}): ${access.allowed ? "enabled" : access.reason} [policy: ${policyFile}]`,
        "info",
      );
    },
  });

  pi.registerTool({
    name: "docs_read",
    label: "Read docs",
    description:
      "Read documentation by address: a doc (playbook:relay/L0-relay), one section (project:docs/L1-auth#tokens), " +
      "or a code region (project:src/auth.rs#refresh). Pointers and docs_find give addresses with token counts. " +
      "Output beyond 50KB or 2000 lines is cut.",
    promptSnippet: "Read docs, or single sections of them, by address",
    promptGuidelines: [
      "Use docs_read on a section address (path#id) rather than a whole doc when the section is enough.",
    ],
    parameters: Type.Object({
      targets: Type.Array(Type.String(), { minItems: 1, description: "Addresses to read" }),
      depth: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 5, description: "Also read linked docs, this many hops away" }),
      ),
      max_tokens: Type.Optional(
        Type.Integer({
          minimum: 0,
          description: `Limit for linked docs (default ${DEFAULT_MAX_TOKENS}). Targets are always returned`,
        }),
      ),
      paths: Type.Optional(Type.Boolean({ description: "List addresses and token counts without the text" })),
    }),
    async execute(_id, params, signal) {
      if (!router) throw new Error("The session has not started");
      const text = await router.read(params.targets, {
        depth: params.depth,
        maxTokens: params.max_tokens ?? DEFAULT_MAX_TOKENS,
        paths: params.paths,
        signal,
      });
      save();
      const cut = truncateHead(text);
      const note = cut.truncated
        ? `\n\n[Cut at ${cut.outputLines} of ${cut.totalLines} lines. Read sections instead: paths=true lists sizes.]`
        : "";
      return { content: [{ type: "text", text: cut.content + note }], details: undefined };
    },
  });

  pi.registerTool({
    name: "docs_find",
    label: "Find docs",
    description:
      "Find documentation about tools, conventions, or this project. Returns addresses for docs_read, with summaries.",
    promptSnippet: "Find docs about tools, conventions, or this project",
    promptGuidelines: ["Use docs_find before guessing how a shared tool or project convention works."],
    parameters: Type.Object({
      query: Type.String({ description: "What you want to know or do" }),
    }),
    async execute(_id, params, signal) {
      if (!router) throw new Error("The session has not started");
      const text = await router.find(params.query, signal);
      return { content: [{ type: "text", text }], details: undefined };
    },
  });
}

/** Extract prompt text from user prompts and custom turns (e.g. relay/mcp-events deliveries). */
function extractTriggerText(
  event:
    | { messageType: "user"; prompt: string }
    | { messageType: "custom"; message: { customType: string; content: unknown } },
): string | undefined {
  if (event.messageType === "user") return event.prompt;
  if (event.message.customType === TYPE) return undefined;
  const content = event.message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = content
      .filter((b): b is { type: string; text?: string } => typeof b === "object" && b !== null)
      .map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : ""))
      .filter(Boolean);
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  return undefined;
}

/**
 * Resolve a classifier model from Pi's modelRegistry first so Pi owns keys, providers, and cost tracking.
 * Falls back to direct JevClient when JEV_API_KEY is explicitly configured and no Pi classifier is available.
 */
async function resolveDecisionModel(
  ctx: ExtensionContext,
  env: Record<string, string | undefined>,
): Promise<DecisionModel | undefined> {
  const registry = ctx.modelRegistry;
  const spec = env.CONTEXT_ROUTER_CLASSIFIER?.trim();
  let model = spec ? lookupClassifierSpec(registry, spec) : undefined;

  if (!model) {
    const available = await registry.getAvailableOfType("classifier");
    model =
      available.find((m) => m.provider === "typesafe" && m.id === "jev-1.16.0") ??
      available.find((m) => m.provider === "typesafe" && m.id === "jev-latest") ??
      available.find((m) => m.provider === "typesafe") ??
      available[0];
  }

  if (model) {
    const selected = model;
    return {
      async score(request: string, cards: Card[], signal: AbortSignal): Promise<number[]> {
        const questions = Object.fromEntries(
          cards.map((card, i) => [
            `card_${i}`,
            {
              type: "bool" as const,
              instructions: `Should a coding agent consult document "${card.name}" (${card.summary}) before working on request?`,
              criteria: BOOL_CRITERIA,
            },
          ]),
        );
        const result = await registry.classify(
          selected,
          { state: { request: request.slice(0, MAX_REQUEST_CHARS) }, questions },
          { signal },
        );
        if (result.stopReason !== "stop") {
          throw new Error(result.errorMessage || result.stopReason);
        }
        return cards.map((_, i) => {
          const ans = result.answers[`card_${i}`];
          if (ans?.type !== "bool" || !(ans.probability >= 0 && ans.probability <= 1)) {
            throw new Error("unexpected answer format");
          }
          return ans.probability;
        });
      },
    };
  }

  const jev = jevConfigFromEnv(env);
  return jev ? new JevClient(jev) : undefined;
}

function lookupClassifierSpec(registry: ExtensionContext["modelRegistry"], spec: string) {
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash === spec.length - 1) return undefined;
  return registry.getModelOfType("classifier", spec.slice(0, slash), spec.slice(slash + 1));
}

/** The project's docs come first, so that they win when an address without a prefix fits both. */
function findRoots(ctx: ExtensionContext): Root[] {
  const roots: Root[] = [];
  const project = findProjectRoot(ctx.cwd);
  // Summaries go into the prompt unasked, so an untrusted folder does not get to supply them.
  if (project && ctx.isProjectTrusted()) roots.push({ name: "project", dir: project, global: false });
  const playbook = process.env.PLAYBOOK_DOCS || join(getAgentDir(), "docs");
  if (hasConfig(playbook)) roots.push({ name: "playbook", dir: playbook, global: true });
  else ctx.ui.notify(`No Playbook docs: ${playbook} has no special.conf.toml`, "warning");
  return roots;
}

/** What the model can still see: anything before the last compaction is gone, and may be shown again. */
function deliveredOnBranch(ctx: ExtensionContext): string[] {
  let delivered: string[] = [];
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type === "compaction") delivered = [];
    if (entry.type === "custom" && entry.customType === TYPE) delivered = (entry.data as Saved).delivered;
  }
  return delivered;
}

/** Accepts what Pi's file tools accept. */
function absolutePath(path: string, cwd: string): string {
  const plain = path.replace(/^@/, "").replace(/^~(?=\/|$)/, homedir());
  return resolve(cwd, plain);
}
