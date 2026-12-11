import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    library: { type: "string", default: "build/library.js" },
    resources: { type: "string", default: "3000" },
    runs: { type: "string", default: "3" },
  },
});
const resources = Number(values.resources);
const runs = Number(values.runs);
assert(Number.isSafeInteger(resources) && resources > 0);
assert(Number.isSafeInteger(runs) && runs > 0);
const { FileHandler } = await import(pathToFileURL(resolve(values.library)).href);
const root = await mkdtemp(join(tmpdir(), "iiif-hss-copy-"));
try {
  await mkdir(join(root, "source"));
  for (let i = 0; i < resources; i++) {
    await writeFile(join(root, "source", `${i}.json`), JSON.stringify({ slug: `resource-${i}`, items: [i] }));
  }
  const measurements = [];
  for (let run = 0; run < runs; run++) {
    const files = new FileHandler(fs, root);
    for (let i = 0; i < resources; i++) {
      await files.copy(`source/${i}.json`, `output/${i}/meta.json`, { overwrite: true });
    }
    const started = performance.now();
    const { failedToWrite, timings } = await files.saveAll();
    measurements.push({ wallMs: performance.now() - started, ...timings });
    assert.deepEqual(failedToWrite, []);
    assert.equal(files.writtenFiles.size, resources);
    const hash = createHash("sha256");
    for (let i = 0; i < resources; i++) {
      const output = await readFile(join(root, "output", String(i), "meta.json"));
      assert.deepEqual(JSON.parse(output), { slug: `resource-${i}`, items: [i] });
      hash.update(output);
    }
    measurements.at(-1).digest = hash.digest("hex");
    await rm(join(root, "output"), { recursive: true });
  }
  console.log(JSON.stringify({ node: process.version, resources, measurements }, null, 2));
} finally {
  await rm(root, { recursive: true, force: true });
}
