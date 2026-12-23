import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { hydrateCollectionItems } from "./hydrate-collection-items.ts";
import { isDeepStrictEqual } from "node:util";
import type { ActiveResourceJson } from "./store.ts";
import type { TreeStamp } from "./publication.ts";
import type { BuildManifest } from "../output-contract.ts";
import type { BuildOptions } from "../commands/build.ts";
import type { observedGraph, RustEngine } from "./rust-engine.ts";
import { changedInputs, loadIndex, saveIndex, type LabelReceipt } from "./manifest-labels.ts";
import { isSafeOutputPath } from "../output-validation.ts";
import { getBuildConfig, type BuildBuiltIns } from "./get-build-config.ts";
import { loadStores } from "../commands/build-steps/1-load-stores.ts";
import { link } from "../commands/build-steps/1-link.ts";
import { extract } from "../commands/build-steps/2-extract.ts";
import { enrich } from "../commands/build-steps/3-enrich.ts";
import { emit } from "../commands/build-steps/4-emit.ts";
import { readIiifFile } from "./read-iiif-file.ts";
import { loadResourceSearchRecords, projectSearchRecord } from "./resource-search-records.ts";

type Doc = Record<string, any>;
type Contributions = Record<string, Doc>;
export type Index = {
  entries: [string, string][];
  parents?: Record<string, string[]>;
  sources: Record<string, ActiveResourceJson>;
  order: string[];
  references: Record<string, string[]>;
  virtual: string[];
  memberships: Record<string, string[]>;
  collectorOutputs?: Record<string, string[]>;
  labelChanged?: boolean;
  pendingInputs?: string[];
  collectors: Record<string, { digest: string; keys: Record<string, string>; edits?: Record<string, unknown> }>;
};
export interface ManifestEditPolicy {
  stores: string[];
  /** Pure collectors with JSON contributions, in source order. */
  collectors: string[];
  /** Return true only after staging every affected collector export. */
  patchCollector?: (change: {
    id: string;
    slug: string;
    value: unknown;
    read: (path: string) => Promise<Buffer>;
    write: (path: string, data: Buffer) => void;
  }) => Promise<boolean>;
  /** Project-owned output and membership updates. Throw to request a full build. */
  updateExports: (change: {
    slug: string;
    id: string;
    fresh: boolean;
    meta: Doc;
    previousMeta: Doc;
    has: (path: string) => boolean;
    binary: ReadonlyMap<string, Buffer>;
    search?: Doc;
    indices: Doc;
    parents: string[];
    virtualParents: string[];
    read: (path: string) => Promise<Buffer>;
    write: (path: string, data: Buffer) => void;
    project: (record: Doc, index: string) => Doc;
  }) => Promise<void>;
}
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const pretty = (doc: Doc) => Buffer.from(JSON.stringify(doc, null, 2));
const json = (b: Buffer) => JSON.parse(b.toString("utf8"));
const entries = (stamps: (TreeStamp | null)[]) => stamps.flatMap((s) => s!.entries!);
export async function storeContributions(path: string, id: string, data: Doc) {
  const bytes = JSON.stringify(data);
  const file = path + "." + hash(id);
  const tmp = file + "." + randomUUID();
  try {
    await writeFile(tmp, bytes, { flag: "wx" });
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
  return {
    digest: hash(bytes),
    keys: Object.fromEntries(Object.entries(data).map(([slug, v]) => [slug, hash(JSON.stringify(v))])),
  };
}

export async function observeEdits(
  path: string,
  context: string,
  stamps: (TreeStamp | null)[],
  policy: ManifestEditPolicy,
  resources: ActiveResourceJson[],
  temp: Contributions,
  references: Record<string, string[]>,
  collectorOutputs: Record<string, string[]> | undefined,
  collections: Record<string, string[]>,
  graph?: ReturnType<typeof observedGraph>
) {
  const index: Index = {
    references,
    memberships: {},
    collectorOutputs,
    virtual: resources.filter((r) => r.virtual).map((r) => r.slug),
    entries: entries(stamps),
    sources: {},
    order: resources.map((r) => r.slug),
    collectors: {},
  };
  // Without the native graph database, persist just its resource edges in
  // the checksummed edit index. A replay never changes graph topology.
  if (graph) {
    const parents: Record<string, string[]> = Object.create(null);
    for (const node of graph) {
      if (!node.key.startsWith("resource:")) continue;
      for (const child of node.dependencies) {
        if (child.startsWith("resource:")) (parents[child] ??= []).push(node.key.slice(9));
      }
    }
    index.parents = parents;
  }
  for (const [name, slugs] of Object.entries(collections))
    for (const slug of slugs) (index.memberships[slug] ??= []).push(name);
  const known = new Set(index.entries.map(([name]) => name));
  for (const { vault, ...r } of resources) {
    if (
      r.type !== "Manifest" ||
      r.virtual ||
      r.source.type !== "disk" ||
      !r.saveToDisk ||
      !policy.stores.includes(r.storeId) ||
      !known.has(r.path) ||
      !isSafeOutputPath(r.slug)
    )
      continue;
    if (index.sources[r.path]) throw new Error("Ambiguous source");
    index.sources[r.path] = r;
  }
  await mkdir(dirname(path), { recursive: true });
  for (const id of policy.collectors) index.collectors[id] = await storeContributions(path, id, temp[id] || {});
  return saveIndex(path, context, index);
}

// Reuse the actual collect function, with just this source's contribution replaced.
async function mergeCollectors(
  path: string,
  index: Index,
  slug: string,
  temp: Contributions,
  policy: ManifestEditPolicy,
  injectors: Set<string>,
  io: Pick<Parameters<ManifestEditPolicy["updateExports"]>[0], "read" | "write">
) {
  for (const [id, old] of Object.entries(index.collectors)) {
    const value = temp[id]?.[slug];
    const key = value === undefined ? undefined : hash(JSON.stringify(value));
    if (key === old.keys[slug]) {
      delete temp[id];
      continue;
    }
    if (injectors.has(id)) throw new Error("Cross-resource injection changed");
    if (key === undefined) delete old.keys[slug];
    else old.keys[slug] = key;
    // Keep the full-build shard immutable. A later general collector replay
    // must include all interim changes, even ones handled by a fast reducer.
    (old.edits ??= {})[slug] = value ?? null;
    if (await policy.patchCollector?.({ id, slug, value, ...io })) {
      delete temp[id];
      continue;
    }
    const bytes = await readFile(path + "." + hash(id));
    if (hash(bytes) !== old.digest) throw new Error("Stale collector inputs");
    const merged = json(bytes);
    for (const [changed, data] of Object.entries(old.edits)) {
      if (data === null) delete merged[changed];
      else merged[changed] = data;
    }
    temp[id] = Object.fromEntries(index.order.filter((k) => Object.hasOwn(merged, k)).map((k) => [k, merged[k]]));
  }
}

// Find a complete object at the expected indentation in HSS's pretty JSON.
// Newlines in string values are escaped. Avoid parsing multi-megabyte catalogs.
function entry(data: Buffer, anchor: string, depth: number) {
  const at = data.indexOf(anchor);
  if (at < 0 || data.indexOf(anchor, at + 1) >= 0) throw new Error("Missing or ambiguous aggregate entry: " + anchor);
  const indent = "  ".repeat(depth);
  const start = data.indexOf("{", at);
  const end = data.indexOf("\n" + indent + "}", start);
  if (start < 0 || end < 0) throw new Error("Unsupported aggregate layout");
  const stop = end + indent.length + 2;
  const value = json(data.subarray(start, stop));
  return {
    value,
    replace: (doc: Doc) =>
      Buffer.concat([
        data.subarray(0, start),
        Buffer.from(JSON.stringify(doc, null, 2).replaceAll("\n", "\n" + indent)),
        data.subarray(stop),
      ]),
  };
}

export async function configureEdit(options: BuildOptions, builtIns: BuildBuiltIns) {
  const tmp = await mkdtemp(join(tmpdir(), "hss-edit-"));
  try {
    const cfg = await getBuildConfig(
      {
        extract: true,
        enrich: true,
        emit: true,
        cache: true,
        dev: false,
        remoteRecords: false,
        prefetch: true,
        networkCache: true,
        ...options,
        cacheRoot: tmp,
        out: join(tmp, "out"),
      },
      builtIns
    );
    return { cfg, tmp };
  } catch (error) {
    await rm(tmp, { recursive: true, force: true });
    throw error;
  }
}

async function render(
  source: ActiveResourceJson,
  previous: Doc,
  fresh: boolean,
  options: BuildOptions,
  builtIns: BuildBuiltIns,
  ready: Awaited<ReturnType<typeof configureEdit>> | undefined,
  hasSearchRecord: boolean,
  expectedOutputs: Record<string, string[]> | undefined,
  prepare: (temp: Contributions, injectors: Set<string>) => Promise<void>
) {
  const { tmp, cfg } = ready ?? (await configureEdit(options, builtIns));
  try {
    const { files, cacheDir, buildDir } = cfg;
    if (cfg.config.output?.includeResourceDescriptors) throw new Error("Descriptors require a full build");
    const input = await readIiifFile(files, source.path, true);
    if ((input.id ?? input["@id"]) !== source.id || (input.type ?? input["@type"]) !== "Manifest")
      throw new Error("Source identity changed");
    const { slug, storeId } = source;
    // Mirroring the presence of the prior cache file makes metadata setters
    // populate the record before the search extraction, as on a full reload.
    if (hasSearchRecord) await files.saveJson(join(cacheDir, slug, "search-record.json"), {});
    const stores = await loadStores({ storeResources: { [storeId]: [source] }, storeIds: [storeId] }, cfg);
    const resource = stores.allResources[0];
    if (resource?.id !== source.id) throw new Error("Could not reload manifest");
    await link(stores, cfg);
    const metaPath = join(cacheDir, slug, "meta.json");
    if (!fresh) await files.saveJson(metaPath, structuredClone(previous));
    // Membership is invariant under a content edit. Project collectors receive
    // the full ordered input set only when their own contribution changed.
    const injectors = new Set(cfg.allExtractions.filter((e) => e.injectManifest).map((e) => e.id));
    const observed = new Set<string>();
    const { collections } = await extract(
      stores,
      cfg,
      undefined,
      (temp) => prepare(temp, injectors),
      expectedOutputs
        ? (id, paths) => {
            if (!isDeepStrictEqual(paths.sort(), [...(expectedOutputs[id] || [])].sort()))
              throw new Error("Collector outputs changed");
            for (const name of paths) observed.add(name);
          }
        : undefined
    );
    const meta = await files.loadJson(metaPath);
    if (previous.partOfCollections) meta.partOfCollections = previous.partOfCollections;
    const enriched = await enrich(stores, cfg);
    if (expectedOutputs && [...cfg.managedMetaPaths].some((name) => name !== "manifests.db" && !observed.has(name)))
      throw new Error("Unknown managed export");
    if (!fresh && resource.vault) {
      // The full pipeline serializes the vault after the first emission.
      await emit(stores, cfg, { canvasSearchIndex: enriched.canvasSearchIndex });
      const { Vault } = await import("@iiif/helpers");
      const vault = new Vault();
      vault.getStore().setState(JSON.parse(JSON.stringify(resource.vault.getStore().getState())));
      resource.vault = vault;
    }
    const emitted = await emit(stores, cfg, { canvasSearchIndex: enriched.canvasSearchIndex });
    const records = await loadResourceSearchRecords(stores.allResources, cfg, enriched.resourceSearchRecords);
    const search = records.get(slug)?.search;
    const indices = await files.loadJson(join(cacheDir, slug, "indices.json"));
    const project = (record: Doc, name: string) => projectSearchRecord(record, enriched.searchIndexes![name], indices);
    const manifest = await files.loadJson(join(buildDir, slug, "manifest.json"));
    const snippet = emitted.indexCollection?.[slug];
    const sitemap = emitted.siteMap?.[slug];
    if (!snippet || !sitemap || manifest.type !== "Manifest" || Object.keys(enriched.canvasSearchIndex || {}).length)
      throw new Error("Unsupported resource outputs");
    const exports = new Map<string, Buffer>();
    const binary = new Map<string, Buffer>();
    const prefix = join(buildDir, "meta") + "/";
    for (const [path, data] of files.openBinaryMap)
      if (path.startsWith(prefix) && files.openBinaryChanged.get(path))
        binary.set("meta/" + path.slice(prefix.length), data);
    const database = join(cfg.filesDir, "meta/manifests.db");
    if (files.exists(database)) binary.set("meta/manifests.db", await readFile(database));
    for (const [path, data] of files.openJsonMap)
      if (path.startsWith(prefix) && files.openJsonChanged.get(path) && !path.endsWith("/canvas-search-index.json"))
        exports.set("meta/" + path.slice(prefix.length), pretty(data as Doc));
    return {
      manifest,
      meta,
      indices,
      search,
      project,
      snippet: json(pretty(snippet)),
      sitemap,
      exports,
      binary,
      memberships: Object.keys(collections).flatMap((k) => collections[k].filter((s) => s === slug).map(() => k)),
      hydrate: cfg.config.collections?.hydrate || [],
    };
  } finally {
    if (!ready) await rm(tmp, { recursive: true, force: true });
  }
}

// Parse the private index and load scripts while Rust checks the output tree.
// All execution and publication still wait for the verified baseline.
export async function readEditIndex(
  path: string,
  receipt: LabelReceipt,
  stamps: (TreeStamp | null)[],
  fresh: boolean,
  options: BuildOptions,
  builtIns: BuildBuiltIns
) {
  const index = await loadIndex<Index>(path, receipt);
  if (!index) return;
  const next = entries(stamps);
  const inputs = fresh
    ? changedInputs(index.entries, next)
    : (index.pendingInputs ?? (receipt.pending ? [receipt.pending] : undefined));
  if (!inputs?.length || inputs.some((input) => !index.sources[input])) return;
  const ready = await configureEdit(options, builtIns);
  return { index, next, inputs, ready };
}

function localParents(index: Index, slug: string) {
  if (!index.parents) throw new Error("Missing resource graph");
  const ancestors = new Set([slug]);
  for (const key of ancestors) {
    for (const parent of index.parents["resource:" + key] || []) ancestors.add(parent);
  }
  ancestors.delete(slug);
  return [...ancestors];
}

export async function prepareEdit(
  path: string,
  receipt: Pick<LabelReceipt, "pending">,
  policy: ManifestEditPolicy,
  output: string,
  manifest: BuildManifest,
  rust: RustEngine | undefined,
  fresh: boolean,
  options: BuildOptions,
  builtIns: BuildBuiltIns,
  loaded: Awaited<ReturnType<typeof readEditIndex>>,
  readBase?: (name: string) => Promise<Buffer>
) {
  if (!loaded) return;
  const { index, next, inputs, ready } = loaded;
  const files = new Map(manifest.files.map((f) => [f.path, f]));
  const writes = new Map<string, Buffer>();
  const read = async (name: string) => {
    if (!isSafeOutputPath(name) || !files.has(name)) throw new Error("Untracked output " + name);
    const staged = writes.get(name);
    if (staged) return staged;
    const data = readBase ? await readBase(name) : await readFile(join(output, name));
    if (hash(data) !== files.get(name)!.sha256) throw new Error("Output changed");
    return data;
  };
  const write = (name: string, data: Buffer) => {
    if (!isSafeOutputPath(name) || !files.has(name)) throw new Error("Invalid output " + name);
    writes.set(name, data);
  };
  let canvases = manifest.resources.canvases;
  async function apply(input: string, fresh: boolean) {
    const source = index.sources[input];
    const { slug, id } = source;
    const previousMeta = json(await read(slug + "/meta.json"));
    const parents = rust && !index.parents ? await rust.parents(slug) : localParents(index, slug);
    const view = await render(
      source,
      previousMeta,
      fresh,
      options,
      builtIns,
      input === inputs[0] ? ready : undefined,
      files.has(slug + "/search-record.json") && !!index.collectorOutputs,
      index.collectorOutputs,
      (temp, injectors) => mergeCollectors(path, index, slug, temp, policy, injectors, { read, write })
    );
    if (!isDeepStrictEqual(view.memberships.sort(), (index.memberships[slug] || []).sort()))
      throw new Error("Generated collection membership changed");
    const { meta, indices, search, project, snippet, sitemap } = view;
    if (!isDeepStrictEqual(json(await read(slug + "/indices.json")), json(pretty(indices))))
      throw new Error("Topic membership changed");
    for (const [name, data] of view.exports) write(name, data);
    write(slug + "/manifest.json", pretty(view.manifest));
    write(slug + "/meta.json", pretty(meta));
    const anchor = "\n  " + JSON.stringify(slug) + ": {";
    const page = entry(await read("meta/sitemap.json"), anchor, 1);
    canvases += (sitemap.canvases || 0) - (page.value.canvases || 0);
    if (!isDeepStrictEqual(page.value, sitemap)) write("meta/sitemap.json", page.replace(sitemap));
    const catalog = entry(await read("meta/resources.json"), anchor, 1);
    const old = catalog.value;
    if (old.id !== snippet.id || old["hss:slug"] !== slug) throw new Error("Manifest identity changed");
    if (!isDeepStrictEqual(old, snippet)) {
      write("meta/resources.json", catalog.replace(snippet));
      if (!parents.includes("manifests")) throw new Error("Missing manifest membership");
      await Promise.all(
        parents.map(async (parent) => {
          const name = parent ? parent + "/collection.json" : "collection.json";
          if (!files.has(name)) return;
          const data = await read(name);
          if (view.hydrate.includes(parent)) {
            if (!data.includes('"hss:slug": ' + JSON.stringify(slug))) return;
            const collection = json(data);
            const [reference] = hydrateCollectionItems([snippet], { [slug]: snippet }, {}, false);
            for (const section of collection.items) {
              if (section["hss:slug"] === slug) throw new Error("Unexpected root manifest");
              if (section.items)
                section.items = section.items.map((item: Doc) => (item["hss:slug"] === slug ? reference : item));
            }
            write(name, pretty(collection));
            return;
          }
          const anchor = '\n    {\n      "id": ' + JSON.stringify(old.id) + ",";
          if (!data.includes(anchor)) {
            if (data.includes('"hss:slug": ' + JSON.stringify(slug))) throw new Error("Nested manifest reference");
            return;
          }
          const item = entry(data, anchor, 2);
          if (item.value["hss:slug"] !== slug) throw new Error("Ambiguous manifest identity");
          // Generated collections contain the emitted snippet verbatim. Authored
          // collections put the reference fields before the snippet (see emit).
          const keys = index.references[JSON.stringify([parent, old.id])];
          const reference: Doc = keys ? Object.fromEntries(keys.map((key) => [key, item.value[key]])) : {};
          if (keys) Object.assign(reference, { label: snippet.label, thumbnail: snippet.thumbnail, "hss:slug": slug });
          if (
            !isDeepStrictEqual(old.thumbnail, snippet.thumbnail) &&
            parent !== "manifests" &&
            !parent.startsWith("stores/")
          ) {
            const collection = json(data);
            const first = collection.items.findIndex((v: Doc) => v.thumbnail?.length);
            const at = collection.items.findIndex((v: Doc) => v["hss:slug"] === slug);
            if (
              (first < 0 || at <= first) &&
              collection.thumbnail?.length &&
              isDeepStrictEqual(collection.thumbnail, old.thumbnail)
            )
              throw new Error("Collection cover dependency changed");
          }
          write(name, item.replace({ ...reference, ...snippet }));
        })
      );
    }
    await policy.updateExports({
      slug,
      id,
      meta,
      previousMeta,
      binary: view.binary,
      has: (name) => files.has(name),
      search,
      indices,
      project,
      fresh,
      parents,
      virtualParents:
        index.labelChanged || !isDeepStrictEqual(meta.intlLabel, previousMeta.intlLabel)
          ? parents.filter((p) => index.virtual.includes(p))
          : [],
      read,
      write,
    });
    index.labelChanged = fresh && !isDeepStrictEqual(meta.intlLabel, previousMeta.intlLabel);
  }
  // Apply in order to a single overlay so shared collections and collectors
  // always see earlier writes. The caller commits only a complete batch.
  const prior = index.pendingInputs ?? (receipt.pending ? [receipt.pending] : []);
  const touched = new Set(inputs);
  for (const pending of prior) if (!touched.has(pending)) await apply(pending, false);
  for (const input of inputs) await apply(input, fresh);
  index.pendingInputs = fresh && inputs.length > 1 ? inputs : undefined;
  manifest.resources.canvases = canvases;
  index.entries = next;
  return { index, pending: fresh ? inputs[0] : undefined, writes };
}
