import { readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { isYamlFile } from "./read-iiif-file.ts";
import type { RustEngine, SourceSummary as Summary } from "./rust-engine.ts";

async function signature(path: string) {
  const s = await stat(path, { bigint: true });
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join("/");
}

export function createFiletypeCache(cacheFile: string, reuse = true) {
  let loaded: Promise<void> | undefined;
  const entries = new Map<string, Summary>();
  const checked = new Set<string>();
  // Parsed trees belong to this build only. Vault may mutate the object it consumes.
  const pending = new Map<string, any>();
  let changed = false;
  let rust: RustEngine | undefined;
  let primed: Map<string, Summary> | undefined;
  const updates = new Map<string, Summary>();

  async function load() {
    if (!reuse || rust) return;
    try {
      const saved = JSON.parse(await readFile(cacheFile, "utf8"));
      if (saved?.version === 1) {
        for (const [path, entry] of saved.entries) entries.set(path, entry);
      }
    } catch {
      entries.clear();
    }
  }

  return {
    useRust(engine: RustEngine) {
      rust = engine;
    },
    async prime(paths: string[]) {
      if (rust) primed = await rust.scan(paths.map((path) => resolve(path)));
    },
    async getFileType(filePath: string) {
      await (loaded ||= load());
      const path = resolve(filePath);
      const hit = primed?.get(path);
      if (hit) {
        primed!.delete(path);
        checked.add(path);
        entries.set(path, hit);
        return hit.type;
      }
      const key = await signature(path).catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (!key) {
        entries.delete(path);
        checked.delete(path);
        pending.delete(path);
        return null;
      }
      if (/(^|[\\/])_?collection\.(json|ya?ml)$/.test(path)) return "Collection";
      checked.add(path);
      const previous = entries.get(path);
      if (previous?.signature === key) return previous.type;

      const text = await readFile(path, "utf8");
      const source = isYamlFile(path) ? parseYaml(text) : JSON.parse(text);
      const json = source?.default || source;
      const type = json?.type || json?.["@type"];
      const entry = {
        signature: key,
        type: type === "sc:Manifest" ? "Manifest" : type === "sc:Collection" ? "Collection" : type,
        id: source?.id || source?.["@id"],
        label: structuredClone(source?.label),
      };
      entries.set(path, entry);
      if (rust) updates.set(path, entry);
      pending.set(path, source);
      changed = true;
      return entry.type;
    },
    summary(path: string) {
      const key = resolve(path);
      return checked.has(key) ? entries.get(key) : undefined;
    },
    async takeSource(filePath: string) {
      const path = resolve(filePath);
      if (!pending.has(path)) return;
      const source = pending.get(path);
      pending.delete(path);
      if (entries.get(path)?.signature === (await signature(path))) return source;
    },
    async save() {
      pending.clear();
      if (rust) {
        await rust.remember(updates);
        updates.clear();
        return;
      }
      if (changed) await writeFile(cacheFile, JSON.stringify({ version: 1, entries: [...entries] }));
    },
  };
}
