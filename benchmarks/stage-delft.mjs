import { access, cp, mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [appDirectory, packageDirectory] = process.argv.slice(2);
if (!appDirectory) {
  throw new Error("Usage: node benchmarks/stage-delft.mjs <Delft apps/iiif directory> [built HSS package directory]");
}

const appSource = resolve(appDirectory);
const packageSource = packageDirectory ? resolve(packageDirectory) : fileURLToPath(new URL("..", import.meta.url));
await access(join(packageSource, "build", "index.js"));
const appDependencies = join(appSource, "node_modules");
const installed = await readdir(appDependencies);

const stage = await mkdtemp(join(tmpdir(), "iiif-hss-delft-"));
const app = join(stage, "app");
const candidate = join(stage, "iiif-hss");
try {
  await Promise.all([mkdir(app), mkdir(candidate)]);
  // Freeze each app's inputs and the package artifact so builds can safely be
  // repeated while work continues in either checkout.
  await Promise.all([
    ...[
      ".iiifrc-base.yml",
      "iiif.config.js",
      "package.json",
      "tests",
      "scripts",
      "helpers",
      "manifests",
      "collections",
    ].map((path) => cp(join(appSource, path), join(app, path), { recursive: true })),
    ...["package.json", "build", "lib", "schemas", "bin", "src"].map((path) =>
      cp(join(packageSource, path), join(candidate, path), { recursive: true })
    ),
  ]);

  const dependencies = join(app, "node_modules");
  await Promise.all([mkdir(dependencies), mkdir(join(app, ".scratch"))]);
  await Promise.all([
    symlink(join(packageSource, "node_modules"), join(candidate, "node_modules"), "junction"),
    symlink(candidate, join(dependencies, "iiif-hss"), "junction"),
    ...installed
      .filter((name) => !name.startsWith(".") && name !== "iiif-hss")
      .map((name) => symlink(join(appDependencies, name), join(dependencies, name), "junction")),
  ]);
} catch (error) {
  await rm(stage, { recursive: true, force: true });
  throw error;
}
console.log(app);
