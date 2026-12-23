import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { LocalBuildCache } from "../../src/util/local-build-cache.ts";

test("packed Vaults require matching file identities and intact compressed bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "hss-pack-"));
  try {
    const cache = join(root, "cache");
    const output = join(root, "out");
    await mkdir(cache);
    await mkdir(join(output, "meta"), { recursive: true });
    const vault = join(cache, "vault.json");
    const marker = join(output, "meta/build.json");
    const original = JSON.stringify({ label: "one" });
    const first = new LocalBuildCache(cache, output);
    for (const path of [vault, marker]) {
      await writeFile(path, original);
      first.record(path, createHash("sha256").update(original).digest("hex"), original);
    }
    await first.commit();
    const file = join(cache, "_local-files.json");
    const index = JSON.parse(await readFile(file, "utf8"));
    expect(index.entries[0][1].deflated).toBeTruthy();
    const warm = new LocalBuildCache(cache, output);
    expect(await warm.prepare()).toBe(true);
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(warm.read(vault)).toBe(original);
    index.entries[0][1].deflated = "damaged";
    await writeFile(file, JSON.stringify(index));
    const broken = new LocalBuildCache(cache, output);
    expect(await broken.prepare()).toBe(false);
    expect(broken.read(vault)).toBeUndefined();
    await writeFile(vault, JSON.stringify({ label: "two" }));
    expect(warm.read(vault)).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("copy reuse requires verified source and destination identities and keeps collision detection", async () => {
  const { FileHandler } = await import("../../src/util/file-handler.ts");
  const { default: fs } = await import("node:fs");
  const root = await mkdtemp(join(tmpdir(), "hss-copy-"));
  try {
    const cache = join(root, "cache"),
      output = join(root, "output");
    const source = join(cache, "meta.json"),
      dest = join(output, "meta.json");
    const marker = join(output, "meta/build.json");
    const run = async (value: string, collision = false) => {
      const files = new FileHandler(fs, root);
      const state = (files.localCache = new LocalBuildCache(cache, output));
      await state.prepare();
      await files.saveJson(source, { value });
      await files.copy(source, dest, { overwrite: true });
      if (collision) await files.saveJson(dest, {});
      const { failedToWrite } = await files.saveAll();
      expect(failedToWrite).toEqual([]);
      await files.writeFile(marker, "{}");
      await state.commit();
      expect(JSON.parse(await readFile(dest, "utf8"))).toEqual({ value });
      expect(files.writtenHashes.get(dest)).toEqual(files.writtenHashes.get(source));
      expect(files.writtenFiles.has(dest)).toBe(true);
      return files.reusedCopies;
    };
    expect(await run("one")).toBe(0);
    expect(await run("one")).toBe(1);
    expect(await run("two")).toBe(0);
    await writeFile(dest, "modified");
    expect(await run("two")).toBe(0);
    await expect(run("two", true)).rejects.toThrow(/collision/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
