// Exercise the extracted tarball away from the checkout so an unstaged
// development binary cannot mask broken package discovery or permissions.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2]);
const host = process.platform + "-" + process.arch;
const engines = {
  "darwin-arm64": [0xfeedfacf, 0x0100000c],
  "darwin-x64": [0xfeedfacf, 0x01000007],
  "linux-arm64": [0x464c457f, 183],
  "linux-x64": [0x464c457f, 62],
};
const binary = (platform) => join(root, "build/native", platform, "hss-engine");
for (const [platform, [magic, machine]] of Object.entries(engines)) {
  if (process.argv.includes("--host-only") && platform !== host) continue;
  accessSync(binary(platform), constants.X_OK);
  const bytes = readFileSync(binary(platform));
  assert.equal(bytes.readUInt32LE(0), magic, platform);
  assert.equal(platform.startsWith("linux") ? bytes.readUInt16LE(18) : bytes.readUInt32LE(4), machine, platform);
}

const site = mkdtempSync(join(tmpdir(), "hss-package-"));
const dependencies = join(root, "node_modules");
symlinkSync(resolve("node_modules"), dependencies, "dir");
try {
  mkdirSync(join(site, "content"));
  writeFileSync(
    join(site, ".iiifrc.yml"),
    `server:
  url: https://example.org
run: [flat-manifests]
stores:
  local:
    type: iiif-json
    path: ./content
    pattern: '**/*.json'
`
  );
  const build = () =>
    execFileSync(process.execPath, [join(root, "bin/iiif-hss.js"), "build"], { cwd: site, encoding: "utf8" });
  const edit = (label) => {
    const manifest = { id: "https://example.org/a", type: "Manifest", label: { en: [label] }, items: [] };
    writeFileSync(join(site, "content/a.json"), JSON.stringify(manifest));
    const log = build();
    const output = join(site, ".iiif/build");
    execFileSync(binary(host), ["verify", output], { stdio: "inherit" });
    const emitted = JSON.parse(readFileSync(join(output, "manifests/a/manifest.json"), "utf8"));
    assert.deepEqual(emitted.label, manifest.label);
    return log;
  };
  edit("Original");
  accessSync(join(site, ".iiif/cache/_rust-v1/sources.sqlite"));
  build();
  assert.match(build(), /Reused unchanged publication/);
  assert.match(edit("Edited"), /manifest-edit/);
} finally {
  rmSync(dependencies);
  rmSync(site, { recursive: true, force: true });
}
