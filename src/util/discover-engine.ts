import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Only run an executable owned by this HSS installation. Never search the
// site being built, node_modules/.bin or PATH for code to execute.
export function discoverEngine() {
  if (process.env.HSS_DISABLE_RUST === "1" || !["linux", "darwin"].includes(process.platform)) return;
  const here = dirname(fileURLToPath(import.meta.url));
  const root = basename(here) === "util" && basename(dirname(here)) === "src" ? dirname(dirname(here)) : dirname(here);
  try {
    if (JSON.parse(readFileSync(join(root, "package.json"), "utf8")).name !== "iiif-hss") return;
  } catch {
    return;
  }
  for (const path of [
    join(root, "rust/target/release/hss-engine"),
    join(root, "build/native", process.platform + "-" + process.arch, "hss-engine"),
  ]) {
    try {
      if (!statSync(path).isFile() || realpathSync(path) !== path) continue;
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // Node also supports incremental publication if no native build exists.
    }
  }
}
