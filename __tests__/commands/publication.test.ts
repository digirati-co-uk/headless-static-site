import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, writeFile, rm, stat, utimes, symlink, rename, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { buildCommand, buildIfChanged } from "../../src/commands/build.ts";
import { rustImpact } from "../../src/util/rust-engine.ts";
import { validateBuildOutput } from "../../src/output-validation.ts";
import type { PublicationPolicy } from "../../src/util/publication.ts";

const binary = resolve("rust/target/release/hss-engine");
let cwd: string;
const policy: PublicationPolicy = {
  deterministic: true,
  version: "test",
  inputs: ["content", "helpers"],
  environment: ["HSS_TEST_VERSION"],
};
const data = (name: string) =>
  JSON.stringify({ type: "Manifest", id: "https://example.org/a", label: { en: [name] }, items: [] });
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "hss-publish-"));
  await mkdir(join(cwd, "content"));
  await mkdir(join(cwd, "helpers"));
  await writeFile(join(cwd, "helpers/input"), "one");
  await writeFile(join(cwd, "content/a.json"), data("First"));
  await writeFile(
    join(cwd, ".iiifrc.yml"),
    "server:\n  url: https://example.org\nrun: [flat-manifests]\nstores:\n  local:\n    type: iiif-json\n    path: ./content\n    pattern: '**/*.json'\n"
  );
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
});

for (const backend of ["node", "rust"]) {
  const rustEngine = backend === "rust" ? binary : undefined;
  describe.skipIf(!["darwin", "linux"].includes(process.platform) || (!!rustEngine && !existsSync(binary)))(
    backend + " publication",
    () => {
      const run = (p = policy) => buildIfChanged({ cwd, rustEngine, ui: false }, p);
      async function prime() {
        expect((await run()).reused).toBe(false);
        expect((await run()).reused).toBe(false);
        expect((await run()).reused).toBe(true);
      }
      test("checks the published bytes' identity and all inputs on every hit", async () => {
        await prime();
        const output = join(cwd, ".iiif/build");
        const marker = join(output, "meta/build.json");
        const timestamp = (await stat(marker)).mtimeMs;
        const same = await run();
        expect(same.reason).toBe("unchanged");
        expect((await stat(marker)).mtimeMs).toBe(timestamp);
        if (rustEngine) {
          const a = await rustImpact({ cwd, rustEngine }, ["input:" + join(cwd, "content")]);
          expect(a.generation).toBe(2);
          expect(a.affected).toContain("action:publish");
        }
        const path = join(output, "manifests/a/manifest.json");
        const original = await readFile(path, "utf8");
        const previous = await stat(path);
        await writeFile(path, original.replace("First", "Other"));
        await utimes(path, previous.atime, previous.mtime);
        expect((await run()).reason).toBe("output-changed");
        expect(await readFile(path, "utf8")).toEqual(original);
        expect((await run()).reused).toBe(true);
        await writeFile(join(output, "unexpected.txt"), "not inventoried");
        expect((await run()).reason).toBe("output-changed");
        expect(existsSync(join(output, "unexpected.txt"))).toBe(false);
        await rm(path);
        expect((await run()).reused).toBe(false);
        await validateBuildOutput(output, { sha256: true });
        const input = join(cwd, "content/a.json");
        const before = await stat(input);
        await writeFile(input, data("After"));
        await utimes(input, before.atime, before.mtime);
        expect((await run()).reason).toBe("inputs-changed");
        expect(await readFile(path, "utf8")).toContain("After");
      });
      test("honors transitive dependencies, membership, environment, version and config", async () => {
        await prime();
        vi.stubEnv("HSS_TEST_VERSION", "b");
        expect((await run()).reason).toBe("inputs-changed");
        await writeFile(join(cwd, "helpers/input"), "two");
        expect((await run()).reason).toBe("inputs-changed");
        await rename(join(cwd, "helpers/input"), join(cwd, "helpers/moved"));
        expect((await run()).reason).toBe("inputs-changed");
        expect((await run({ ...policy, version: "new" })).reason).toBe("inputs-changed");
        await mkdir(join(cwd, "scripts"));
        expect((await run()).reused).toBe(false);
        await symlink(join(cwd, "helpers/input"), join(cwd, "helpers/link"));
        expect((await run()).reason).toBe("unverifiable-input");
      });
      test("requires coverage, rejects partial builds and never seals a failed execution", async () => {
        await expect(buildIfChanged({ cwd, watch: true, rustEngine }, policy)).rejects.toThrow(/full local/);
        await expect(run({ ...policy, inputs: [".iiif"] })).rejects.toThrow(/separate/);
        expect((await run({ ...policy, inputs: ["helpers"] })).reason).toBe("undeclared-store");
        await prime();
        if (!rustEngine) {
          const dir = join(cwd, ".iiif/cache/_publications");
          await writeFile(join(dir, (await readdir(dir))[0]), "broken");
          expect((await run()).reused).toBe(false);
        }
        const file = join(cwd, "content/a.json");
        await writeFile(file, "{");
        await expect(run()).rejects.toThrow();
        await writeFile(file, data("First"));
        expect((await run()).reused).toBe(false);
      });
    }
  );
}

test("reuse requires consecutive equivalent observations, even for the same inputs", async () => {
  let semanticVersion = "1";
  const rules = {
    ...policy,
    equivalenceKey: (file: { path: string }) => (file.path === "meta/indices.json" ? semanticVersion : undefined),
  };
  const run = () => buildIfChanged({ cwd, ui: false }, rules);
  expect((await run()).reused).toBe(false);
  semanticVersion = "2";
  expect((await run()).reused).toBe(false);
  expect((await run()).reused).toBe(false);
  if (["darwin", "linux"].includes(process.platform)) expect((await run()).reused).toBe(true);
});

test("missing or invalid declarations cannot silently skip work", async () => {
  await expect(buildIfChanged({ cwd }, { ...policy, inputs: [] })).rejects.toThrow(/Declare deterministic/);
  const rules = { ...policy, inputs: ["content", "missing"] };
  for (let n = 0; n < 3; n++) {
    const result = await buildIfChanged({ cwd, ui: false }, rules);
    expect(result.reason).toBe("unverifiable-input");
    expect(result.reused).toBe(false);
  }
});

describe.skipIf(!existsSync(binary) || !["darwin", "linux"].includes(process.platform))(
  "incremental publication",
  () => {
    const options = () => ({ cwd, ui: false, rustEngine: binary });
    const labels: PublicationPolicy = {
      ...policy,
      manifestLabels: { stores: ["local"], async updateExports() {} },
    };
    const run = () => buildIfChanged(options(), labels);
    async function primeLabels() {
      await run();
      await run();
      if (!(await run()).reused) expect((await run()).reused).toBe(true);
    }
    test("edits one label, settles the vault and matches a full rebuild", async () => {
      await primeLabels();
      const file = join(cwd, "content/a.json");
      const output = join(cwd, ".iiif/build");
      const time = await stat(file);
      await writeFile(file, data("Other"));
      await utimes(file, time.atime, time.mtime);
      expect((await run()).reason).toBe("manifest-label");
      const title = 'A "quoted" title — Delft';
      await writeFile(file, data(title));
      const edit = await run();
      expect(edit.reason).toBe("manifest-label");
      expect(edit.reused).toBe(false);
      await validateBuildOutput(output, { sha256: true });
      const manifest = JSON.parse(await readFile(join(output, "manifests/a/manifest.json"), "utf8"));
      expect(manifest.label.en).toEqual([title]);
      const impact = await rustImpact({ ...options() }, ["file:manifests/a/manifest.json"]);
      expect(impact.affected).toContain("resource:manifests");
      expect((await run()).reason).toBe("manifest-settled");
      const hit = await run();
      expect(hit.reused).toBe(true);
      const full = await buildIfChanged(options(), policy);
      if (hit.result.status !== "complete" || full.result.status !== "complete") throw new Error("Incomplete");
      expect(hit.result.manifest.files).toEqual(full.result.manifest.files);
    });
    test("rejects damaged output before invoking the export handler", async () => {
      await primeLabels();
      const output = join(cwd, ".iiif/build");
      await writeFile(join(output, "manifests/a/meta.json"), "{}");
      await writeFile(join(cwd, "content/a.json"), data("New title"));
      expect((await run()).reason).toBe("output-changed");
      await validateBuildOutput(output, { sha256: true });
    });
    test("an untrusted index cannot authorize an edit", async () => {
      await primeLabels();
      const dir = join(cwd, ".iiif/cache/_publications");
      const index = (await readdir(dir)).find((name) => name.endsWith(".labels"))!;
      await writeFile(join(dir, index), "{}");
      await writeFile(join(cwd, "content/a.json"), data("New title"));
      expect((await run()).reason).toBe("inputs-changed");
      await validateBuildOutput(join(cwd, ".iiif/build"), { sha256: true });
    });
    test("falls back when a helper changes too or the change extends beyond the label", async () => {
      await primeLabels();
      const file = join(cwd, "content/a.json");
      await writeFile(file, data("Other"));
      await writeFile(join(cwd, "helpers/input"), "changed");
      expect((await run()).reason).toBe("inputs-changed");
      await primeLabels();
      await writeFile(file, JSON.stringify({ ...JSON.parse(data("Another")), summary: { en: ["New"] } }));
      expect((await run()).reason).toBe("inputs-changed");
    });
  }
);

describe.skipIf(!existsSync(binary) || !["darwin", "linux"].includes(process.platform))(
  "single-manifest replay",
  () => {
    const rules: PublicationPolicy = {
      ...policy,
      manifestEdits: { stores: ["local"], collectors: [], async updateExports() {} },
    };
    const options = () => ({ cwd, ui: false, rustEngine: binary });
    const run = () => buildIfChanged(options(), rules);
    async function prime() {
      await run();
      await run();
      if (!(await run()).reused) expect((await run()).reused).toBe(true);
    }
    test("replays a structural edit and updates the public catalog, counts and graph", async () => {
      await prime();
      const file = join(cwd, "content/a.json");
      const output = join(cwd, ".iiif/build");
      const doc = {
        ...JSON.parse(data("Another")),
        summary: { nl: ["Beschrijving"] },
        metadata: [{ label: { en: ["Artist"] }, value: { en: ["Vermeer"] } }],
        items: [{ id: "https://example.org/a/canvas", type: "Canvas", width: 512, height: 256, items: [] }],
      };
      const before = await stat(file);
      await writeFile(file, JSON.stringify(doc));
      await utimes(file, before.atime, before.mtime);
      const edit = await run();
      expect(edit.reason).toBe("manifest-edit");
      if (edit.result.status !== "complete") throw new Error("Not published");
      expect(edit.result.manifest.resources.canvases).toBe(1);
      await validateBuildOutput(output, { sha256: true });
      const impact = await rustImpact(options(), ["file:manifests/a/manifest.json"]);
      expect(impact.affected).toContain("resource:manifests");
      const full = await buildIfChanged(options(), policy);
      if (full.result.status !== "complete") throw new Error("Not published");
      expect(edit.result.manifest.files).toEqual(full.result.manifest.files);
    });
    test("supports successive different manifests and warm reuse", async () => {
      await writeFile(join(cwd, "content/b.json"), data("Two").replace("org/a", "org/b"));
      await prime();
      for (const slug of ["a", "b"]) {
        const file = join(cwd, "content", slug + ".json");
        const doc = JSON.parse(await readFile(file, "utf8"));
        await writeFile(file, JSON.stringify({ ...doc, summary: { en: [slug] } }));
        expect((await run()).reason).toBe("manifest-edit");
      }
      expect((await run()).reason).toBe("manifest-settled");
      const hit = await run();
      expect(hit.reused).toBe(true);
      const full = await buildIfChanged(options(), policy);
      if (hit.result.status !== "complete" || full.result.status !== "complete") throw new Error("Not published");
      expect(hit.result.manifest.files).toEqual(full.result.manifest.files);
    });
    test("falls back if an edit changes the source identity", async () => {
      await prime();
      await writeFile(join(cwd, "content/a.json"), data("Replacement").replace("org/a", "org/replacement"));
      const result = await run();
      expect(result.reason).toBe("inputs-changed");
      expect(result.reused).toBe(false);
      await validateBuildOutput(join(cwd, ".iiif/build"), { sha256: true });
    });
    test("discards project writes when a script declines the edit", async () => {
      let called = false;
      const guarded: PublicationPolicy = {
        ...rules,
        manifestEdits: {
          ...rules.manifestEdits!,
          async updateExports({ write }) {
            called = true;
            write("meta/resources.json", Buffer.from("invalid"));
            throw new Error("Cannot update this export");
          },
        },
      };
      const build = () => buildIfChanged(options(), guarded);
      await build();
      await build();
      expect((await build()).reused).toBe(true);
      await writeFile(join(cwd, "content/a.json"), data("New label"));
      expect((await build()).reason).toBe("inputs-changed");
      expect(called).toBe(true);
      const output = join(cwd, ".iiif/build");
      await validateBuildOutput(output, { sha256: true });
      const catalog = JSON.parse(await readFile(join(output, "meta/resources.json"), "utf8"));
      expect(catalog["manifests/a"].label.en).toEqual(["New label"]);
    });
    test("falls back for concurrent edits in the input set", async () => {
      await prime();
      await writeFile(join(cwd, "content/a.json"), data("After"));
      await writeFile(join(cwd, "helpers/input"), "new");
      expect((await run()).reason).toBe("inputs-changed");
    });
  }
);

describe.skipIf(!["darwin", "linux"].includes(process.platform))("automatic local publication", () => {
  test("default CLI builds reuse stable outputs and respect full-build switches", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await buildCommand({ cwd });
      await buildCommand({ cwd });
      log.mockClear();
      await buildCommand({ cwd });
      expect(log).toHaveBeenCalledWith("Reused unchanged publication");
      log.mockClear();
      await buildCommand({ cwd, incremental: false });
      expect(log).not.toHaveBeenCalledWith("Reused unchanged publication");
      await buildCommand({ cwd, cache: false });
      expect(log).not.toHaveBeenCalledWith("Reused unchanged publication");
      await buildCommand({ cwd, emit: false });
      await expect(buildCommand({ cwd, incremental: false, reuseInputs: "policy.json" })).rejects.toThrow(/Choose/);
    } finally {
      log.mockRestore();
    }
  });
  test("discovers nested output siblings, helpers, new roots and environment without a policy", async () => {
    const run = () => buildIfChanged({ cwd, ui: false, out: "generated/site" });
    await mkdir(join(cwd, "generated"));
    await writeFile(join(cwd, "generated/settings"), "one");
    await run();
    await run();
    expect((await run()).reused).toBe(true);
    await writeFile(join(cwd, "generated/settings"), "two");
    expect((await run()).reason).toBe("inputs-changed");
    await run();
    expect((await run()).reused).toBe(true);
    await writeFile(join(cwd, "helpers/input"), "changed");
    expect((await run()).reason).toBe("inputs-changed");
    await run();
    await writeFile(join(cwd, "other.json"), "{}");
    expect((await run()).reason).toBe("inputs-changed");
    await run();
    vi.stubEnv("HSS_AUTO_INPUT_TEST", "changed");
    expect((await run()).reason).toBe("inputs-changed");
  });
  test.each(["default", "node"])(
    "discovers local stores and replays a manifest without flags (%s)",
    async (backend) => {
      if (backend === "node") vi.stubEnv("HSS_DISABLE_RUST", "1");
      const options = { cwd, ui: false };
      const run = () => buildIfChanged(options);
      await run();
      await run();
      expect((await run()).reused).toBe(true);
      const doc = {
        ...JSON.parse(data("Updated")),
        summary: { en: ["New description"] },
        items: [{ id: "https://example.org/canvas", type: "Canvas", width: 50, height: 50, items: [] }],
      };
      await writeFile(join(cwd, "content/a.json"), JSON.stringify(doc));
      const edit = await run();
      expect(edit.reason).toBe("manifest-edit");
      if (!("incremental" in edit) || !edit.incremental) throw new Error("Expected an incremental publication");
      if (backend === "node") expect(edit.graph).toBeUndefined();
      else if (existsSync(binary) && !process.env.HSS_DISABLE_RUST) expect(edit.graph).toBeDefined();
      expect((await run()).reason).toBe("manifest-settled");
      expect((await run()).reused).toBe(true);
      await validateBuildOutput(join(cwd, ".iiif/build"), { sha256: true });
      await writeFile(join(cwd, "helpers/input"), "two");
      expect((await run()).reason).toBe("inputs-changed");
    }
  );
});

test.skipIf(!existsSync(binary) || !["darwin", "linux"].includes(process.platform))(
  "automatic replay discovers a project collector, preserves sibling contributions and detects removed exports",
  async () => {
    const config = join(cwd, ".iiifrc.yml");
    await writeFile(config, (await readFile(config, "utf8")).replace("[flat-manifests]", "[flat-manifests, titles]"));
    await writeFile(join(cwd, "content/b.json"), data("Sibling").replace("org/a", "org/b"));
    await mkdir(join(cwd, "scripts"));
    const scripts = new URL("../../lib/scripts.js", import.meta.url).href;
    await writeFile(
      join(cwd, "scripts/titles.mjs"),
      `
      import { extract } from ${JSON.stringify(scripts)};
      extract({
        id: "titles", name: "Collect titles", types: ["Manifest"],
        async collect(temp, {build}) {
          const titles = Object.values(temp);
          if (!titles.includes("Hide")) await build.metaFiles.saveJson("titles.json", titles);
        }
      }, async (_, api) => ({temp: api.resource.label.en[0]}));
    `
    );
    const run = () => buildIfChanged({ cwd, ui: false, rustEngine: binary, scripts: "./scripts" });
    const output = join(cwd, ".iiif/build");
    const titles = join(output, "meta/titles.json");
    await run();
    await run();
    expect((await run()).reused).toBe(true);
    await writeFile(join(cwd, "content/a.json"), data("Replaced"));
    expect((await run()).reason).toBe("manifest-edit");
    expect(JSON.parse(await readFile(titles, "utf8"))).toEqual(["Replaced", "Sibling"]);
    await writeFile(join(cwd, "content/b.json"), data("Hide").replace("org/a", "org/b"));
    expect((await run()).reason).toBe("inputs-changed");
    expect(existsSync(titles)).toBe(false);
    await validateBuildOutput(output, { sha256: true });
  }
);
