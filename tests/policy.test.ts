import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRemoteAllowed, loadPolicy, policyPath, setProjectAccess } from "../src/policy.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "context-router-policy-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true });
});

it("defaults to per-project allowlist and persists allow/deny decisions", () => {
  const file = policyPath(dir);
  const project = join(dir, "repo.app");

  expect(isRemoteAllowed(loadPolicy(file), project).allowed).toBe(false);

  setProjectAccess(file, project, "allow");
  expect(isRemoteAllowed(loadPolicy(file), project).allowed).toBe(true);

  setProjectAccess(file, project, "deny");
  expect(isRemoteAllowed(loadPolicy(file), project).allowed).toBe(false);
});

it("honors global remote modes (all and off) with per-project deny precedence", () => {
  const project = join(dir, "repo.secret");
  expect(isRemoteAllowed({ remote: "all" }, project).allowed).toBe(true);
  expect(isRemoteAllowed({ remote: "all", deny: [project] }, project).allowed).toBe(false);
  expect(isRemoteAllowed({ remote: "off", allow: [project] }, project).allowed).toBe(false);
});
