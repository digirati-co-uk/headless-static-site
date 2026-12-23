import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, writeFile, rm, stat, utimes, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { build, defaultBuiltIns } from "../../src/commands/build.ts";
import { validateBuildOutput } from "../../src/output-validation.ts";
import { rustImpact, RustEngine } from "../../src/util/rust-engine.ts";
import { RustSession } from "../../src/util/rust-session.ts";

const rustEngine = resolve("rust/target/release/hss-engine" + (process.platform === "win32" ? ".exe" : ""));
const customConfig = {
  server: { url: "https://example.org/iiif" },
  run: ["flat-manifests"],
  stores: { local: { type: "iiif-json" as const, path: "./content", pattern: "**/*.json" } },
};

let cwd: string;
let source: string;
let output: string;
const manifest = (label: string) =>
  JSON.stringify({ id: "https://example.org/object", type: "Manifest", label: { en: [label] }, items: [] });
const run = (binary?: string) =>
  build({ cwd, cache: true, ui: false, rustEngine: binary }, defaultBuiltIns, { customConfig });
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "hss-rust-"));
  output = join(cwd, ".iiif/build");
  const dir = join(cwd, "content/exhibition");
  await mkdir(dir, { recursive: true });
  source = join(dir, "object.json");
  await writeFile(join(dir, "collection.yml"), "label: Exhibition\n");
  await writeFile(source, manifest("First"));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

test("missing helper and unsupported modes fail before modifying output", async () => {
  await mkdir(output, { recursive: true });
  const sentinel = join(output, "existing");
  await writeFile(sentinel, "safe");
  await expect(run("hss-engine")).rejects.toThrow(/absolute/);
  await expect(run(join(cwd, "missing"))).rejects.toThrow(/Rust engine/);
  for (const options of [
    { cache: false },
    { emit: false },
    { watch: true },
    { dev: true },
    { stores: ["local"] },
    { exact: "a" },
    { cacheRoot: cwd },
  ]) {
    await expect(build({ cwd, rustEngine, ...options }, defaultBuiltIns, { customConfig })).rejects.toThrow(
      /full local/
    );
  }
  expect(await readFile(sentinel, "utf8")).toBe("safe");
});

test.skipIf(process.platform === "win32")("protocol errors and timeouts stop a session", async () => {
  for (const [script, message] of [
    ['console.log("bad")', /malformed/],
    ["console.log(JSON.stringify({version:8}))", /incompatible/],
    ["setInterval(()=>{},1000)", /timed out/],
  ] as const) {
    const binary = join(cwd, "helper");
    await writeFile(binary, "#!/usr/bin/env node\n" + script + "\n", { mode: 0o700 });
    const session = new RustSession(binary, 1000);
    try {
      await expect(session.call({ op: "ping" })).rejects.toThrow(message);
      await expect(session.call({ op: "ping" })).rejects.toThrow(message);
    } finally {
      await session.close();
    }
  }
});

describe.skipIf(!existsSync(rustEngine))("Rust engine integration", () => {
  test("preserves output, reuses summaries and tracks published membership through edits and removals", async () => {
    const node = await run();
    if (node.result.status !== "complete") throw new Error("missing baseline");
    const baseline = node.result.manifest.files;
    await rm(join(cwd, ".iiif"), { recursive: true });
    const cold = await run(rustEngine);
    if (cold.result.status !== "complete") throw new Error("missing full build");
    expect(cold.result.manifest.files).toEqual(baseline);
    expect(cold.rustGraph?.delta.generation).toBe(1);
    expect(cold.rustGraph?.misses).toBeGreaterThan(0);
    const warm = await run(rustEngine);
    if (warm.result.status !== "complete") throw new Error("missing warm build");
    expect(warm.result.manifest.files).toEqual(baseline);
    expect(warm.rustGraph?.delta).toMatchObject({ generation: 2, affected: [] });
    if (["darwin", "linux"].includes(process.platform)) expect(warm.rustGraph?.hits).toBeGreaterThan(0);
    expect(JSON.parse(execFileSync(rustEngine, ["verify", output], { encoding: "utf8" })).files).toBe(baseline.length);
    await validateBuildOutput(output, { sha256: true });
    const file = baseline.find((item) => item.path.endsWith("/manifest.json"))!.path;
    const key = "resource:" + file.slice(0, -"/manifest.json".length);
    const impact = await rustImpact({ cwd, rustEngine }, ["file:" + file]);
    expect(impact.affected).toContain(key);
    expect(impact.affected).toContain("resource:");
    expect(impact.affected.some((k) => k.startsWith("resource:") && k.endsWith("exhibition"))).toBe(true);
    const before = await stat(source);
    await writeFile(source, manifest("Other"));
    await utimes(source, before.atime, before.mtime);
    const edited = await run(rustEngine);
    expect(edited.rustGraph?.misses).toBeGreaterThan(0);
    expect(edited.rustGraph?.delta.affected).toContain(key);
    expect(await readFile(join(output, file), "utf8")).toContain("Other");
    await rename(source, join(cwd, "content/renamed.json"));
    const moved = await run(rustEngine);
    expect(moved.rustGraph?.delta.removed).toContain(key);
    expect(moved.rustGraph?.delta.affected).toContain("resource:");
    await validateBuildOutput(output, { sha256: true });
  });
  test("a failed graph commit leaves the published site intact without replaying the build", async () => {
    await run(rustEngine);
    await writeFile(source, manifest("Edited"));
    const commit = vi
      .spyOn(RustEngine.prototype, "commit")
      .mockRejectedValueOnce(Object.assign(new Error("graph I/O"), { code: "EMFILE" }));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const phases: string[] = [];
    try {
      const result = await build({ cwd, rustEngine }, defaultBuiltIns, {
        customConfig,
        onEvent(event) {
          if (event.type === "phase-completed") phases.push(event.phase);
        },
      });
      expect(result.rustGraph).toBeUndefined();
      expect(commit).toHaveBeenCalledOnce();
      expect(warning).toHaveBeenCalledWith("Could not commit HSS Rust graph", expect.any(Error));
      expect(phases.filter((phase) => phase === "save-files")).toHaveLength(1);
      await validateBuildOutput(output, { sha256: true });
      await expect(rustImpact({ cwd, rustEngine }, [])).rejects.toThrow(/current HSS build/);
    } finally {
      commit.mockRestore();
      warning.mockRestore();
    }
    expect((await run(rustEngine)).rustGraph?.delta.generation).toBe(2);
  });
  test("locks release and failed builds never publish graph generations", async () => {
    const lock = new RustEngine(rustEngine, join(cwd, ".iiif/cache"), output);
    try {
      await lock.start();
      await expect(run(rustEngine)).rejects.toThrow(/lock unavailable/);
      await expect(
        build({ cwd, rustEngine }, { ...defaultBuiltIns, defaultCacheDir: ".other-cache" }, { customConfig })
      ).rejects.toThrow(/lock unavailable/);
    } finally {
      await lock.close();
    }
    await run(rustEngine);
    await writeFile(source, "{");
    await expect(run(rustEngine)).rejects.toThrow();
    await writeFile(source, manifest("Again"));
    expect((await run(rustEngine)).rustGraph?.delta.generation).toBe(2);
    await writeFile(join(output, "meta/build.json"), '{"mode":"full"}');
    await expect(rustImpact({ cwd, rustEngine }, [])).rejects.toThrow(/current HSS build/);
  });
});
