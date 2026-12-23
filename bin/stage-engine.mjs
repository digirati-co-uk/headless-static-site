// Release and preview builds must include every target, even if prepack
// rebuilds the JS bundle. Source checkouts can use the host build or Node.
import { chmod, copyFile, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const artifacts = process.env.HSS_NATIVE_DIR;
const platforms = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];
const host = process.platform + "-" + process.arch;

for (const platform of artifacts ? platforms : [host]) {
  if (!platforms.includes(platform)) continue;
  const source = artifacts ? join(artifacts, platform, "hss-engine") : join(root, "rust/target/release/hss-engine");
  if (!artifacts) {
    try {
      await stat(source);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
  }
  const directory = join(root, "build/native", platform);
  const binary = join(directory, "hss-engine");
  await mkdir(directory, { recursive: true });
  await copyFile(source, binary);
  // Actions artifact downloads reset the executable bit.
  await chmod(binary, 0o755);
}
