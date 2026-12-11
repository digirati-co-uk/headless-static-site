import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { cwd } from "node:process";
import { pathToFileURL } from "node:url";
import { captureScriptRegistry, type ScriptRegistry } from "../../lib/scripts.js";
import { pythonExtract } from "./python-api.ts";
import { readAllFiles } from "./read-all-files.ts";

export async function getScriptImportSpecifier(file: string) {
  const source = await readFile(file);
  const version = createHash("sha1").update(source).digest("hex");
  const fileUrl = pathToFileURL(file).href;
  return `${fileUrl}?v=${version}`;
}

// Reuse the definitions produced by a cached ESM evaluation. Store the registry
// alongside the import promise so concurrent builds can share one evaluation.
const loadedModules = new Map<string, Promise<ScriptRegistry>>();

export async function loadScripts(
  options: { scripts?: string; python?: boolean; debug?: boolean; cwd?: string },
  log: (text: string) => void = () => void 0
) {
  const registries: ScriptRegistry[] = [];
  if (!options.scripts) return registries;
  const scriptsPath = resolve(options.cwd || cwd(), options.scripts);
  if (!existsSync(scriptsPath)) return registries;
  const allFiles = Array.from(readAllFiles(scriptsPath)).filter((file) =>
    [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"].includes(extname(file)) ||
    (options.python && file.endsWith("extract.py"))
  );
  log(`Loading ${allFiles.length} script(s)`);
  for (const file of allFiles) {
    try {
      if (file.endsWith("extract.py")) {
        registries.push(await captureScriptRegistry(() => pythonExtract(file, options.debug)));
      } else {
        const specifier = await getScriptImportSpecifier(file);
        let pending = loadedModules.get(specifier);
        if (!pending) {
          pending = captureScriptRegistry(() => import(/* @vite-ignore */ specifier));
          loadedModules.set(specifier, pending);
        }
        registries.push(await pending);
      }
    } catch (error) {
      throw new Error(`Failed to load IIIF script ${file}: ${error instanceof Error ? error.message : error}`, { cause: error });
    }
  }
  return registries;
}
