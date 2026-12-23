import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chdir, cwd } from "node:process";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createFiletypeCache } from "../../src/util/file-type-cache";

describe("file type cache path handling", () => {
  const originalCwd = cwd();
  let testDir = "";

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), "iiif-hss-file-type-"));
    chdir(testDir);
  });

  afterEach(async () => {
    chdir(originalCwd);
    if (testDir) {
      await rm(testDir, { recursive: true, force: true });
      testDir = "";
    }
  });

  test("refreshes type, id and label across builds and discards legacy type-only records", async () => {
    const path = join(testDir, "resource.json");
    const file = join(testDir, "file-types.json");
    await writeFile(file, JSON.stringify({ [path]: "Collection" }));
    await writeFile(path, JSON.stringify({ "@type": "sc:Manifest", "@id": "urn:1", label: "A" }));
    const first = createFiletypeCache(file);
    expect(await first.getFileType(path)).toBe("Manifest");
    await first.save();
    const next = createFiletypeCache(file);
    expect(await next.getFileType(path)).toBe("Manifest");
    expect(next.summary(path)).toMatchObject({ id: "urn:1", label: "A" });
    await writeFile(path, JSON.stringify({ type: "Collection", id: "urn:2", label: "B" }));
    expect(await next.getFileType(path)).toBe("Collection");
    expect(next.summary(path)).toMatchObject({ id: "urn:2", label: "B" });
    await rm(path);
    expect(await next.getFileType(path)).toBeNull();
  });

  test("detects type for absolute json path", async () => {
    const manifestPath = join(testDir, "absolute-manifest.json");
    await writeFile(
      manifestPath,
      JSON.stringify({
        id: "https://example.org/iiif/manifest/1",
        type: "Manifest",
      })
    );

    const cache = createFiletypeCache(join(testDir, "file-types.json"));
    const type = await cache.getFileType(manifestPath);

    expect(type).toBe("Manifest");
  });

  test("detects type for relative json path", async () => {
    const relativePath = "relative-collection.json";
    await writeFile(
      join(testDir, relativePath),
      JSON.stringify({
        id: "https://example.org/iiif/collection/1",
        type: "Collection",
      })
    );

    const cache = createFiletypeCache(join(testDir, "file-types.json"));
    const type = await cache.getFileType(relativePath);

    expect(type).toBe("Collection");
  });
});
