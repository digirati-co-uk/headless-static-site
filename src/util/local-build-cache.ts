import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";

type Entry = { signature: string; sha256: string; text?: string; deflated?: string };
const maxPayload = 64 * 1024 * 1024;
const maxVault = 8 * 1024 * 1024;
const packed = new Set(["resource.json", "meta.json", "indices.json", "search-record.json", "caches.json"]);

function signature(path: string) {
  const s = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!s?.isFile() || s.nlink !== 1n || !s.ctimeNs) return;
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join("/");
}

// An optional accelerator for trusted local builds. Paths from the index are
// lookup keys only. Every filesystem operation uses a path supplied by HSS
// or discovered by walking the current output without following symlinks.
export class LocalBuildCache {
  private entries = new Map<string, Entry>();
  private used = new Set<string>();
  private previous = new Set<string>();
  private index: string;
  private payload = 0;
  private directories: string[] = [];

  isVault(path: string) {
    return path.startsWith(this.cache + sep) && path.endsWith(sep + "vault.json");
  }

  constructor(
    private cache: string,
    private output: string
  ) {
    this.index = join(cache, "_local-files.json");
  }

  async prepare() {
    try {
      const data = JSON.parse(await readFile(this.index, "utf8"));
      if (data?.version !== 2 || data.output !== this.output) return false;
      this.entries = new Map(data.entries);
      for (const entry of this.entries.values()) this.payload += entry.text?.length || entry.deflated?.length || 0;
    } catch {
      this.entries.clear();
      return false;
    }
    if (!lstatSync(this.output, { throwIfNoEntry: false })?.isDirectory()) return false;
    const visit = (dir: string) => {
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, item.name);
        if (item.isDirectory()) {
          visit(path);
          this.directories.push(path);
        } else if (item.isFile() && path.endsWith(".json") && this.valid(path)) this.previous.add(path);
        else unlinkSync(path);
      }
    };
    // SQLite, external producers and copies still start with clean destinations.
    const meta = join(this.output, "meta");
    const marker = join(meta, "build.json");
    if (!lstatSync(meta, { throwIfNoEntry: false })?.isDirectory() || !this.valid(marker)) return false;
    unlinkSync(marker);
    visit(this.output);
    return true;
  }

  prune(written: Set<string>) {
    for (const path of this.previous) {
      if (!written.has(path) && this.valid(path)) unlinkSync(path);
    }
    // Most directories still have written descendants. Only open potential
    // orphans, retaining the bottom-up deletion order for nested folders.
    const populated = new Set<string>();
    for (const file of written) {
      if (!file.startsWith(this.output + sep)) continue;
      for (let dir = dirname(file); dir !== this.output && !populated.has(dir); dir = dirname(dir)) populated.add(dir);
    }
    for (const path of this.directories) {
      if (populated.has(path)) continue;
      if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() && !readdirSync(path).length) rmdirSync(path);
    }
  }

  private valid(path: string) {
    const entry = this.entries.get(path);
    if (!entry?.signature || signature(path) !== entry.signature) return;
    return entry;
  }

  matches(path: string, sha256: string) {
    if (this.entries.get(path)?.sha256 !== sha256 || !this.valid(path)) return false;
    this.used.add(path);
    return true;
  }

  read(path: string) {
    const entry = this.entries.get(path);
    if (!entry || !path.startsWith(this.cache + sep) || !this.valid(path)) return;
    let text = entry.text;
    if (entry.deflated && this.isVault(path)) {
      try {
        text = inflateRawSync(Buffer.from(entry.deflated, "base64"), { maxOutputLength: maxVault }).toString("utf8");
      } catch {
        return;
      }
    }
    if (typeof text !== "string" || createHash("sha256").update(text).digest("hex") !== entry.sha256) return;
    this.used.add(path);
    return text;
  }

  record(path: string, sha256: string, data: string | Buffer) {
    const internal = path.startsWith(this.cache + sep);
    if (!internal && !path.startsWith(this.output + sep)) return;
    const key = signature(path);
    if (!key) return;
    const old = this.entries.get(path);
    this.payload -= old?.text?.length || old?.deflated?.length || 0;
    const entry: Entry = { signature: key, sha256 };
    // Bound optional copies independently of dataset size. Each Vault can be
    // inflated on demand, without materializing the entire site at startup.
    if (internal && typeof data === "string" && this.payload < maxPayload) {
      if (data.length <= 65536 && packed.has(basename(path))) entry.text = data;
      else if (this.isVault(path) && Buffer.byteLength(data) <= maxVault) {
        entry.deflated = deflateRawSync(data, { level: 1 }).toString("base64");
      }
      const cost = entry.text?.length || entry.deflated?.length || 0;
      if (this.payload + cost <= maxPayload) this.payload += cost;
      else {
        delete entry.text;
        delete entry.deflated;
      }
    }
    this.entries.set(path, entry);
    this.used.add(path);
  }

  async commit() {
    const tmp = this.index + "." + randomUUID();
    const entries = [...this.used].map((path) => [path, this.entries.get(path)]);
    try {
      await writeFile(tmp, JSON.stringify({ version: 2, output: this.output, entries }), { flag: "wx" });
      await rename(tmp, this.index);
    } finally {
      await rm(tmp, { force: true });
    }
  }
}
