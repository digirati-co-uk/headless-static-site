import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { build, defaultBuiltIns } from "../../src/commands/build.ts";
import { validateBuildOutput } from "../../src/output-validation.ts";
import type { Extraction } from "../../src/util/extract.ts";
import type { IIIFRC } from "../../src/util/get-config.ts";

test("collectors publish managed metadata and full rebuilds remove obsolete outputs", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "hss-managed-meta-"));
  const config: IIIFRC = {
    server: "https://example.org",
    builtInScripts: ["managed-metadata-example"],
    stores: { local: { type: "iiif-json", path: "content", destination: "manifests" } },
  };
  let publish = true;
  const extractor: Extraction = {
    id: "managed-metadata-example",
    name: "Managed metadata example",
    types: ["Manifest"],
    invalidate: async () => true,
    handler: async (resource) => ({ temp: { slug: resource.slug } }),
    async collect(temp, { build }) {
      if (publish) {
        await build.metaFiles.saveJson("example/objects.json", Object.values(temp));
        await build.metaFiles.writeFile("example/readme.txt", "Collection inventory\n");
      }
      return undefined;
    },
  };
  try {
    await mkdir(join(cwd, "content"));
    await writeFile(join(cwd, "content/sample.json"), JSON.stringify({
      "@context": "http://iiif.io/api/presentation/3/context.json",
      id: "https://example.org/sample",
      type: "Manifest",
      label: { en: ["Sample"] },
      items: [],
    }));
    const run = (emit = true) => build({ cwd, dev: true, emit, ui: false, cache: true }, {
      ...defaultBuiltIns, extractions: [extractor],
    }, { customConfig: config });
    const first = await run();
    assert.equal(first.result.status, "complete");
    const directory = first.result.directory;
    const metadataPath = join(directory, "meta/example/objects.json");
    expect(JSON.parse(await readFile(metadataPath, "utf8"))).toEqual([{ slug: "manifests/sample" }]);
    expect(await readFile(join(directory, "meta/example/readme.txt"), "utf8")).toBe("Collection inventory\n");
    await validateBuildOutput(directory, { sha256: true });

    publish = false;
    await run(false);
    expect(await readFile(metadataPath, "utf8")).toContain("manifests/sample");
    await run();
    await expect(readFile(metadataPath)).rejects.toMatchObject({ code: "ENOENT" });
    await validateBuildOutput(directory, { sha256: true });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
