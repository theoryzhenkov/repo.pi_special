/** Where docs come from: one interface, and the `special` v0.3 CLI behind it. Knows nothing about any harness. */

import { execFile } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { DEFAULT_SPECIAL_BIN } from "./default-bin.ts";

const SCHEMA = 2;
const CALL_TIMEOUT_MS = 2_000;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
/** Covers the one change file times cannot show: the first doc in a directory that had none. */
const INDEX_MAX_AGE_MS = 30_000;

/** Which docs to return. */
export type DocSelector =
  /** Every doc and annotated code file. */
  | { all: true }
  /** The file itself at depth 0, if it is a doc or annotated, and the docs that govern or link to it at depth 1. */
  | { forFile: string }
  /** Docs, sections, or code regions by address. The root's prefix may be left out. */
  | { targets: string[] };

export interface ReadOptions {
  /** Whether items carry their text. By default only those selected by `targets` do. */
  content?: boolean | undefined;
  /** Also return linked docs, this many hops away from the selected ones. */
  depth?: number | undefined;
  /** Limits linked docs only: selected items are always returned. */
  maxTokens?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface DocItem {
  /** What to pass to `targets`: `<root>:<path>`, with `#<id>` when the item is one section or region. */
  address: string;
  /** Name of the root it belongs to. */
  root: string;
  path: string;
  kind: "doc" | "code";
  /** Size of what `address` names. */
  tokens: number;
  /** This and the fields up to `links` describe the whole file. They are empty for a file without an index entry. */
  summary: string;
  meta: Record<string, unknown>;
  sections: { id: string; tokens: number }[];
  links: { target: string; local: string | undefined }[];
  depth: number;
  text?: string;
}

export interface OmittedItem {
  address: string;
  depth: number;
  tokens: number;
}

export interface ReadResponse {
  items: DocItem[];
  /** Linked docs left out because of `maxTokens`. */
  omitted: OmittedItem[];
  totalTokens: number;
}

export interface DocSource {
  /** Rejects when the source fails or a target does not exist. */
  read(selector: DocSelector, opts?: ReadOptions): Promise<ReadResponse>;
}

export interface Root {
  /** Address prefix, as in `playbook:relay/L0-relay`. */
  name: string;
  dir: string;
  /** Whether its `code` globs also apply to files outside `dir`, as a language guide's do. */
  global: boolean;
}

export class SpecialError extends Error {
  override name = "SpecialError";
}

interface CachedIndex {
  fingerprint: string;
  loadedAt: number;
  items: DocItem[];
}

/** Runs the `special` binary in each root. */
export class SpecialSource implements DocSource {
  readonly #roots: readonly Root[];
  readonly #bin: string;
  readonly #indexes = new Map<string, CachedIndex>();

  /** Earlier roots win when an address without a prefix fits several. */
  constructor(roots: Root[], bin = DEFAULT_SPECIAL_BIN) {
    this.#roots = roots;
    this.#bin = bin;
  }

  async read(selector: DocSelector, opts: ReadOptions = {}): Promise<ReadResponse> {
    if ("targets" in selector) return this.#readTargets(selector.targets, opts);

    const perRoot = await Promise.all(
      this.#roots.map((root) =>
        "all" in selector
          ? this.#index(root, opts.signal)
          : this.#governing(root, selector.forFile, opts.signal),
      ),
    );
    const listed = perRoot.flat();
    if (!opts.content && !opts.depth) {
      return { items: listed, omitted: [], totalTokens: listed.reduce((sum, { tokens }) => sum + tokens, 0) };
    }
    const addresses = listed.map(({ address }) => address);
    const response = await this.#readTargets(addresses, { ...opts, content: opts.content ?? false });
    const depths = new Map(listed.map(({ address, depth }) => [address, depth]));
    const items = response.items.map((item) => ({ ...item, depth: depths.get(item.address) ?? item.depth }));
    return { ...response, items };
  }

  async #readTargets(targets: string[], opts: ReadOptions): Promise<ReadResponse> {
    const perRoot = new Map<Root, string[]>();
    for (const target of targets) {
      const { root, path } = await this.#resolve(target, opts.signal);
      perRoot.set(root, [...(perRoot.get(root) ?? []), path]);
    }
    const response: ReadResponse = { items: [], omitted: [], totalTokens: 0 };
    for (const [root, paths] of perRoot) {
      const args = ["read", "--json", `--depth=${opts.depth ?? 0}`];
      if (opts.maxTokens !== undefined) {
        args.push(`--max-tokens=${Math.max(0, opts.maxTokens - response.totalTokens)}`);
      }
      if (opts.content === false) args.push("--paths");
      const [reply, index] = await Promise.all([
        this.#run(root, [...args, "--", ...paths], opts.signal),
        this.#index(root, opts.signal),
      ]);
      const known = new Map(index.map((item) => [item.path, item]));
      for (const record of records(reply, "items")) {
        const { target, ...size } = parseSize(record);
        const path = withoutId(target);
        response.items.push({
          ...(known.get(path) ?? unindexed(root, path)),
          ...size,
          address: `${root.name}:${target}`,
          ...(typeof record.text === "string" && { text: record.text }),
        });
      }
      for (const record of records(reply, "truncated")) {
        const { target, ...size } = parseSize(record);
        response.omitted.push({ address: `${root.name}:${target}`, ...size });
      }
      response.totalTokens += count(reply, "total_tokens");
    }
    return response;
  }

  /** Every doc and annotated code file of a root, from cache while its files are unchanged. */
  async #index(root: Root, signal?: AbortSignal): Promise<DocItem[]> {
    const cached = this.#indexes.get(root.name);
    if (
      cached &&
      performance.now() - cached.loadedAt < INDEX_MAX_AGE_MS &&
      fingerprint(root, cached.items) === cached.fingerprint
    ) {
      return cached.items;
    }
    const items = parseNodes(root, await this.#run(root, ["ls", "--code", "--json"], signal));
    this.#indexes.set(root.name, {
      items,
      fingerprint: fingerprint(root, items),
      loadedAt: performance.now(),
    });
    return items;
  }

  /** A file and the docs about it, narrowed to the sections that links name. Those come first. */
  async #governing(root: Root, file: string, signal?: AbortSignal): Promise<DocItem[]> {
    const inside = pathInside(root, file);
    if (inside === undefined && !root.global) return [];
    const [reply, index] = await Promise.all([
      this.#run(root, ["ls", `--for=${inside ?? file}`, "--json"], signal),
      this.#index(root, signal),
    ]);
    const self = index.find(({ path }) => path === inside);
    const linked: DocItem[] = [];
    const whole: DocItem[] = [];
    for (const node of parseNodes(root, reply)) {
      if (node.kind !== "doc" || node.path === inside) continue;
      const doc = { ...node, depth: 1 };
      const sections = linkedSections(doc, self, inside);
      if (sections.length === 0) whole.push(doc);
      for (const { id, tokens } of sections) linked.push({ ...doc, address: `${doc.address}#${id}`, tokens });
    }
    return [...(self ? [self] : []), ...linked, ...whole];
  }

  async #resolve(target: string, signal?: AbortSignal): Promise<{ root: Root; path: string }> {
    const prefixed = this.#roots.find((root) => target.startsWith(`${root.name}:`));
    if (prefixed) return { root: prefixed, path: target.slice(prefixed.name.length + 1) };
    const file = withoutId(target).replace(/\.md$/, "");
    for (const root of this.#roots) {
      if ((await this.#index(root, signal)).some(({ path }) => path === file)) return { root, path: target };
    }
    // Any file can be read, also one without links. `special` reports it if it does not exist.
    const [first] = this.#roots;
    if (!first) throw new SpecialError("no SPECial repository is available here");
    return { root: first, path: target };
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
function fingerprint(root: Root, items: DocItem[]): string {
  const dir = realPath(root.dir);
  const paths = new Set([dir, join(dir, "special.conf.toml")]);
  for (const item of items) {
    const file = join(dir, item.kind === "doc" ? `${item.path}.md` : item.path);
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

/** Sections of `doc` tied to the file by a link in either direction. */
function linkedSections(
  doc: DocItem,
  file: DocItem | undefined,
  filePath: string | undefined,
): DocItem["sections"] {
  const ids = new Set<string>();
  for (const { target } of file?.links ?? []) {
    const [path, id] = target.split("#");
    if (path === doc.path && id) ids.add(id);
  }
  for (const { target, local } of doc.links) {
    if (local && withoutId(target) === filePath) ids.add(local);
  }
  return doc.sections.filter((section) => ids.has(section.id));
}

const withoutId = (target: string) => target.replace(/#.*$/, "");

/** A file that can be read but is not listed: code without markers, or an ephemeral doc. */
function unindexed(root: Root, path: string): Omit<DocItem, "address" | "depth" | "tokens"> {
  const kind = existsSync(join(root.dir, `${path}.md`)) ? "doc" : "code";
  return { root: root.name, path, kind, summary: "", meta: {}, sections: [], links: [] };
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

function parseNodes(root: Root, reply: Record<string, unknown>): DocItem[] {
  return records(reply, "nodes").map((node) => ({
    address: `${root.name}:${text(node, "path")}`,
    root: root.name,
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
    depth: 0,
  }));
}

const parseSize = (record: Record<string, unknown>) => ({
  target: text(record, "target"),
  depth: count(record, "depth"),
  tokens: count(record, "tokens"),
});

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
