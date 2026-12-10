import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { prepareExample, verifyExample } from "../../examples/pipeline-steps/verify.mjs";
import { build, defaultBuiltIns } from "../../src/commands/build.ts";
import type { Enrichment } from "../../src/util/enrich.ts";
import type { IIIFRC } from "../../src/util/get-config.ts";

test("the canvas thumbnail example checks cached rebuilds and extraction-only output", async () => {
  await verifyExample(build);
});

test("store-ordered enrichments and buffered artifacts work with extraction disabled", async () => {
  const root = await prepareExample();
  const first: Enrichment = {
    id: "write-artifact", name: "Write artifact", types: ["Manifest", "Canvas"],
    invalidate: async () => true,
    async handler(resource, api) {
      await api.resourceFiles.saveJson("step.json", { slug: resource.slug });
      return { meta: { first: true } };
    },
  };
  let fail = false;
  const second: Enrichment = {
    id: "check-artifact", name: "Check artifact", types: ["Manifest", "Canvas"],
    async invalidate(resource, api) {
      expect(api.resource.id).toBe(resource.id);
      return true;
    },
    async handler(resource, api) {
      expect(await api.resourceFiles.loadJson("step.json")).toEqual({ slug: resource.slug });
      expect((await api.meta.value).first).toBe(true);
      if (fail && resource.type === "Canvas") throw new Error("fixture failure");
      return { meta: { second: true } };
    },
  };
  // Custom project steps remain available when the built-in allowlist is enabled.
  const builtIns = { ...defaultBuiltIns, enrichments: [first, second] };
  const customConfig: IIIFRC = {
    server: { url: "https://example.test/iiif" },
    builtInScripts: [first.id, second.id],
    run: [second.id, first.id],
    stores: {
      local: { type: "iiif-json", path: "fixtures", base: "fixtures", run: [first.id, second.id] },
    },
    output: { includeCanvasIndex: true },
  };
  const run = () => build({ cwd: root, extract: false, cache: true, ui: false }, builtIns, { customConfig });
  try {
    const { result } = await run();
    if (result.status !== "complete") throw new Error("Expected emitted output");
    const resource = join(result.directory, "object");
    const readJson = async (path: string) => JSON.parse(await readFile(join(resource, path), "utf8"));
    expect(await readJson("step.json")).toEqual({ slug: "object" });
    expect(await readJson("canvases/0/step.json")).toEqual({ slug: "object/canvases/0" });
    expect((await readJson("canvases/index.json"))[0].files).toContain("canvases/0/step.json");
    expect(await readJson("canvases/0/meta.json")).toMatchObject({ first: true, second: true });
    fail = true;
    await expect(run()).rejects.toThrow(/check-artifact.*object\/canvases\/\d.*fixture failure/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a store-only canvas extraction emits search and remote links without enrichment", async () => {
  const root = await prepareExample();
  const index = "canvas-catalog";
  const step = "canvas-record";
  const customConfig: IIIFRC = {
    server: "https://example.test/iiif",
    builtInScripts: [step],
    run: [],
    stores: { local: { type: "iiif-json", path: "fixtures", base: "fixtures", run: [step] } },
    search: { indexNames: [index] },
    output: { includeCanvasIndex: true },
  };
  const shared = "https://example.test/ocr/shared.jsonl";
  try {
    const { result } = await build({ cwd: root, enrich: false, ui: false }, {
      ...defaultBuiltIns,
      extractions: [{
        id: step, name: "Canvas record", types: ["Canvas"],
        search: { [index]: { schema: { fields: [{ name: "id", type: "string" }] } } },
        invalidate: async () => true,
        async handler({ id }) {
          return { search: {
            indexes: [index],
            record: { id },
            remoteRecords: {
              [index]: [
                { url: shared, format: "record-jsonl" },
                { url: `${id}/ocr.xml`, format: "alto-xml" },
              ],
            },
          } };
        },
      }],
    }, { customConfig });
    if (result.status !== "complete") throw new Error("Expected emitted output");
    const canvasIndex = JSON.parse(await readFile(join(result.directory, "object/canvases/index.json"), "utf8"));
    const rows = await readFile(join(result.directory, `meta/search/${index}.jsonl`), "utf8");
    expect(rows.split("\n").map((row) => JSON.parse(row).id)).toEqual(canvasIndex.map(({ id }: { id: string }) => id).sort());
    for (const canvas of canvasIndex) {
      const remoteLinks = canvas.search.filter(({ type }: { type: string }) => type === "remote");
      expect(remoteLinks.map(({ url }: { url: string }) => url)).toEqual([shared, `${canvas.id}/ocr.xml`]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("replaces the generated homepage after a port change and preserves authored links", async () => {
  const root = await prepareExample();
  const authored = "https://example.org/original";
  const source = join(root, "fixtures/object.json");
  const fixture = JSON.parse(await readFile(source, "utf8"));
  const { writeFile } = await import("node:fs/promises");
  await writeFile(source, JSON.stringify({ ...fixture, homepage: [{ id: authored, type: "Text" }] }));
  const run = async (port: number) => {
    const url = `http://localhost:${port}/iiif`;
    const { result } = await build({ cwd: root, dev: true, cache: true, ui: false }, defaultBuiltIns, {
      customConfig: {
        server: { url }, run: ["homepage-property"],
        stores: { local: { type: "iiif-json", path: "fixtures", destination: "manifests" } },
      },
    });
    if (result.status !== "complete") throw new Error("Expected emitted output");
    const manifest = JSON.parse(await readFile(join(result.directory, "manifests/object/manifest.json"), "utf8"));
    expect(manifest.homepage.map((entry: { id: string }) => entry.id)).toEqual([authored, `${url}/manifests/object`]);
  };
  try {
    await run(5173);
    await run(4321);
    await run(4321);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
