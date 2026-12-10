import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { validateBuildOutput } from "../../src/output-validation";

const exec = promisify(execFile);
const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
const fixtures = fileURLToPath(new URL("./remote-fixtures.mjs", import.meta.url));
const cookbookSlug = "api/cookbook/recipe/0001-mvm-image";
const cookbookUrl = `https://iiif.io/${cookbookSlug}/manifest.json`;

const exampleEnv: NodeJS.ProcessEnv = {
  ...process.env,
  ASTRO_TELEMETRY_DISABLED: "1",
  NO_COLOR: "1",
  NODE_ENV: "production",
};
delete exampleEnv.VITEST;
delete exampleEnv.VITEST_WORKER_ID;
delete exampleEnv.FORCE_COLOR;

async function run(command: string, args: string[], cwd: string) {
  try {
    await exec(command, args, { cwd, env: exampleEnv, timeout: 110_000, maxBuffer: 10 * 1024 * 1024 });
  } catch (error) {
    const failure = error as Error & { stdout?: string; stderr?: string };
    throw new Error([failure.message, failure.stdout?.trim(), failure.stderr?.trim()].filter(Boolean).join("\n\n"), {
      cause: error,
    });
  }
}

async function stageExample(packageRoot: string, name: string, tool: "astro" | "vite") {
  const original = join(projectRoot, "examples", name);
  const cwd = join(packageRoot, "examples", name);
  const generated = new Set([".DS_Store", "node_modules", ".iiif", ".astro", ".vite", "dist", ".vitest-dist"]);
  await cp(original, cwd, { recursive: true, filter: (path) => !generated.has(basename(path)) });

  const dependencyDirectory = join(cwd, "node_modules");
  await mkdir(dependencyDirectory);
  // pnpm's file: dependencies are installation-time copies. Each staged
  // project resolves iiif-hss from the build just produced for this suite.
  await symlink(packageRoot, join(dependencyDirectory, "iiif-hss"), "junction");
  const usesOwnDependencies = tool === "astro" || name === "vite-react";
  if (usesOwnDependencies) {
    const originalDeps = join(original, "node_modules");
    const installed = await readdir(originalDeps);
    await Promise.all(
      installed
        .filter((dependency) => !dependency.startsWith(".") && dependency !== "iiif-hss")
        .map((dependency) => symlink(join(originalDeps, dependency), join(dependencyDirectory, dependency), "junction"))
    );
  }

  const cli =
    tool === "astro"
      ? join(dependencyDirectory, "astro", "astro.js")
      : join(usesOwnDependencies ? dependencyDirectory : join(packageRoot, "node_modules"), "vite", "bin", "vite.js");
  await run(process.execPath, ["--import", fixtures, cli, "build", "--mode", "production"], cwd);
  return cwd;
}

type Example = { name: string; tool: "astro" | "vite" };
const examples: Example[] = [
  { name: "astro", tool: "astro" },
  { name: "astro-save", tool: "astro" },
  { name: "astro-config", tool: "astro" },
  { name: "astro-routes", tool: "astro" },
  { name: "vite-react", tool: "vite" },
  { name: "vite-collections", tool: "vite" },
  { name: "vite-featured", tool: "vite" },
];

describe.concurrent("example builds", () => {
  let packageRoot: string;

  beforeAll(async () => {
    packageRoot = await mkdtemp(join(tmpdir(), "iiif-hss-examples-"));
    await Promise.all(
      ["package.json", "src", "lib", "schemas", "tsconfig.json", "tsup.config.ts"].map((path) =>
        cp(join(projectRoot, path), join(packageRoot, path), { recursive: true })
      )
    );
    await symlink(join(projectRoot, "node_modules"), join(packageRoot, "node_modules"), "junction");
    await run("pnpm", ["run", "build:tsup"], packageRoot);
  }, 120_000);

  afterAll(async () => {
    if (packageRoot) await rm(packageRoot, { recursive: true, force: true });
  });

  for (const { name, tool } of examples) {
    test(`builds and verifies examples/${name}`, async () => {
      const cwd = await stageExample(packageRoot, name, tool);
      const output = join(cwd, "dist");
      const text = (path: string) => readFile(join(output, path), "utf8");
      const json = async (path: string) => JSON.parse(await text(`iiif/${path}`));

      await validateBuildOutput(join(output, "iiif"), { sha256: true });

      if (name === "vite-collections" || name === "vite-featured") {
        await run(process.execPath, ["verify.mjs"], cwd);
        return;
      }

      const manifests = await json("manifests/collection.json");
      if (name === "astro-config") {
        expect(manifests.items.map((item: { "hss:slug": string }) => item["hss:slug"])).toEqual(
          Array.from({ length: 5 }, (_, index) => `manifests/petition-${index + 1}`)
        );
        for (const item of manifests.items) {
          const slug = item["hss:slug"];
          expect(new URL(item.id).pathname).toBe(`/iiif/${slug}/manifest.json`);
          expect(await json(`${slug}/manifest.json`)).toMatchObject({
            id: item.id,
            type: "Manifest",
            label: item.label,
          });
        }
        const manifestPage = await text("manifests/petition-1/index.html");
        expect(manifestPage).toContain("Peace Petition 1");
        expect(manifestPage).toContain('href="/iiif/manifests/petition-1/manifest.json"');
        expect(await json("topics/location/nannerch/collection.json")).toMatchObject({
          label: { en: ["Nannerch"] },
          items: [1, 2, 3].map((index) => expect.objectContaining({ "hss:slug": `manifests/petition-${index}` })),
        });
        return;
      }

      expect(manifests.items).toEqual([expect.objectContaining({ "hss:slug": cookbookSlug })]);
      const meta = await json(`${cookbookSlug}/meta.json`);

      if (name === "astro-save") {
        const local = JSON.parse(await readFile(join(cwd, "content", `${cookbookSlug}.json`), "utf8"));
        expect(await json(`${cookbookSlug}/manifest.json`)).toMatchObject({
          label: local.label,
          "hss:slug": cookbookSlug,
        });
        expect(await text(`manifests/${cookbookSlug}/index.html`)).toContain(local.label.en[0]);
        return;
      }

      expect(meta.url).toBe(cookbookUrl);
      await expect(text(`iiif/${cookbookSlug}/manifest.json`)).rejects.toMatchObject({ code: "ENOENT" });

      if (name === "vite-react") {
        const script = (await text("index.html")).match(/<script[^>]+type="module"[^>]+src="([^"]+\.js)"/);
        expect(script).toBeTruthy();
        expect(await text(script![1])).toContain("/iiif");
      } else if (name === "astro-routes") {
        expect(await text("index.html")).toContain('href="/objects"');
        expect(await text("index.html")).toContain('href="/browser"');
        expect(await text(`objects/${cookbookSlug}/index.html`)).toContain("Remote image example");
        expect(await text("browser/stores/index.html")).toContain("Stores");
      } else {
        expect(await text(`manifests/${cookbookSlug}/index.html`)).toContain("Remote image example");
      }
    }, 120_000);
  }
});
