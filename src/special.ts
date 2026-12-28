/** Typed access to the `special` v0.3 CLI over one or more documentation roots. Knows nothing about any harness. */

import { execFile } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";

const SCHEMA = 2;
const CALL_TIMEOUT_MS = 2_000;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
/** Covers the one change file times cannot show: the first doc in a directory that had none. */
const INDEX_MAX_AGE_MS = 30_000;

export interface Root {
  /** Address prefix, as in `playbook:relay/L0-relay`. */
  name: string;
  dir: string;
  /** Whether its `code` globs also apply to files outside `dir`, as a language guide's do. */
  global: boolean;
}

export interface Doc {
  path: string;
  kind: "doc" | "code";
  tokens: number;
  summary: string;
  meta: Record<string, unknown>;
  sections: { id: string; tokens: number }[];
  links: { target: string; local: string | undefined }[];
}

export interface ReadItem {
  target: string;
  depth: number;
  tokens: number;
  /** Absent when only paths were asked for. */
  text: string | undefined;
}

export interface ReadResult {
  items: ReadItem[];
  /** Linked docs left out because of the token limit. */
  omitted: { target: string; depth: number; tokens: number }[];
  totalTokens: number;
}

export interface ReadOptions {
  depth?: number | undefined;
  maxTokens?: number | undefined;
  paths?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

export class SpecialError extends Error {
  override name = "SpecialError";
}

interface CachedIndex {
  fingerprint: string;
  loadedAt: number;
  docs: Doc[];
}

export class SpecialClient {
  readonly roots: readonly Root[];
  readonly #bin: string;
  readonly #indexes = new Map<string, CachedIndex>();

  constructor(roots: Root[], bin = "special") {
    this.roots = roots;
    this.#bin = bin;
  }

  /** Every doc and annotated code file of a root, from cache while its files are unchanged. */
  async index(root: Root): Promise<readonly Doc[]> {
    const cached = this.#indexes.get(root.name);
    if (
      cached &&
      performance.now() - cached.loadedAt < INDEX_MAX_AGE_MS &&
      fingerprint(root, cached.docs) === cached.fingerprint
    ) {
      return cached.docs;
    }
    const docs = parseDocs(await this.#run(root, ["ls", "--code", "--json"]));
    this.#indexes.set(root.name, {
      docs,
      fingerprint: fingerprint(root, docs),
      loadedAt: performance.now(),
    });
    return docs;
  }

  /** Docs that govern or link to a file, according to one root. */
  async docsFor(root: Root, file: string): Promise<Doc[]> {
    const inside = pathInside(root, file);
    if (inside === undefined && !root.global) return [];
    const asked = inside ?? file;
    const docs = parseDocs(await this.#run(root, ["ls", `--for=${asked}`, "--json"]));
    return docs.filter((doc) => doc.kind === "doc" && doc.path !== inside);
  }

  /** Throws `SpecialError` when a target does not exist. */
  async read(root: Root, targets: string[], options: ReadOptions = {}): Promise<ReadResult> {
    const args = ["read", "--json", `--depth=${options.depth ?? 0}`];
    if (options.maxTokens !== undefined) args.push(`--max-tokens=${options.maxTokens}`);
    if (options.paths) args.push("--paths");
    return parseRead(await this.#run(root, [...args, "--", ...targets], options.signal));
  }

  #run(root: Root, args: string[], signal?: AbortSignal): Promise<Record<string, unknown>> {
    const options = {
      cwd: root.dir,
      timeout: CALL_TIMEOUT_MS,
      maxBuffer: MAX_OUTPUT_BYTES,
      ...(signal && { signal }),
    };
    return new Promise((resolve, reject) => {
      execFile(this.#bin, args, options, (error, stdout, stderr) => {
        const reply = parseReply(stdout);
        if (error || !reply) {
          const reported = typeof reply?.error === "string" ? reply.error : stderr.trim();
          reject(new SpecialError(`${root.name}: ${reported || error?.message || "output is not JSON"}`));
        } else if (reply.schema !== SCHEMA) {
          reject(
            new SpecialError(`${this.#bin} speaks schema ${reply.schema}, but schema ${SCHEMA} is needed`),
          );
        } else {
          resolve(reply);
        }
      });
    });
  }
}

/**
 * The SPECial project a directory belongs to. Stops at the repository boundary, so that a config further up,
 * such as one in a parent of a workspace, is not picked up.
 */
export function findProjectRoot(from: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    if (hasConfig(dir)) return dir;
    const isRepository = existsSync(join(dir, ".jj")) || existsSync(join(dir, ".git"));
    if (isRepository || dirname(dir) === dir) return undefined;
  }
}

export function hasConfig(dir: string): boolean {
  return existsSync(join(dir, "special.conf.toml"));
}

/** The canonical address of a file within a root, or undefined when it lies outside. */
export function pathInside(root: Root, file: string): string | undefined {
  const path = relative(realPath(root.dir), realPath(file));
  if (path === "" || path.startsWith("..") || isAbsolute(path)) return undefined;
  return path.replace(/\.md$/, "");
}

/** Resolves symlinks, also for a file that does not exist yet. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPath(parent), basename(path));
  }
}

/** Changes when a known file, or a directory holding one, changes, and when a symlinked root is swapped. */
function fingerprint(root: Root, docs: Doc[]): string {
  const dir = realPath(root.dir);
  const paths = new Set([dir, join(dir, "special.conf.toml")]);
  for (const doc of docs) {
    const file = join(dir, doc.kind === "doc" ? `${doc.path}.md` : doc.path);
    paths.add(file);
    for (let parent = dirname(file); !paths.has(parent); parent = dirname(parent)) paths.add(parent);
  }
  return [...paths]
    .map((path) => {
      const stat = statSync(path, { throwIfNoEntry: false });
      return `${path}:${stat?.mtimeMs}:${stat?.size}`;
    })
    .join("\n");
}

function parseReply(stdout: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(stdout);
    return isRecord(value) ? value : undefined;
  } catch {
    // Not JSON: the caller reports it together with stderr.
    return undefined;
  }
}

function parseDocs(reply: Record<string, unknown>): Doc[] {
  return records(reply, "nodes").map((node) => ({
    path: text(node, "path"),
    kind: node.kind === "code" ? "code" : "doc",
    tokens: count(node, "tokens"),
    summary: typeof node.summary === "string" ? node.summary : "",
    meta: isRecord(node.meta) ? node.meta : {},
    sections: records(node, "sections").map((section) => ({
      id: text(section, "id"),
      tokens: count(section, "tokens"),
    })),
    links: records(node, "links").map((link) => ({
      target: text(link, "target"),
      local: typeof link.local === "string" ? link.local : undefined,
    })),
  }));
}

function parseRead(reply: Record<string, unknown>): ReadResult {
  const common = (item: Record<string, unknown>) => ({
    target: text(item, "target"),
    depth: count(item, "depth"),
    tokens: count(item, "tokens"),
  });
  return {
    items: records(reply, "items").map((item) => ({
      ...common(item),
      text: typeof item.text === "string" ? item.text : undefined,
    })),
    omitted: records(reply, "truncated").map(common),
    totalTokens: count(reply, "total_tokens"),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function records(from: Record<string, unknown>, field: string): Record<string, unknown>[] {
  const value = from[field];
  if (!Array.isArray(value) || !value.every(isRecord)) throw new SpecialError(`bad "${field}" in output`);
  return value;
}

function text(from: Record<string, unknown>, field: string): string {
  const value = from[field];
  if (typeof value !== "string") throw new SpecialError(`bad "${field}" in output`);
  return value;
}

function count(from: Record<string, unknown>, field: string): number {
  const value = from[field];
  if (typeof value !== "number") throw new SpecialError(`bad "${field}" in output`);
  return value;
}
