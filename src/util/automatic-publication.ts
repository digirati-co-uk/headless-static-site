import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { PublicationPolicy } from "./publication.ts";
import type { ManifestEditPolicy } from "./manifest-edits.ts";

// Discover inputs before loading project code. Split only ancestors of the
// output/cache so nested output paths cannot hide their source siblings.
export function projectInputs(root: string, cache: string, output: string) {
  const paths: string[] = [];
  function visit(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const path = join(dir, entry.name);
      if (path === output || path === cache) continue;
      if (dir === root && entry.name === ".env" && entry.isFile()) {
        // A file containing only transport settings has no site semantics.
        // Mixed or ambiguous dotenv input keeps conservative local invalidation.
        let contents: string;
        try {
          contents = readFileSync(path, "utf8");
        } catch {
          paths.push(path);
          continue;
        }
        const lines = contents.split(/\r?\n/);
        if (
          lines.every((line) =>
            /^\s*(?:#.*|(?:export\s+)?HSS_CACHE(?:_KEY)?\s*=\s*["']?[\w-]*["']?\s*(?:#.*)?)?$/.test(line)
          )
        )
          continue;
      }
      if (entry.isDirectory() && [output, cache].some((p) => p.startsWith(path + sep))) visit(path);
      else paths.push(path);
    }
  }
  visit(root);
  if (!existsSync(join(root, ".git"))) {
    for (let dir = dirname(root); dir !== dirname(dir); dir = dirname(dir)) {
      for (const name of [
        "package.json",
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        "package-lock.json",
        "yarn.lock",
        "bun.lock",
        "patches",
        ".npmrc",
      ]) {
        const path = join(dir, name);
        if (existsSync(path)) paths.push(path);
      }
      if (existsSync(join(dir, ".git"))) break;
    }
  }
  return paths.sort();
}

type Change = Parameters<ManifestEditPolicy["updateExports"]>[0];
type RecordData = Record<string, any>;
const pretty = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2));
const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Only normalize the standard, single-table manifest database. Preserve
// schema and every row. A different schema requires full publication.
async function openDatabase(path: string, readOnly: boolean) {
  const moduleName = "node:sqlite";
  const { DatabaseSync } = await import(moduleName);
  const db = new DatabaseSync(path, { readOnly });
  try {
    const schema = db.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all();
    const columns = db.prepare("PRAGMA table_info(manifests)").all();
    if (
      schema.some((row: RecordData) => row.type !== "index" && (row.type !== "table" || row.name !== "manifests")) ||
      columns.map((c: RecordData) => c.name).join(",") !== "id,label,slug,thumbnail" ||
      columns[0].pk !== 1
    )
      throw new Error("Unsupported manifest database");
    return { db, schema };
  } catch (error) {
    db.close();
    throw error;
  }
}

const equivalenceKey: NonNullable<PublicationPolicy["equivalenceKey"]> = async (file, directory) => {
  const path = join(directory, file.path);
  if (file.path === "meta/all-indices.json") {
    const indices = JSON.parse(await readFile(path, "utf8"));
    return fingerprint(
      Object.keys(indices)
        .sort()
        .map((k) => [k, indices[k].map((v: unknown) => JSON.stringify(v)).sort()])
    );
  }
  if (file.path === "meta/manifests.db") {
    try {
      const { db, schema } = await openDatabase(path, true);
      try {
        return fingerprint([schema, db.prepare("SELECT * FROM manifests ORDER BY id").all()]);
      } finally {
        db.close();
      }
    } catch {
      return;
    }
  }
};

// Read the row produced by the project's actual enrichment. Never infer a
// database label, thumbnail or omission rule from the resource's metadata.
async function mergeDatabase({ id, slug, read, write }: Change, bytes: Buffer) {
  const tmp = await mkdtemp(join(tmpdir(), "hss-rows-"));
  const name = "meta/manifests.db";
  const input = join(tmp, "one.db"),
    output = join(tmp, "all.db");
  try {
    await Promise.all([writeFile(input, bytes), read(name).then((b) => writeFile(output, b))]);
    const source = await openDatabase(input, true);
    try {
      const rows = source.db.prepare("SELECT * FROM manifests LIMIT 2").all();
      const [row] = rows;
      if (rows.length > 1 || (row && (row.id !== id || row.slug !== slug))) throw new Error("Unexpected database row");
      const target = await openDatabase(output, false);
      try {
        if (!isDeepStrictEqual(source.schema, target.schema)) throw new Error("Database schema changed");
        const previous = target.db.prepare("SELECT * FROM manifests WHERE id=?").get(id);
        if (isDeepStrictEqual(previous, row)) return;
        if (previous && previous.slug !== slug) throw new Error("Ambiguous manifest ID");
        target.db.prepare("DELETE FROM manifests WHERE id=?").run(id);
        if (row)
          target.db
            .prepare("INSERT INTO manifests(id,label,slug,thumbnail) VALUES (?,?,?,?)")
            .run(id, row.label, row.slug, row.thumbnail);
      } finally {
        target.db.close();
      }
    } finally {
      source.db.close();
    }
    write(name, await readFile(output));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

function replaceRecord(bytes: Buffer, record: RecordData) {
  if (!record.slug) throw new Error("Search record lacks a slug");
  const key = '"slug":' + JSON.stringify(record.slug);
  const at = bytes.indexOf(key);
  if (at < 0 || bytes.indexOf(key, at + 1) >= 0) throw new Error("Ambiguous search record");
  const start = bytes.lastIndexOf(10, at) + 1;
  const end = bytes.indexOf(10, at);
  const stop = end < 0 ? bytes.length : end;
  if (JSON.parse(bytes.subarray(start, stop).toString()).slug !== record.slug) throw new Error("Search slug changed");
  return Buffer.concat([bytes.subarray(0, start), Buffer.from(JSON.stringify(record)), bytes.subarray(stop)]);
}

async function updateExports(change: Change) {
  const { slug, search, virtualParents, read, write, project, fresh, has, binary } = change;
  const db = "meta/manifests.db";
  if (binary.has(db) && !has(db)) throw new Error("New manifest database");
  if (has(db)) {
    const bytes = binary.get(db);
    if (!bytes) throw new Error("Missing incremental database");
    await mergeDatabase(change, bytes);
  }
  if ([...binary.keys()].some((k) => k !== db)) throw new Error("Unknown binary export");
  const file = slug + "/search-record.json";
  if (!search?.record && !has(file)) return;
  if (has(file) && search && !search.indexes?.length) {
    const previous = JSON.parse((await read(file)).toString());
    if (previous.indexes?.length) throw new Error("Search index removed");
    write(file, pretty(search));
    return;
  }
  if (!search?.record || !has(file)) throw new Error("Search record membership changed");
  const prior = JSON.parse((await read(file)).toString());
  const old = prior.record;
  if (!isDeepStrictEqual(search.indexes, prior.indexes) || !old || search.record.slug !== slug)
    throw new Error("Search index changed");
  // Preserve fields added by collection membership and featured-part-of.
  const record: RecordData = { ...search.record };
  if (Object.hasOwn(old, "collections") && Array.isArray(record.collections) && !record.collections.length)
    record.collections = old.collections;
  for (const key of ["partOf", "collectionSlugs", "background"])
    if (Object.hasOwn(old, key) && !Object.hasOwn(record, key)) record[key] = old[key];
  const next = { ...search, record };
  write(file, pretty(next));
  const parents: RecordData[] = [];
  for (const parent of record.collections || []) {
    if (!virtualParents.includes(parent)) continue;
    const path = parent + "/search-record.json";
    if (!has(path)) continue;
    const item = JSON.parse((await read(path)).toString());
    const { thumbnail, ...rest } = item.record;
    if (!thumbnail) continue;
    // Fresh folder extraction supplies thumbnail before plaintext. The warm
    // collection finalizer adds it afterwards, before featured membership.
    const labelChanged = !isDeepStrictEqual(old.full_label, record.full_label);
    if (!labelChanged && fresh && Object.keys(item.record).at(-1) === "thumbnail") continue;
    const entries = Object.entries(rest);
    const pos = entries.findIndex(([key]) => key === (fresh && labelChanged ? "plaintext" : "partOf"));
    entries.splice(pos < 0 ? entries.length : pos, 0, ["thumbnail", thumbnail]);
    const parentRecord = { ...Object.fromEntries(entries) };
    if (!isDeepStrictEqual(item.indexes, search.indexes)) throw new Error("Folder search index differs");
    write(path, pretty({ ...item, record: parentRecord }));
    parents.push(parentRecord);
  }
  for (const name of search.indexes || []) {
    const path = "meta/search/" + name + ".jsonl";
    if (!has(path)) continue;
    let data = replaceRecord(await read(path), project(record, name));
    for (const parent of parents) data = replaceRecord(data, parent);
    write(path, data);
  }
}

export function automaticPublication(root: string, cache: string, output: string, rust: boolean): PublicationPolicy {
  return {
    deterministic: true,
    version: rust ? "hss-local-v2" : "hss-local-node-v3",
    inputs: projectInputs(root, cache, output),
    // Launcher bookkeeping changes between invocations of the same build.
    environment: Object.keys(process.env)
      .filter((name) => !["_", "OLDPWD", "SHLVL", "HSS_CACHE", "HSS_CACHE_KEY"].includes(name))
      .sort(),
    equivalenceKey,
    // Resolved from the configured pipeline during a full observation.
    manifestEdits: { stores: [], collectors: [], updateExports },
  };
}
