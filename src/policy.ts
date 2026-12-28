/** Per-project policy for sending prompts and project summaries to a remote classifier. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type RemotePolicy = "allowlist" | "all" | "off";

export interface RouterPolicyFile {
  remote?: RemotePolicy;
  allow?: string[];
  deny?: string[];
}

export interface ProjectDecision {
  allowed: boolean;
  reason?: string;
}

export function policyPath(agentDir: string): string {
  return join(agentDir, "context-router.json");
}

export function loadPolicy(path: string): RouterPolicyFile {
  if (!existsSync(path)) return { remote: "allowlist", allow: [], deny: [] };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as RouterPolicyFile;
    return {
      remote: raw.remote === "all" || raw.remote === "off" ? raw.remote : "allowlist",
      allow: Array.isArray(raw.allow) ? raw.allow.filter((s): s is string => typeof s === "string") : [],
      deny: Array.isArray(raw.deny) ? raw.deny.filter((s): s is string => typeof s === "string") : [],
    };
  } catch {
    return { remote: "allowlist", allow: [], deny: [] };
  }
}

export function savePolicy(path: string, policy: RouterPolicyFile): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(policy, null, 2)}\n`);
}

export function isRemoteAllowed(policy: RouterPolicyFile, projectDir: string): ProjectDecision {
  const mode = policy.remote ?? "allowlist";
  if (mode === "off") return { allowed: false, reason: "classifier off" };
  const target = resolve(projectDir);
  if (policy.deny?.some((dir) => resolve(dir) === target)) {
    return { allowed: false, reason: "classifier denied for this project" };
  }
  if (mode === "all") return { allowed: true };
  if (policy.allow?.some((dir) => resolve(dir) === target)) return { allowed: true };
  return { allowed: false, reason: "run /context-router allow to enable classifier here" };
}

export function setProjectAccess(
  path: string,
  projectDir: string,
  decision: "allow" | "deny",
): RouterPolicyFile {
  const policy = loadPolicy(path);
  const target = resolve(projectDir);
  const allow = (policy.allow ?? []).filter((d) => resolve(d) !== target);
  const deny = (policy.deny ?? []).filter((d) => resolve(d) !== target);
  if (decision === "allow") allow.push(target);
  else deny.push(target);
  const next: RouterPolicyFile = { remote: policy.remote ?? "allowlist", allow, deny };
  savePolicy(path, next);
  return next;
}
