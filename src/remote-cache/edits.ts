import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { z } from "zod";
import type { BuildManifest } from "../output-contract.ts";
import { isSafeOutputPath } from "../output-validation.ts";
import { loadIndex, saveIndex } from "../util/manifest-labels.ts";
import { prepareEdit, configureEdit, storeContributions, type Index } from "../util/manifest-edits.ts";
import type { Publication } from "../util/publication.ts";
import { digest, hash } from "./client.ts";

export type EditPolicy = { hashes: Map<string, string>; collectors: string[] };
export const metadata = "_hss/edits.json";
const shard = (id: string) => "_hss/" + hash(id) + ".json";
const safe = z.string().refine(isSafeOutputPath);
const strings = z.array(z.string());
const mapping = z.record(z.string(), strings);
const schema = z
  .object({
    hashes: z.record(safe, digest),
    sources: z.record(
      safe,
      z
        .object({
          id: z.string(),
          slug: safe,
          storeId: z.string(),
          directory: safe,
          subResources: z.number().int().nonnegative().optional(),
          slugSource: z.string().optional(),
        })
        .strict()
    ),
    parents: mapping,
    references: mapping,
    order: strings,
    virtual: strings,
    memberships: mapping,
    collectorOutputs: mapping.optional(),
    collectors: strings,
  })
  .strict();

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Incompatible portable edit state");
}

// The graph database, absolute paths, prior machine's file stamps, environment
// and raw input documents are deliberately absent from the wire format.
export async function exportEdits(root: string, policy: EditPolicy, state: Publication["editState"]) {
  const index = await loadIndex<Index>(state.path, state.receipt);
  check(index?.parents && !state.receipt?.pending);
  const { parents, references, order, virtual, memberships, collectorOutputs } = index;
  const sources: z.infer<typeof schema>["sources"] = Object.create(null);
  for (const r of Object.values(index.sources)) {
    const name = relative(root, r.path);
    if (!policy.hashes.has(name)) continue;
    check(r.source.type === "disk" && r.source.filePath === r.path);
    const directory = relative(root, r.source.path);
    check(
      name.startsWith(directory + "/") && (r.source.relativePath ?? "") === relative(r.source.path, dirname(r.path))
    );
    const { id, slug, storeId, subResources, slugSource } = r;
    sources[name] = { id, slug, storeId, directory, subResources, slugSource };
  }
  check(Object.keys(sources).length);
  const files = new Map<string, Buffer>();
  const collectors = Object.keys(index.collectors);
  for (const id of collectors) {
    check(policy.collectors.includes(id) && !index.collectors[id].edits);
    const data = await readFile(state.path + "." + hash(id));
    check(hash(data) === index.collectors[id].digest);
    files.set(shard(id), data);
  }
  const wire = schema.parse({
    hashes: Object.fromEntries([...policy.hashes].sort()),
    sources,
    parents,
    references,
    order,
    virtual,
    memberships,
    collectorOutputs,
    collectors,
  });
  files.set(metadata, Buffer.from(JSON.stringify(wire)));
  for (const data of files.values()) check(!data.includes(root));
  return files;
}

export async function importEdits(
  root: string,
  policy: EditPolicy,
  state: Publication["editState"],
  files: Map<string, Buffer>,
  stage: string,
  manifest: BuildManifest,
  readBase?: (name: string) => Promise<Buffer>
) {
  const data = files.get(metadata);
  check(data);
  const { hashes, sources, collectors, ...graph } = schema.parse(JSON.parse(data.toString("utf8")));
  check(Object.keys(hashes).length === policy.hashes.size && files.size === collectors.length + 1);
  const inputs: string[] = [];
  for (const [name, current] of policy.hashes) {
    check(Object.hasOwn(hashes, name));
    if (hashes[name] === current) continue;
    check(Object.hasOwn(sources, name));
    inputs.push(join(root, name));
  }
  const index: Index = {
    ...graph,
    entries: state.stamps.flatMap((s) => s!.entries!),
    sources: {},
    collectors: Object.create(null),
  };
  for (const [name, { directory, ...source }] of Object.entries(sources)) {
    check(policy.hashes.has(name) && name.startsWith(directory + "/"));
    const path = join(root, name),
      dir = join(root, directory);
    index.sources[path] = {
      ...source,
      path,
      type: "Manifest",
      saveToDisk: true,
      source: { type: "disk", path: dir, filePath: path, relativePath: relative(dir, dirname(path)) },
    };
  }
  await mkdir(dirname(state.path), { recursive: true });
  for (const id of collectors) {
    const bytes = files.get(shard(id));
    check(bytes && policy.collectors.includes(id) && !Object.hasOwn(index.collectors, id));
    const values = JSON.parse(bytes.toString("utf8"));
    // Contributions may contain rebased IDs, so their old fingerprints
    // cannot be reused after materialization.
    index.collectors[id] = await storeContributions(state.path, id, values);
  }
  const { path, context, options, builtIns } = state;
  if (!inputs.length)
    return { writes: new Map<string, Buffer>(), labels: readBase ? undefined : await saveIndex(path, context, index) };
  const ready = await configureEdit(options, builtIns);
  try {
    const loaded = { ready, inputs: inputs.sort(), index, next: index.entries };
    const plan = await prepareEdit(
      path,
      {},
      state.policy,
      stage,
      manifest,
      undefined,
      true,
      options,
      builtIns,
      loaded,
      readBase
    );
    check(plan);
    for (const item of manifest.files) {
      const bytes = plan.writes.get(item.path);
      if (!bytes) continue;
      const digest = hash(bytes);
      if (item.sha256 === digest) {
        plan.writes.delete(item.path);
        continue;
      }
      item.sha256 = digest;
      item.bytes = bytes.length;
      if (!readBase) await writeFile(join(stage, item.path), bytes);
    }
    // The preview marker describes the pinned full build and is never
    // served. Preserve its timestamp to make identical overlays deduplicate.
    if (readBase) return { writes: plan.writes, labels: undefined };
    manifest.completedAt = new Date().toISOString();
    await writeFile(join(stage, "meta/build.json"), JSON.stringify(manifest, null, 2));
    return { writes: plan.writes, labels: await saveIndex(path, context, plan.index, plan.pending) };
  } finally {
    await rm(ready.tmp, { recursive: true, force: true });
  }
}

// Ref names are immutable. A second seed with different source content
// must advance its baseline instead of silently accepting the old snapshot.
export function matchesSeed(policy: EditPolicy, bytes: Buffer) {
  const { hashes } = schema.parse(JSON.parse(bytes.toString("utf8")));
  return (
    Object.keys(hashes).length === policy.hashes.size &&
    [...policy.hashes].every(([name, digest]) => hashes[name] === digest)
  );
}
