import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const source = new URL("./", import.meta.url);
const jpegUrl = "https://example.test/images/front.jpg";

export async function prepareExample() {
  const root = await mkdtemp(join(tmpdir(), "hss-pipeline-steps-"));
  await cp(new URL("fixtures", source), join(root, "fixtures"), { recursive: true });
  await cp(new URL(".iiifrc.yml", source), join(root, ".iiifrc.yml"));
  return root;
}

export async function verifyExample(build) {
  const jpeg = await readFile(new URL("front.jpg", source));
  const root = await prepareExample();
  const requests = [];
  const fetch = async (input) => {
    assert.equal(String(input), jpegUrl);
    requests.push(String(input));
    return new Response(jpeg, { headers: { "Content-Type": "image/jpeg" } });
  };
  const options = { cwd: root, cache: true, ui: false };
  try {
    const result = await build(options, undefined, { fetch });
    assert.equal(result.result.status, "complete");
    const output = result.result.directory;
    const resource = join(output, "object");
    const canvasIndex = JSON.parse(await readFile(join(resource, "canvases/index.json"), "utf8"));
    assert.deepEqual(canvasIndex.map((canvas) => canvas.files), [["canvases/0/thumb.jpg"], []]);
    assert.deepEqual(await readFile(join(resource, "canvases/0/thumb.jpg")), jpeg);
    await build(options, undefined, { fetch });
    assert.deepEqual(requests, [jpegUrl], "The cached thumbnail should satisfy invalidation");

    // Older builds could serialize a Vault placeholder in resource.json.
    const resourceCache = join(root, ".iiif/cache/object/resource.json");
    const metadata = JSON.parse(await readFile(resourceCache, "utf8"));
    assert.equal(metadata.vault, undefined);
    await writeFile(resourceCache, JSON.stringify({ ...metadata, vault: { options: {} } }));
    const cachedOnly = await build({ ...options, extract: false, enrich: false }, undefined, { fetch });
    assert.equal(cachedOnly.result.status, "complete");
    assert.deepEqual(await readFile(join(cachedOnly.result.directory, "object/canvases/0/thumb.jpg")), jpeg);

    const noEnrichment = await build({ ...options, cache: false, enrich: false, out: "search-only" }, undefined, { fetch });
    assert.equal(noEnrichment.result.status, "complete");
    const rows = await readFile(join(noEnrichment.result.directory, "meta/search/manifests.jsonl"), "utf8");
    assert.equal(JSON.parse(rows).label, "Textile sample");
    assert.deepEqual(requests, [jpegUrl]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { build } = await import("iiif-hss/library");
  await verifyExample(build);
  console.log("Verified canvas thumbnail, cached rebuild and extraction-only search output.");
}
