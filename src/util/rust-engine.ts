import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { isSafeOutputPath } from "../output-validation.ts";
import type { BuildManifest, OutputFile } from "../output-contract.ts";
import type { FileHandler } from "./file-handler.ts";
import { serializePublication, type PublicationRecord, type TreeStamp } from "./publication.ts";
import { RustSession } from "./rust-session.ts";

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export type SourceSummary = { signature: string; type?: string; id?: string; label?: unknown };
type CachedSummary = { signature: string; kind: string; id: string; label?: unknown };
type GraphNode = { key: string; fingerprint: string; dependencies: string[] };
type Impact = { action?: string; generation: number; marker: string; affected: string[] };
type Delta = Omit<Impact, "marker"> & { added: string[]; removed: string[]; changed: string[] };
type Reference = { "hss:slug"?: string; id?: string };
type Resource = Reference & { type?: string; items?: Reference[] };

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

// Observe the *published* artifacts. No step is skipped on the strength of
// these edges. Opaque scripts may depend on inputs outside the inventory.
export function observedGraph(manifest: BuildManifest, root: string, files: FileHandler): GraphNode[] {
  const resources = new Map<string, Resource>();
  const byId = new Map<string, string | null>();
  const nodes: GraphNode[] = [];
  const owned = new Map<string, string[]>();
  for (const file of manifest.files) {
    nodes.push({ key: "file:" + file.path, fingerprint: file.sha256, dependencies: [] });
    if (!/(^|\/)(manifest|collection)\.json$/.test(file.path)) continue;
    const value = files.openJsonMap.get(join(root, file.path)) as Resource | undefined;
    if (!value || (value.type !== "Manifest" && value.type !== "Collection")) continue;
    const slug = file.path.slice(0, file.path.lastIndexOf("/") + 1).replace(/\/$/, "");
    resources.set(slug, value);
    owned.set(slug, []);
    if (value.id) byId.set(value.id, byId.has(value.id) ? null : slug);
  }
  for (const file of manifest.files) {
    let dir = file.path;
    while (dir.includes("/")) {
      dir = dir.slice(0, dir.lastIndexOf("/"));
      if (owned.has(dir)) {
        owned.get(dir)!.push("file:" + file.path);
        break;
      }
    }
    if (file.path === "collection.json") owned.get("")?.push("file:collection.json");
  }
  for (const [slug, resource] of resources) {
    const dependencies = owned.get(slug)!;
    if (resource.type === "Collection") {
      for (const item of resource.items || []) {
        const explicit = item?.["hss:slug"];
        const child = typeof explicit === "string" ? explicit : item?.id && byId.get(item.id);
        if (typeof child === "string" && resources.has(child)) dependencies.push("resource:" + child);
        else if (item?.id) dependencies.push("external:" + digest(item.id));
      }
    }
    nodes.push({
      key: "resource:" + slug,
      fingerprint: digest(JSON.stringify([resource.type, resource.id, dependencies])),
      dependencies,
    });
  }
  return nodes;
}

function validateImpact(value: unknown): Impact {
  const impact = value as Impact;
  if (
    !Number.isSafeInteger(impact?.generation) ||
    impact.generation < 0 ||
    typeof impact.marker !== "string" ||
    !strings(impact.affected)
  )
    throw new Error("Invalid Rust graph response");
  return impact;
}

function statePath(cache: string, output: string) {
  return join(cache, "_rust-v1", digest(output));
}

export class RustEngine {
  private readonly session: RustSession;
  private readonly graph: string;
  private readonly source: string;
  private expected = 0;
  previousAction?: string;
  previousMarker?: string;
  readonly stats = { hits: 0, misses: 0, remembered: 0, scanMs: 0, rememberMs: 0 };

  constructor(
    binary: string,
    cache: string,
    private output: string
  ) {
    if (cache === output || output.startsWith(cache + sep) || cache.startsWith(output + sep)) {
      throw new Error("Rust build output and cache must be separate");
    }
    this.session = new RustSession(binary);
    this.graph = join(statePath(cache, output), "graph.sqlite");
    this.source = join(cache, "_rust-v1", "sources.sqlite");
  }

  private async handshake() {
    const hello = (await this.session.call({ op: "ping" })) as { engine?: string };
    if (hello?.engine !== "hss-engine") throw new Error("Expected hss-engine protocol v1");
  }

  async start(optional = false) {
    try {
      await this.handshake();
    } catch (error) {
      if (!optional) throw error;
      return false;
    }
    // Never bypass an active writer or retry after acquiring a native lock.
    const outputLock = join(tmpdir(), "hss-engine-locks", digest(this.output));
    for (const directory of [dirname(this.source), outputLock]) {
      if ((await this.session.call({ op: "lock", directory })) !== true)
        throw new Error("Cannot acquire HSS Rust lock");
    }
    await mkdir(dirname(this.graph), { recursive: true });
    const head = validateImpact(await this.session.call({ op: "impact", db: this.graph, keys: [] }));
    this.expected = head.generation;
    this.previousAction = head.action;
    this.previousMarker = head.marker;
    return true;
  }

  async hashInputs(paths: string[], portable: boolean) {
    const result = await this.session.call({ op: "hashInputs", paths, portable });
    if (!strings(result) || result.length !== paths.length || result.some((d) => !/^[a-f0-9]{64}$/.test(d)))
      throw Error("Invalid remote input digests");
    return result;
  }

  async restorePack(
    root: string,
    data: Buffer,
    pack: { hash: string; expanded: number },
    files: { path: string; size: number; offset: number; hash: string }[],
    base?: string
  ) {
    const result = await this.session.call({
      op: "restore",
      root,
      data: data.toString("base64"),
      hash: pack.hash,
      expanded: pack.expanded,
      files,
      base,
    });
    if (
      !Array.isArray(result) ||
      result.length !== files.length ||
      result.some((row) => !Number.isSafeInteger(row?.bytes) || row.bytes < 0 || !/^[a-f0-9]{64}$/.test(row.sha256))
    )
      throw Error("Invalid native restore inventory");
    return result as { bytes: number; sha256: string; hints?: unknown }[];
  }

  async baseline() {
    const stamp = (await this.session.call({ op: "baseline", root: this.output })) as TreeStamp | null;
    if (stamp && (!Number.isSafeInteger(stamp.files) || !/^[0-9a-f]{64}$/.test(stamp.digest)))
      throw new Error("Invalid baseline");
    return stamp;
  }

  async refresh(changed: OutputFile[]) {
    const paths = [...changed.map((f) => join(this.output, f.path)), join(this.output, "meta/build.json")];
    const digest = await this.session.call({ op: "refresh", changed: paths });
    if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) throw new Error("Invalid output stamp");
    return digest;
  }

  async snapshot(roots: string[], detailed = false): Promise<(TreeStamp | null)[]> {
    const stamps = await this.session.call({ op: "snapshot", roots, detailed });
    if (
      !Array.isArray(stamps) ||
      stamps.length !== roots.length ||
      stamps.some(
        (s) => s !== null && (!Number.isSafeInteger(s?.files) || s.files < 0 || !/^[0-9a-f]{64}$/.test(s.digest))
      )
    )
      throw new Error("Invalid Rust filesystem snapshot");
    return stamps;
  }

  async scan(paths: string[]) {
    const started = performance.now();
    const entries = new Map<string, SourceSummary>();
    for (let start = 0; start < paths.length; start += 512) {
      const batch = paths.slice(start, start + 512);
      const result = (await this.session.call({ op: "scan", db: this.source, paths: batch })) as {
        summaries: Array<CachedSummary | null>;
      };
      if (!Array.isArray(result?.summaries) || result.summaries.length !== batch.length)
        throw new Error("Invalid Rust source batch");
      result.summaries.forEach((summary, i) => {
        if (summary === null) {
          this.stats.misses++;
          return;
        }
        const { signature, kind, id, label } = summary;
        if (![signature, kind, id].every((v) => typeof v === "string" && v))
          throw new Error("Invalid Rust source summary");
        entries.set(batch[i], { signature, type: kind, id, label });
        this.stats.hits++;
      });
    }
    this.stats.scanMs += performance.now() - started;
    return entries;
  }

  async remember(changed: Map<string, SourceSummary>) {
    const started = performance.now();
    const entries = [];
    for (const [path, { signature, type, id, label }] of changed) {
      if (typeof type !== "string" || !type || typeof id !== "string" || !id) continue;
      // JSON permits lone surrogates and arbitrarily deep extensions that
      // need the JS parser. Leave these in the host rather than lossy conversion.
      const summary = { signature, kind: type, id, label };
      const text = JSON.stringify(summary);
      if (Buffer.byteLength(text) > 65536 || /\\u[dD][89a-fA-F][0-9a-fA-F]{2}/.test(text)) continue;
      if (
        label != null &&
        typeof label !== "string" &&
        !(typeof label === "object" && Object.values(label).every(strings))
      )
        continue;
      entries.push({ path, summary });
    }
    for (let i = 0; i < entries.length; i += 512) {
      const count = await this.session.call({ op: "remember", db: this.source, entries: entries.slice(i, i + 512) });
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
        throw new Error("Invalid Rust write count");
      this.stats.remembered += count;
    }
    this.stats.rememberMs += performance.now() - started;
  }

  async inventory(files: FileHandler): Promise<OutputFile[]> {
    const prefix = this.output + sep;
    const known = [];
    for (const path of files.writtenHashes.keys()) {
      if (path.startsWith(prefix)) known.push(path.slice(prefix.length).split(sep).join("/"));
    }
    const result = (await this.session.call({ op: "inventory", root: this.output, known })) as {
      known: string[];
      measured: OutputFile[];
    };
    if (!strings(result?.known) || !Array.isArray(result.measured)) throw new Error("Invalid Rust inventory");
    const seen = new Set<string>();
    function accept(path: string) {
      if (
        !isSafeOutputPath(path) ||
        seen.has(path) ||
        path === "meta/build.json" ||
        path === "meta/resource-descriptors.json"
      )
        throw new Error("Invalid Rust inventory path");
      seen.add(path);
    }
    for (const item of result.measured) {
      accept(item.path);
      if (!Number.isSafeInteger(item.bytes) || item.bytes < 0 || !/^[0-9a-f]{64}$/.test(item.sha256))
        throw new Error("Invalid Rust inventory digest");
    }
    for (const path of result.known) {
      accept(path);
      const hash = files.writtenHashes.get(join(this.output, path));
      if (!hash) throw new Error("Missing HSS writer digest");
      result.measured.push({ path, ...hash });
    }
    return result.measured;
  }

  async parents(slug: string) {
    const impact = validateImpact(
      await this.session.call({ op: "impact", db: this.graph, keys: ["resource:" + slug] })
    );
    if (impact.generation !== this.expected || impact.marker !== this.previousMarker) throw new Error("Stale graph");
    return impact.affected.filter((k) => k.startsWith("resource:") && k !== "resource:" + slug).map((k) => k.slice(9));
  }

  async patch(action: PublicationRecord, changed: OutputFile[]) {
    const updates: Record<string, string> = { "action:publish": serializePublication(action) };
    for (const [path, hash] of action.inputs) updates["input:" + path] = hash;
    for (const file of changed) updates["file:" + file.path] = file.sha256;
    const delta = (await this.session.call({
      op: "patch",
      db: this.graph,
      expected: this.expected,
      marker: action.marker,
      updates,
    })) as Delta;
    if (delta?.generation !== this.expected + 1 || !strings(delta.changed) || !strings(delta.affected))
      throw new Error("Invalid graph patch");
    return { ...this.stats, ...this.session.stats, delta };
  }

  async commit(manifest: BuildManifest, files: FileHandler, action?: PublicationRecord) {
    const markerPath = join(this.output, "meta/build.json");
    const marker = digest(await readFile(markerPath));
    if (files.writtenHashes.get(markerPath)?.sha256 !== marker)
      throw new Error("HSS completion marker changed before graph commit");
    return this.commitGraph(manifest, observedGraph(manifest, this.output, files), marker, action);
  }

  // Restores adopt file and action nodes. Portable edit receipts carry
  // their own validated reverse resource edges, independent of this database.
  async adopt(manifest: BuildManifest, action: PublicationRecord) {
    const nodes = manifest.files.map((file) => ({
      key: "file:" + file.path,
      fingerprint: file.sha256,
      dependencies: [],
    }));
    return this.commitGraph(manifest, nodes, action.marker, action);
  }

  private async commitGraph(manifest: BuildManifest, nodes: GraphNode[], marker: string, action?: PublicationRecord) {
    if (action && action.marker === marker) {
      // The publication consumes every declared input and every artifact,
      // including aggregate exports outside resource directories.
      const dependencies = manifest.files.map((file) => "file:" + file.path);
      for (const [root, fingerprint] of action.inputs) {
        const key = "input:" + root;
        nodes.push({ key, fingerprint, dependencies: [] });
        dependencies.push(key);
      }
      nodes.push({ key: "action:publish", fingerprint: serializePublication(action), dependencies });
    }
    const delta = (await this.session.call({
      op: "commit",
      db: this.graph,
      nodes,
      marker,
      expected: this.expected,
    })) as Delta;
    if (
      delta?.generation !== this.expected + 1 ||
      ![delta.added, delta.removed, delta.changed, delta.affected].every(strings)
    )
      throw new Error("Invalid Rust graph delta");
    return { ...this.stats, ...this.session.stats, nodes: nodes.length, delta };
  }

  close() {
    return this.session.close();
  }
}

/** Inspect reverse dependencies for the currently published full build. */
export async function rustImpact(
  options: { rustEngine: string; cwd?: string; out?: string; cacheDir?: string },
  keys: string[]
) {
  const root = resolve(options.cwd || process.cwd());
  const output = resolve(root, options.out || ".iiif/build");
  const db = join(statePath(resolve(root, options.cacheDir || ".iiif/cache"), output), "graph.sqlite");
  const session = new RustSession(options.rustEngine);
  try {
    const impact = validateImpact(await session.call({ op: "impact", db, keys }));
    const marker = await readFile(join(output, "meta/build.json"));
    if (!impact.generation || digest(marker) !== impact.marker || JSON.parse(marker.toString("utf8")).mode !== "full")
      throw new Error("No Rust graph for the current HSS build");
    return impact;
  } finally {
    await session.close();
  }
}
