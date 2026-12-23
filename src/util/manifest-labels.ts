import type { RustEngine } from "./rust-engine.ts";
import type { BuildManifest } from "../output-contract.ts";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isSafeOutputPath } from "../output-validation.ts";
import type { ActiveResourceJson } from "./store.ts";
import type { TreeStamp } from "./publication.ts";

type Label = Record<string, string[]>;
type Document = Record<string, any>;
type View = { manifest: Document; search?: Document };
type Source = { slug: string; id: string; body: string; label: Label; fresh?: View; warm: View };
type Index = { entries: [string, string][]; sources: Record<string, Source> };
export type LabelReceipt = { context: string; digest: string; pending?: string };

export interface ManifestLabelPolicy {
  stores: string[];
  /** The application guarantees that labels do not affect membership, routing,
   * script side effects or other files. Stage all custom exports here. */
  updateExports: (change: {
    slug: string;
    id: string;
    label: Label;
    previous: Label;
    fresh: boolean;
    search?: Document;
    parents: string[];
    read: (path: string) => Promise<Buffer>;
    write: (path: string, data: Buffer) => void;
  }) => Promise<void>;
}

const hash = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const entries = (stamps: (TreeStamp | null)[]) => stamps.flatMap((s) => s!.entries!);
const body = (source: Document) => hash(JSON.stringify({ ...source, label: null }));
const json = (data: Buffer) => JSON.parse(data.toString("utf8"));

export async function loadIndex<T = Index>(path: string, receipt?: LabelReceipt): Promise<T | undefined> {
  if (!receipt) return;
  const bytes = await readFile(path).catch(() => undefined);
  if (bytes && hash(bytes) === receipt.digest) return json(bytes);
}

export async function saveIndex(path: string, context: string, index: object, pending?: string) {
  const tmp = path + "." + randomUUID();
  const data = JSON.stringify(index);
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(tmp, data, { flag: "wx" });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
  return { context, digest: hash(data), pending };
}

// Record actual host-rendered variants. On the first rebuild after an edit
// the host reads the original IIIF document instead of its normalized vault.
export async function observeLabels(
  path: string,
  context: string,
  stamps: (TreeStamp | null)[],
  policy: ManifestLabelPolicy,
  output: string,
  resources: ActiveResourceJson[],
  cold: boolean,
  prior?: LabelReceipt
) {
  const previous = prior?.context === context ? await loadIndex(path, prior) : undefined;
  const index: Index = { entries: entries(stamps), sources: {} };
  const known = new Set(index.entries.map(([p]) => p));
  for (const resource of resources) {
    const { slug, id, path: input, storeId } = resource;
    if (
      resource.type !== "Manifest" ||
      resource.virtual ||
      resource.source.type !== "disk" ||
      !policy.stores.includes(storeId) ||
      !known.has(input) ||
      !isSafeOutputPath(slug) ||
      !slug.startsWith("manifests/") ||
      !resource.saveToDisk
    )
      continue;
    const source = json(await readFile(input));
    if (source.type !== "Manifest" || source.id !== id || !validLabel(source.label)) continue;
    const manifest = json(await readFile(join(output, slug, "manifest.json")));
    if (!equal(source.label, manifest.label)) continue;
    const search = await readFile(join(output, slug, "search-record.json")).then(json, () => undefined);
    const warm = { manifest, search };
    const old = previous?.sources[input];
    const signature = body(source);
    const fresh = cold ? warm : old?.body === signature && old.slug === slug ? old.fresh : undefined;
    index.sources[input] = { slug, id, body: signature, label: source.label, fresh, warm };
  }
  return saveIndex(path, context, index);
}

function validLabel(label: Label) {
  return (
    label &&
    typeof label === "object" &&
    !Array.isArray(label) &&
    Object.keys(label)[0] === "en" &&
    Object.values(label).every(
      (v) => Array.isArray(v) && v.length === 1 && typeof v[0] === "string" && v[0].trim() && v[0] === v[0].trim()
    )
  );
}

// Match the complete emitted object prefix, including its identity, type and
// old value. Never replace free text or reserialize unrelated IIIF objects.
function prefix(value: Document, depth: number) {
  return JSON.stringify(value, null, 2)
    .slice(0, -2)
    .replaceAll("\n", "\n" + "  ".repeat(depth));
}

function replacePrefix(bytes: Buffer, from: string, to: string) {
  const at = bytes.indexOf(from);
  if (at < 0 || bytes.indexOf(from, at + 1) !== -1) throw new Error("Missing or ambiguous reference");
  return Buffer.concat([bytes.subarray(0, at), Buffer.from(to), bytes.subarray(at + Buffer.byteLength(from))]);
}

export function changedInput(before: Index["entries"], after: Index["entries"]) {
  const inputs = changedInputs(before, after);
  return inputs?.length === 1 ? inputs[0] : undefined;
}

export function changedInputs(before: Index["entries"], after: Index["entries"]) {
  if (before.length !== after.length) return;
  const inputs: string[] = [];
  const dirs = [];
  for (let i = 0; i < before.length; i++) {
    const [path, key] = after[i];
    if (before[i][0] !== path) return;
    if (before[i][1] === key) continue;
    if (key.startsWith("d/") && before[i][1].startsWith("d/")) dirs.push(path);
    else if (!key.startsWith("f/") || !before[i][1].startsWith("f/")) return;
    else inputs.push(path);
  }
  const parents = new Set(inputs.map((path) => dirname(path)));
  if (inputs.length && dirs.every((d) => parents.has(d))) return inputs;
}

export async function prepareLabels(
  path: string,
  receipt: LabelReceipt,
  stamps: (TreeStamp | null)[],
  policy: ManifestLabelPolicy,
  output: string,
  manifest: BuildManifest,
  rust: RustEngine,
  fresh: boolean
) {
  const index = await loadIndex(path, receipt);
  if (!index) return;
  const next = entries(stamps);
  const input = fresh ? changedInput(index.entries, next) : receipt.pending;
  if (!input || (receipt.pending && receipt.pending !== input)) return;
  const resource = index.sources[input];
  if (!resource?.fresh) return;
  const { slug, id, label: previous } = resource;
  const source = json(await readFile(input));
  const label: Label = source.label;
  if (
    body(source) !== resource.body ||
    !validLabel(label) ||
    !equal(Object.keys(label), Object.keys(previous)) ||
    fresh === equal(previous, label)
  )
    return;
  const view = fresh ? resource.fresh : resource.warm;
  const files = new Map(manifest.files.map((f) => [f.path, f]));
  const writes = new Map<string, Buffer>();
  async function read(name: string) {
    const file = files.get(name);
    if (!file || !isSafeOutputPath(name)) throw new Error("Untracked output " + name);
    const data = await readFile(join(output, name));
    if (hash(data) !== file.sha256) throw new Error("Changed output " + name);
    return data;
  }
  function write(name: string, data: Buffer) {
    if (!isSafeOutputPath(name) || !files.has(name) || writes.has(name))
      throw new Error("Invalid label output " + name);
    writes.set(name, data);
  }
  const pretty = (doc: Document) => Buffer.from(JSON.stringify(doc, null, 2));
  const manifestFile = slug + "/manifest.json";
  const current = json(await read(manifestFile));
  if (current.id !== view.manifest.id || !equal(current.label, previous)) return;
  write(manifestFile, pretty({ ...view.manifest, label }));
  const parents = await rust.parents(slug);
  const direct: string[] = [];
  if (fresh) {
    const metaFile = slug + "/meta.json";
    const meta = json(await read(metaFile));
    if ("intlLabel" in meta || "label" in meta) {
      if (!equal(meta.intlLabel, previous) || meta.label !== previous.en[0]) return;
      write(metaFile, pretty({ ...meta, label: label.en[0], intlLabel: label }));
    }
    const snippet = (label: Label) => ({ id: current.id, type: "Manifest", label });
    const entry = "\n  " + JSON.stringify(slug) + ": ";
    const resourcePrefix = (label: Label) => entry + prefix(snippet(label), 1);
    const sitemapPrefix = (label: Label) => entry + prefix({ type: "Manifest", label: label.en[0] }, 1);
    await Promise.all([
      ...parents.map(async (parent) => {
        const name = parent ? parent + "/collection.json" : "collection.json";
        if (!files.has(name)) return;
        const bytes = await read(name);
        if (
          !bytes.includes('"hss:slug": ' + JSON.stringify(slug)) &&
          !bytes.includes('"id": ' + JSON.stringify(current.id))
        )
          return;
        write(
          name,
          replacePrefix(bytes, "\n    " + prefix(snippet(previous), 2), "\n    " + prefix(snippet(label), 2))
        );
        direct.push(parent);
      }),
      ...(
        [
          ["meta/resources.json", resourcePrefix],
          ["meta/sitemap.json", sitemapPrefix],
        ] as const
      ).map(async ([name, format]) => {
        if (files.has(name)) write(name, replacePrefix(await read(name), format(previous), format(label)));
      }),
    ]);
    if (!direct.includes("manifests")) return;
  }
  await policy.updateExports({ slug, id, label, previous, fresh, search: view.search, parents, read, write });
  index.entries = next;
  resource.label = label;
  return { index, pending: fresh ? input : undefined, writes };
}
