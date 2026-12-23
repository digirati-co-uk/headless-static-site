import { gzipSync, gunzipSync } from "node:zlib";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { readBuildManifest, validateBuildManifest, validatePortableRuntimeHints } from "../output-validation.ts";
import packageJson from "../../package.json";
import type { RustEngine } from "../util/rust-engine.ts";
import type { OutputFile } from "../output-contract.ts";
import { CacheClient, concurrent, digest, hash, type Pack, type Context, type Snapshot } from "./client.ts";

export const neutral = "https://hss-portable.invalid";
const marker = "meta/build.json";
const MiB = 1048576;
const number = z.number().int().nonnegative();
const pack = z
  .object({ hash: digest, size: number.positive().max(16 * MiB), expanded: number.positive().max(64 * MiB) })
  .strict();
const entry = z
  .object({ path: z.string().min(1).max(512), pack: number, offset: number, size: number, hash: digest })
  .strict();
const format = z
  .object({
    action: digest,
    packs: z.array(pack).min(1).max(512),
    version: z.literal(1),
    project: z.string().uuid(),
    epoch: number.positive(),
    codec: z.literal("gzip"),
    files: z.array(entry).min(1).max(25000),
  })
  .strict();

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid cache snapshot");
}
function paths(names: string[]) {
  const dirs = new Map<string, string>(),
    seen = new Set<string>();
  let last = "";
  for (const path of names) {
    const parts = path.split("/"),
      key = path.toLowerCase();
    check(path > last && !seen.has(key) && !dirs.has(key) && parts.length <= 32 && path.length <= 512);
    for (const s of parts)
      check(
        /^[-a-zA-Z0-9_. @+(),~%=]+$/.test(s) &&
          s.length <= 255 &&
          !/[. ]$/.test(s) &&
          !s.startsWith(" ") &&
          !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)|^\.env(\.|$)|^\.git$/i.test(s)
      );
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/"),
        k = dir.toLowerCase();
      check(!seen.has(k) && (!dirs.has(k) || dirs.get(k) === dir));
      dirs.set(k, dir);
    }
    seen.add(key);
    last = path;
  }
  check(names.includes(marker));
}

export function parseSnapshot(bytes: Buffer, ref: Snapshot["envelope"]) {
  check(bytes.length <= 4 * MiB && hash(bytes) === ref.manifest);
  const m = format.parse(JSON.parse(bytes.toString("utf8")));
  check(
    bytes.equals(Buffer.from(JSON.stringify(m))) &&
      m.action === ref.action &&
      m.project === ref.project &&
      m.epoch === ref.epoch
  );
  check(new Set(m.packs.map((p) => p.hash)).size === m.packs.length);
  check(
    ref.stored <= 2048 * MiB &&
      ref.expanded <= 8192 * MiB &&
      ref.stored === m.packs.reduce((n, p) => n + p.size, bytes.length) &&
      ref.expanded === m.packs.reduce((n, p) => n + p.expanded, 0)
  );
  paths(m.files.map((f) => f.path));
  const offsets = m.packs.map(() => 0);
  for (const f of m.files) {
    check(f.pack < offsets.length && f.offset === offsets[f.pack] + 4);
    offsets[f.pack] = f.offset + f.size;
  }
  check(m.packs.every((p, i) => p.expanded === offsets[i]));
  return m;
}

export async function freeze(
  client: CacheClient,
  ctx: Context,
  action: string,
  output: string,
  stage: string,
  portable: boolean,
  state = new Map<string, Buffer>()
) {
  const site = await readBuildManifest(output);
  check(
    site.mode === "full" && site.hssVersion === packageJson.version && (!portable || site.canonicalBaseUrl === neutral)
  );
  const metadata = Buffer.from(JSON.stringify(site, null, 2));
  check(!site.files.some((f) => /^_hss(\/|$)/i.test(f.path)));
  const extra = Array.from(state, ([path, data]) => ({ path, bytes: data.length, sha256: hash(data) }));
  check(extra.reduce((n, f) => n + f.bytes, 0) <= 128 * MiB);
  const names = [...site.files, ...extra, { path: marker, bytes: metadata.length, sha256: hash(metadata) }].sort(
    (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  );
  const root = await realpath(output);
  return packFiles(client, ctx, action, stage, names, async (f) => {
    const privateData = state.get(f.path);
    if (privateData) return privateData;
    const path = join(root, f.path);
    const info = await lstat(path);
    check(info.isFile() && info.nlink === 1 && info.size === f.bytes && (await realpath(path)) === path);
    const data = await readFile(path);
    if (portable && data.includes("hss-portable.invalid")) check(/\.jsonl?$/.test(f.path) && data.includes(neutral));
    return data;
  });
}

// Only packs containing an accessed file need to cross the network. Isolate
// private state, the completion marker and aggregate files from manifest data.
function group(path: string) {
  if (path === marker || path.startsWith("_hss/")) return path;
  if (path === "collection.json" || path === "manifests/collection.json") return "collection";
  return path.startsWith("meta/") ? "metadata" : "resources";
}

export async function packFiles(
  client: CacheClient,
  ctx: Context,
  action: string,
  stage: string,
  names: OutputFile[],
  read: (f: OutputFile) => Promise<Buffer>
) {
  check(names.length <= 25000 && names.reduce((n, f) => n + f.bytes + 4, 0) <= 8192 * MiB);
  paths(names.map((f) => f.path));
  // Allow larger static exports to stay within the Worker inventory cap.
  const target = Math.max(MiB, Math.ceil(names.reduce((n, f) => n + f.bytes + 4, 0) / 240));
  const packs: Pack[] = [],
    files: z.infer<typeof entry>[] = [];
  let stored = 0;
  async function encode(rows: { file: OutputFile; data: Buffer }[]): Promise<void> {
    const raw = Buffer.concat(
      rows.flatMap(({ data }) => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length);
        return [len, data];
      })
    );
    const bytes = gzipSync(raw, { level: 1 });
    if (bytes.length > 16 * MiB) {
      check(rows.length > 1);
      const mid = rows.length >> 1;
      await encode(rows.slice(0, mid));
      await encode(rows.slice(mid));
      return;
    }
    const id = hash(bytes);
    stored += bytes.length;
    check(stored <= 2048 * MiB && packs.length < 512 && !packs.some((p) => p.hash === id));
    let offset = 0;
    for (const { file } of rows) {
      files.push({ path: file.path, pack: packs.length, offset: offset + 4, size: file.bytes, hash: file.sha256 });
      offset += 4 + file.bytes;
    }
    packs.push({ hash: id, size: bytes.length, expanded: raw.length });
    await writeFile(join(stage, id), bytes, { flag: "wx", mode: 0o600 });
  }
  for (let i = 0; i < names.length; ) {
    const start = i;
    let length = 0;
    while (
      i < names.length &&
      (start === i || (group(names[i].path) === group(names[start].path) && length + names[i].bytes + 4 <= target)) &&
      length + names[i].bytes + 4 <= 64 * MiB
    ) {
      length += names[i++].bytes + 4;
    }
    check(i > start);
    const rows = names.slice(start, i).map((file) => ({ file, data: Buffer.alloc(0) as Buffer }));
    await concurrent(
      rows,
      async (row) => {
        const f = row.file;
        const data = await read(f);
        check(data.length === f.bytes && hash(data) === f.sha256);
        client.checkPublic(data);
        row.data = data;
      },
      24
    );
    await encode(rows);
  }
  const manifest = Buffer.from(
    JSON.stringify({ action, packs, version: 1, project: ctx.project, epoch: ctx.epoch, codec: "gzip", files })
  );
  check(manifest.length <= 4 * MiB && manifest.length + stored <= 2048 * MiB);
  client.checkPublic(manifest);
  return Object.assign(() => client.publish(ctx, action, packs, manifest, (id) => readFile(join(stage, id))), {
    digest: hash(manifest),
    stored: stored + manifest.length,
  });
}

// Only a reserved origin generated in a dedicated seed is portable. Never
// guess ownership from an existing deployment name or touch binary exports.
export function materialize(path: string, bytes: Buffer, base?: string) {
  if (!base || base === neutral || !bytes.includes("hss-portable.invalid")) return bytes;
  check(/\.jsonl?$/.test(path));
  const text = bytes.toString("utf8");
  check(Buffer.from(text).equals(bytes));
  const occurrences = text.split(neutral).length - 1;
  check(bytes.length + occurrences * (base.length - neutral.length) <= 64 * MiB);
  const next = text.replaceAll(neutral, () => base);
  check(!next.includes("hss-portable.invalid") && Buffer.byteLength(next) <= 64 * MiB);
  return Buffer.from(next);
}

async function expand(client: CacheClient, p: Pack, lease: string) {
  const bytes = await client.download("objects", p.hash, lease, p.size);
  check(bytes.length === p.size);
  const raw = gunzipSync(bytes, { maxOutputLength: p.expanded });
  check(raw.length === p.expanded);
  return raw;
}

function checkedSlice(raw: Buffer, f: z.infer<typeof entry>) {
  check(raw.readUInt32BE(f.offset - 4) === f.size);
  const input = raw.subarray(f.offset, f.offset + f.size);
  check(hash(input) === f.hash);
  return input;
}

export async function snapshotFile(client: CacheClient, ref: Snapshot, path: string) {
  const { envelope: e, lease } = ref;
  const m = parseSnapshot(await client.download("manifests", e.manifest, lease, 4 * MiB), e);
  const file = m.files.find((f) => f.path === path);
  check(file);
  return checkedSlice(await expand(client, m.packs[file.pack], lease), file);
}

export async function unpack(
  client: CacheClient,
  ref: Snapshot,
  stage: string,
  base?: string,
  state?: Map<string, Buffer>,
  engine?: RustEngine
) {
  const { envelope: e, lease } = ref;
  const m = parseSnapshot(await client.download("manifests", e.manifest, lease, 4 * MiB), e);
  const results = new Map<string, OutputFile>();
  const dirs = new Set<string>();
  let privateBytes = 0;
  for (const f of m.files) {
    if (/^_hss(\/|$)/i.test(f.path)) check(state && /^_hss\/(edits|[a-f0-9]{64})\.json$/.test(f.path));
    else dirs.add(dirname(join(stage, f.path)));
  }
  await concurrent(
    [...dirs],
    async (dir) => {
      await mkdir(dir, { recursive: true });
    },
    16
  );
  let original: Buffer | undefined;
  let expanded = 0;
  // Pipeline bounded downloads with the single native session. Private
  // packs and the marker always stay in the host, outside the public tree.
  let queue = Promise.resolve();
  const rows = m.packs.map(() => [] as typeof m.files);
  for (const f of m.files) rows[f.pack].push(f);
  await concurrent(
    m.packs,
    async (p) => {
      const entries = rows[m.packs.indexOf(p)];
      if (engine && entries.every((f) => f.path !== marker && !f.path.startsWith("_hss/"))) {
        const bytes = await client.download("objects", p.hash, lease, p.size);
        check(bytes.length === p.size);
        queue = queue.then(async () => {
          const restored = await engine.restorePack(stage, bytes, p, entries, base);
          for (const [i, { bytes, sha256, hints }] of restored.entries()) {
            const path = entries[i].path;
            expanded += bytes;
            check(expanded <= 8192 * MiB);
            if (hints !== undefined) validatePortableRuntimeHints(hints, path);
            results.set(path, { path, bytes, sha256 });
          }
        });
        return queue;
      }
      const raw = await expand(client, p, lease);
      await concurrent(
        entries,
        async (f) => {
          const input = checkedSlice(raw, f);
          if (f.path === marker) {
            original = Buffer.from(input);
            return;
          }
          const data = materialize(f.path, input, base);
          expanded += data.length;
          check(expanded <= 8192 * MiB);
          if (f.path.startsWith("_hss/")) {
            privateBytes += data.length;
            check(privateBytes <= 128 * MiB);
            state!.set(f.path, Buffer.from(data));
            return;
          }
          if (f.path.endsWith("/meta.json")) validatePortableRuntimeHints(JSON.parse(data.toString("utf8")), f.path);
          results.set(f.path, { path: f.path, bytes: data.length, sha256: data === input ? f.hash : hash(data) });
          await writeFile(join(stage, f.path), data, { flag: "wx" });
        },
        8
      );
    },
    m.packs.every((p) => p.expanded <= 16 * MiB) ? 6 : 2
  );
  check(original);
  const site = validateBuildManifest(JSON.parse(original.toString("utf8")));
  check(
    site.mode === "full" &&
      site.hssVersion === packageJson.version &&
      (!base || site.canonicalBaseUrl === neutral) &&
      site.files.length === results.size
  );
  const byPath = new Map(m.files.map((f) => [f.path, f]));
  for (const item of site.files) {
    const f = byPath.get(item.path);
    check(f && f.hash === item.sha256 && f.size === item.bytes && results.has(item.path));
  }
  const final = validateBuildManifest(JSON.parse(materialize(marker, original, base).toString("utf8")));
  final.files = site.files.map((f) => results.get(f.path)!);
  check(!base || final.canonicalBaseUrl === base);
  await writeFile(join(stage, marker), base ? Buffer.from(JSON.stringify(final, null, 2)) : original, { flag: "wx" });
  return final;
}

// Legacy Workers only support 8 MiB JSON inside 16 MiB packs. The build
// marker stays capped even when the Worker can stream larger public files.
export function previewLimits(advertised?: { json: number; expanded: number }) {
  const json = Math.min(advertised?.json ?? 8 * MiB, 32 * MiB);
  return {
    expanded: Math.min(advertised?.expanded ?? 16 * MiB, 64 * MiB),
    file: (path: string) => (path === marker || path.startsWith("_hss/") || !path.endsWith(".json") ? 8 * MiB : json),
  };
}

// Read the signed index first. Verify a pack once on first use, including all
// of its entries, and keep only a bounded working set of expanded bytes.
export async function openSnapshot(client: CacheClient, ref: Snapshot, limits = previewLimits()) {
  const { envelope: e, lease } = ref;
  const m = parseSnapshot(await client.download("manifests", e.manifest, lease, 4 * MiB), e);
  const byPath = new Map(m.files.map((f) => [f.path, f]));
  const rows = m.packs.map(() => [] as typeof m.files);
  const state = new Map<string, Buffer>();
  const privateFiles = m.files.filter((f) => f.path.startsWith("_hss/"));
  check(privateFiles.reduce((n, f) => n + f.size, 0) <= 128 * MiB);
  for (const f of m.files) {
    if (/^_hss(\/|$)/i.test(f.path)) check(/^_hss\/(edits|[a-f0-9]{64})\.json$/.test(f.path));
    if (f.path.endsWith(".json") && !f.path.startsWith("_hss/"))
      check(f.size <= limits.file(f.path) && m.packs[f.pack].expanded <= limits.expanded);
    rows[f.pack].push(f);
  }
  const stats = { packs: 0, totalPacks: m.packs.length, downloadedBytes: 0 };
  const loaded = new Map<number, Promise<Buffer>>();
  let resident = 0;
  async function read(name: string) {
    const f = byPath.get(name);
    check(f);
    let pack = loaded.get(f.pack);
    if (!pack) {
      const p = m.packs[f.pack];
      stats.packs++;
      stats.downloadedBytes += p.size;
      while (resident + p.expanded > 64 * MiB && loaded.size) {
        const oldest = loaded.keys().next().value!;
        loaded.delete(oldest);
        resident -= m.packs[oldest].expanded;
      }
      resident += p.expanded;
      pack = expand(client, p, lease).then((raw) => {
        for (const file of rows[f.pack]) checkedSlice(raw, file);
        return raw;
      });
      loaded.set(f.pack, pack);
    }
    const bytes = (await pack).subarray(f.offset, f.offset + f.size);
    if (name.endsWith("/meta.json")) validatePortableRuntimeHints(JSON.parse(bytes.toString("utf8")), name);
    return bytes;
  }
  const [original] = await Promise.all([
    read(marker),
    concurrent(privateFiles, async (f) => {
      state.set(f.path, Buffer.from(await read(f.path)));
    }),
  ]);
  const manifest = validateBuildManifest(JSON.parse(original.toString("utf8")));
  check(
    manifest.mode === "full" && manifest.hssVersion === packageJson.version && manifest.canonicalBaseUrl === neutral
  );
  check(manifest.files.length + 1 + state.size === m.files.length);
  for (const item of manifest.files) {
    const f = byPath.get(item.path);
    check(!state.has(item.path) && f && f.hash === item.sha256 && f.size === item.bytes);
  }
  return { manifest, read, state, stats };
}
