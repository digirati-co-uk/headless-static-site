import { type JsonWebKey, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { buildIfChanged, seedCache, previewCache } from "../../src/commands/build.ts";
import { CacheClient, hash, verifyRef, type Snapshot } from "../../src/remote-cache/client.ts";
import { materialize, neutral, parseSnapshot, previewLimits } from "../../src/remote-cache/packs.ts";
import { createTranslationCache, translationKey } from "../../src/remote-cache/translations.ts";
import { deployNetlifyDraft } from "../../src/remote-cache/netlify.ts";
import { validateBuildOutput } from "../../src/output-validation.ts";

const key = "hss_live_" + "x".repeat(16) + "_" + "y".repeat(43);
const project = randomUUID();
const action = hash("fixture");
const head = {
  version: 1 as const,
  project,
  epoch: 1,
  generation: 1,
  manifest: hash("data"),
  action,
  stored: 4,
  expanded: 5,
  expires: Math.floor(Date.now() / 1000) + 300,
  keyId: "test",
};
const keys = generateKeyPairSync("ed25519");
const pub = new Map([["test", keys.publicKey.export({ format: "jwk" })]]);
const client = () => new CacheClient(key, { origin: "http://127.0.0.1:1/v1", keys: pub });

test("authenticates the exact signed ref and rejects wrong actions, keys and expired refs", () => {
  const encode = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const input = encode({ alg: "EdDSA", kid: "test" }) + "." + encode(head);
  const signature = input + "." + sign(null, Buffer.from(input), keys.privateKey).toString("base64url");
  const ref = { lease: randomUUID(), signature, envelope: head };
  expect(verifyRef(ref, action, pub).envelope).toEqual(head);
  expect(() => verifyRef(ref, hash("other"), pub)).toThrow();
  expect(() => verifyRef(ref, action, new Map())).toThrow();
  for (const change of [{ expires: 10 }, { epoch: 2 }, { project: randomUUID() }, { stored: 5 }])
    expect(() => verifyRef({ ...ref, envelope: { ...head, ...change } }, action, pub)).toThrow();
});

test("uses advertised preview limits only for public JSON and caps the client working set", () => {
  const MiB = 1048576;
  const name = "meta/image-services.json";
  expect(previewLimits().file(name)).toBe(8 * MiB);
  expect(previewLimits().expanded).toBe(16 * MiB);
  const limits = previewLimits({ json: 128 * MiB, expanded: 128 * MiB });
  expect(limits.file(name)).toBe(32 * MiB);
  expect(limits.expanded).toBe(64 * MiB);
  for (const path of ["meta/build.json", "_hss/preview.json", "meta/manifests.db"])
    expect(limits.file(path)).toBe(8 * MiB);
  expect(previewLimits({ json: 12 * MiB, expanded: 24 * MiB }).file(name)).toBe(12 * MiB);
});

test("validates the complete path namespace and pack boundaries before extraction", () => {
  const inspect = (paths: string[], shift = 0) => {
    const packs = [{ hash: hash("pack"), size: 9, expanded: 5 * paths.length }];
    const files = paths.map((path, i) => ({ path, pack: 0, offset: 4 + i * 5 + shift, size: 1, hash: hash("a") }));
    const data = Buffer.from(JSON.stringify({ action, packs, version: 1, project, epoch: 1, codec: "gzip", files }));
    return parseSnapshot(data, { ...head, manifest: hash(data), stored: data.length + 9, expanded: packs[0].expanded });
  };
  expect(inspect(["meta/build.json"]).files).toHaveLength(1);
  expect(() => inspect(["meta/build.json"], 1)).toThrow();
  for (const path of [
    "../out",
    "x/../../oops",
    "\\share",
    "/app",
    ".env",
    "COM1.json",
    "files./a",
    "meta",
    "meta/build.json",
    "META/build.json",
    "meta/Build.json",
    "META/other.json",
    "f//g",
  ])
    expect(() => inspect([path, "meta/build.json"].sort())).toThrow();
});

test("materializes only reserved origin references including IIIF JSONL, never source IDs or opaque files", () => {
  const target = "https://preview.example/iiif";
  const raw = Buffer.from(JSON.stringify({ id: neutral + "/a", source: "https://heritage.tudelft.nl/iiif/a" }));
  expect(JSON.parse(materialize("out.jsonl", raw, target).toString())).toEqual({
    id: target + "/a",
    source: "https://heritage.tudelft.nl/iiif/a",
  });
  expect(() => materialize("db.sqlite", raw, target)).toThrow();
  expect(() => materialize("out.json", Buffer.from("https:\\/\\/hss-portable.invalid"), target)).toThrow();
});

const translation = {
  provider: "a",
  model: "b",
  revision: "1",
  sourceLanguage: "nl",
  targetLanguage: "en",
  sourceText: "Titel",
};
test("translation cache deduplicates in-flight requests, separates providers and never stores failures", async () => {
  const service = client();
  const calls = vi.spyOn(service, "translation").mockResolvedValue(undefined);
  const lookup = createTranslationCache(service);
  const load = vi.fn(async () => "Title");
  expect(await Promise.all([lookup(translation, load), lookup(translation, load)])).toEqual(["Title", "Title"]);
  expect(load).toHaveBeenCalledTimes(1);
  expect(calls).toHaveBeenCalledWith(translationKey(translation), "Title");
  for (const k of Object.keys(translation))
    expect(translationKey({ ...translation, [k]: "other" })).not.toBe(translationKey(translation));
  calls.mockClear();
  await expect(lookup(translation, async () => null)).resolves.toBeNull();
  await expect(
    lookup(translation, async () => {
      throw Error("429");
    })
  ).rejects.toThrow("429");
  expect(calls.mock.calls.every((c) => c.length === 1)).toBe(true);
});

const projects: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(projects.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
const source = (label: string) =>
  JSON.stringify({ id: "https://source.org/a", type: "Manifest", label: { en: [label] }, items: [] });
async function site() {
  const cwd = await mkdtemp(join(tmpdir(), "hss-hosted-"));
  projects.push(cwd);
  await mkdir(join(cwd, "content"));
  await writeFile(
    join(cwd, ".iiifrc.yml"),
    "server:\n  url: https://example.org\nrun: [flat-manifests]\nstores:\n  local:\n    type: iiif-json\n    path: ./content\n    pattern: '**/*.json'\n"
  );
  await writeFile(join(cwd, "content/a.json"), source("First"));
  return { cwd, ui: false };
}
function memory() {
  const api = client();
  const blobs = new Map<string, Buffer>();
  const refs = new Map<string, Snapshot>();
  const lookup = vi
    .spyOn(api, "lookup")
    .mockImplementation(
      async (action) => refs.get(action) ?? { project, epoch: 1, code: "miss" as const, scope: "write" as const }
    );
  vi.spyOn(api, "status").mockResolvedValue({
    project,
    epoch: 1,
    version: 1,
    scope: "write",
    mode: "normal",
    name: "test",
  });
  const publish = vi.spyOn(api, "publish").mockImplementation(async (_, action, packs, manifest, read) => {
    for (const p of packs) blobs.set(p.hash, await read(p.hash));
    blobs.set(hash(manifest), manifest);
    refs.set(action, {
      lease: randomUUID(),
      envelope: {
        ...head,
        action,
        manifest: hash(manifest),
        stored: packs.reduce((n, p) => n + p.size, manifest.length),
        expanded: packs.reduce((n, p) => n + p.expanded, 0),
      },
    });
    return "published";
  });
  vi.spyOn(api, "download").mockImplementation(async (_, hash) => Buffer.from(blobs.get(hash)!));
  return { api, blobs, lookup, publish };
}
test.each(["node", "default"])(
  "full publication, clean restore, offline local changes and safe fallback (%s)",
  async (backend) => {
    if (backend === "node") vi.stubEnv("HSS_DISABLE_RUST", "1");
    const { api, lookup, publish, blobs } = memory();
    const run = (s: Awaited<ReturnType<typeof site>>) => buildIfChanged(s, undefined, { client: api });
    const a = await site(),
      b = await site();
    await run(a);
    expect(publish).not.toHaveBeenCalled();
    await run(a);
    expect(publish).toHaveBeenCalledOnce();
    lookup.mockClear();
    expect((await run(a)).reused).toBe(true);
    await writeFile(join(a.cwd, "content/a.json"), source("Second"));
    expect((await run(a)).reason).toBe("manifest-edit");
    expect((await run(a)).reason).toBe("manifest-settled");
    expect(lookup).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledOnce();
    expect((await run(b)).reason).toBe("remote-hit");
    await validateBuildOutput(join(b.cwd, ".iiif/build"), { sha256: true });
    lookup.mockClear();
    expect((await run(b)).reused).toBe(true);
    expect(lookup).not.toHaveBeenCalled();
    await writeFile(join(b.cwd, "content/a.json"), source("Third"));
    expect((await run(b)).reason).toBe("inputs-changed");
    for (const id of blobs.keys()) blobs.set(id, Buffer.from("broken"));
    const c = await site();
    expect((await run(c)).reused).toBe(false);
    await validateBuildOutput(join(c.cwd, ".iiif/build"), { sha256: true });
  },
  30000
);

test("explicit seed publishes a previous stable full observation, rotating transport keys stays offline", async () => {
  const s = await site(),
    { api, publish, lookup } = memory();
  await buildIfChanged(s);
  await buildIfChanged(s);
  await seedCache(s, { client: api });
  expect(publish).toHaveBeenCalledOnce();
  lookup.mockClear();
  await writeFile(join(s.cwd, ".env"), "HSS_CACHE_KEY=" + key + "\n");
  expect((await buildIfChanged(s, undefined, { client: api })).reused).toBe(true);
  expect(lookup).not.toHaveBeenCalled();
});

// Optional real Worker integration. Only synthetic credentials generated by the
// sibling service's isolated loopback harness are accepted.
test.skipIf(!process.env.HSS_TEST_HARNESS)(
  "round trips through Miniflare",
  async () => {
    const cfg = JSON.parse(await readFile(process.env.HSS_TEST_HARNESS!, "utf8"));
    const local = { origin: cfg.baseUrl, keys: new Map<string, JsonWebKey>([[cfg.keyId, cfg.publicKey]]) };
    const write = new CacheClient(cfg.writeKey, local),
      read = new CacheClient(cfg.readKey, local);
    const a = await site(),
      b = await site();
    const t = { ...translation, revision: randomUUID() };
    await createTranslationCache(write)(t, async () => "Title");
    expect(await createTranslationCache(read)(t, async () => "miss")).toBe("Title");
    expect(await createTranslationCache(new CacheClient(cfg.otherKey, local))(t, async () => "other")).toBe("other");
    await seedCache(a, { client: write });
    expect((await buildIfChanged(b, undefined, { client: read })).reason).toBe("remote-hit");
    await validateBuildOutput(join(b.cwd, ".iiif/build"), { sha256: true });
  },
  30000
);

test("one neutral seed restores two preview origins and preserves external identifiers", async () => {
  const { api, publish } = memory();
  async function projectSite() {
    const options = await site();
    await rm(join(options.cwd, ".iiifrc.yml"));
    await writeFile(
      join(options.cwd, "content/a.json"),
      JSON.stringify({
        ...JSON.parse(source("First")),
        seeAlso: [{ id: "https://source.org/a.json", type: "Dataset", format: "application/json" }],
      })
    );
    await writeFile(
      join(options.cwd, "iiif.config.js"),
      [
        "export const server = { url: process.env.IIIF_PREVIEW_URL };",
        'export const run = ["flat-manifests"];',
        'export const stores = {local:{type:"iiif-json",path:"./content",pattern:"**/*.json"}};',
      ].join("\n")
    );
    await writeFile(
      join(options.cwd, "hss-cache.json"),
      JSON.stringify({
        version: 1,
        deterministic: true,
        baseUrlEnv: "IIIF_PREVIEW_URL",
        environment: ["FIXTURE_VERSION"],
      })
    );
    return options;
  }
  vi.stubEnv("IIIF_PREVIEW_URL", neutral);
  await seedCache(await projectSite(), { client: api });
  for (const origin of ["https://preview-101.example/iiif", "https://preview-102.example"]) {
    vi.stubEnv("IIIF_PREVIEW_URL", origin);
    const options = await projectSite();
    expect((await buildIfChanged(options, undefined, { client: api })).reason).toBe("remote-hit");
    const root = join(options.cwd, ".iiif/build");
    const { manifest } = await validateBuildOutput(root, { sha256: true });
    expect(manifest.canonicalBaseUrl).toBe(origin);
    expect(JSON.parse(await readFile(join(root, "collection.json"), "utf8")).id).toContain(origin);
    const published = JSON.parse(await readFile(join(root, "manifests/a/manifest.json"), "utf8"));
    expect(published.id).toBe(origin + "/manifests/a/manifest.json");
    expect(published.seeAlso[0].id).toBe("https://source.org/a.json");
  }
  vi.stubEnv("FIXTURE_VERSION", "changed");
  expect((await buildIfChanged(await projectSite(), undefined, { client: api })).reused).toBe(false);
  expect(publish).toHaveBeenCalledOnce();
}, 30000);

test.each(["node", "default"])(
  "portable seeds replay one manifest in a new checkout and stay local (%s)",
  async (backend) => {
    if (backend === "node") vi.stubEnv("HSS_DISABLE_RUST", "1");
    const { api, lookup, publish } = memory();
    const checkout = async () => {
      const s = await site();
      await writeFile(
        join(s.cwd, "hss-cache.json"),
        JSON.stringify({
          version: 1,
          deterministic: true,
          environment: [],
          portableEdits: { baseline: "sample-v1", roots: ["content"], collectors: [] },
        })
      );
      await writeFile(join(s.cwd, "content/b.json"), source("Another").replace("source.org/a", "source.org/b"));
      return s;
    };
    const run = (s: Awaited<ReturnType<typeof site>>) => buildIfChanged(s, undefined, { client: api });
    const original = await checkout();
    await buildIfChanged(original);
    await buildIfChanged(original);
    await seedCache(original, { client: api });
    await seedCache(original, { client: api });
    const small = await checkout();
    lookup.mockClear();
    await buildIfChanged(small, undefined, { client: api, preferLocalForSmallSites: true });
    expect(lookup).not.toHaveBeenCalled();
    const wrongSeed = await checkout();
    await writeFile(join(wrongSeed.cwd, "content/a.json"), source("New baseline"));
    await expect(seedCache(wrongSeed, { client: api })).rejects.toThrow("change portableEdits.baseline");
    expect(publish).toHaveBeenCalledOnce();
    const edited = await checkout();
    await writeFile(join(edited.cwd, "content/a.json"), source("Updated"));
    const result = await run(edited);
    expect(result.reason).toBe("remote-edit");
    expect(result.reused).toBe(false);
    const output = join(edited.cwd, ".iiif/build");
    await validateBuildOutput(output, { sha256: true });
    expect(await readFile(join(output, "collection.json"), "utf8")).toContain("Updated");
    await expect(readFile(join(output, "_hss/edits.json"))).rejects.toMatchObject({ code: "ENOENT" });
    lookup.mockClear();
    expect((await run(edited)).reason).toBe("manifest-settled");
    await writeFile(join(edited.cwd, "content/a.json"), source("Again"));
    expect((await run(edited)).reason).toBe("manifest-edit");
    expect(lookup).not.toHaveBeenCalled();
    const same = await checkout();
    expect((await run(same)).reason).toBe("remote-hit");
    await writeFile(join(same.cwd, "content/a.json"), source("Local"));
    expect((await run(same)).reason).toBe("manifest-edit");
    await writeFile(join(same.cwd, "content/a.json"), source("Local one"));
    await writeFile(join(same.cwd, "content/b.json"), source("Local two").replace("source.org/a", "source.org/b"));
    expect((await run(same)).reason).toBe("manifest-edit");
    expect((await run(same)).reason).toBe("manifest-settled");
    expect(await readFile(join(same.cwd, ".iiif/build/collection.json"), "utf8")).toContain("Local two");
    const multiple = await checkout();
    await writeFile(join(multiple.cwd, "content/a.json"), source("First changed"));
    await writeFile(
      join(multiple.cwd, "content/b.json"),
      source("Second changed").replace("source.org/a", "source.org/b")
    );
    expect((await run(multiple)).reason).toBe("remote-edit");
    expect((await run(multiple)).reason).toBe("manifest-settled");
    expect((await run(multiple)).reason).toBe("unchanged");
    expect(await readFile(join(multiple.cwd, ".iiif/build/collection.json"), "utf8")).toContain("First changed");
    expect(await readFile(join(multiple.cwd, ".iiif/build/collection.json"), "utf8")).toContain("Second changed");
    const changedId = await checkout();
    await writeFile(join(changedId.cwd, "content/a.json"), source("Replaced").replace("source.org/a", "source.org/c"));
    expect((await run(changedId)).reason).toBe("unprimed");
    const changedConfig = await checkout();
    await writeFile(join(changedConfig.cwd, "other.js"), "// changed");
    expect((await run(changedConfig)).reason).toBe("unprimed");
    expect(publish).toHaveBeenCalledOnce();
  },
  30000
);

test("preview requires an enabled write service before touching any refs", async () => {
  const { api, lookup, publish } = memory();
  await expect(previewCache(await site(), { client: api })).rejects.toThrow("enabled Worker");
  expect(lookup).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
});

test.skipIf(!process.env.HSS_TEST_HARNESS)(
  "temporary Worker preview serves edits and inherited files without a public tree",
  async () => {
    const cfg = JSON.parse(await readFile(process.env.HSS_TEST_HARNESS!, "utf8"));
    const transport = { origin: cfg.baseUrl, keys: new Map<string, JsonWebKey>([[cfg.keyId, cfg.publicKey]]) };
    const client = new CacheClient(cfg.writeKey, transport);
    vi.stubEnv("SERVER_URL", neutral);
    const baseline = randomUUID();
    const checkout = async () => {
      const s = await site();
      await writeFile(
        join(s.cwd, ".iiifrc.yml"),
        "run: [flat-manifests]\nstores:\n  local:\n    type: iiif-json\n    path: ./content\n    pattern: '**/*.json'\n"
      );
      await writeFile(
        join(s.cwd, "hss-cache.json"),
        JSON.stringify({
          version: 1,
          deterministic: true,
          environment: [],
          baseUrlEnv: "SERVER_URL",
          portableEdits: { baseline, roots: ["content"], collectors: [] },
        })
      );
      for (const id of ["b", "c"])
        await writeFile(
          join(s.cwd, "content", id + ".json"),
          source("Original " + id).replace("source.org/a", "source.org/" + id)
        );
      return s;
    };
    await seedCache(await checkout(), { client });
    const pr = await checkout();
    await writeFile(join(pr.cwd, "content/a.json"), source("Changed A"));
    await writeFile(join(pr.cwd, "content/b.json"), source("Changed B").replace("source.org/a", "source.org/b"));
    await expect(previewCache(pr, { client: new CacheClient(cfg.readKey, transport) })).rejects.toThrow("write access");
    const result = await previewCache(pr, { client });
    expect(result.changedFiles).toBeLessThan(result.totalFiles);
    expect(result.packs).toBeLessThan(result.totalPacks);
    await expect(readFile(join(pr.cwd, ".iiif/build/meta/build.json"))).rejects.toMatchObject({ code: "ENOENT" });
    for (const [id, title] of [
      ["a", "Changed A"],
      ["b", "Changed B"],
      ["c", "Original c"],
    ]) {
      const url = result.url + "/manifests/" + id + "/manifest.json";
      const response = await fetch(url);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ id: url, label: { en: [title] } });
    }
    expect((await fetch(result.url + "/_hss/edits.json")).status).toBe(404);
    expect((await previewCache(pr, { client })).reused).toBe(true);
  },
  30000
);

test("Netlify draft only uploads missing content and never enumerates untracked files", async () => {
  const s = await site();
  await buildIfChanged(s);
  const root = join(s.cwd, ".iiif/build");
  await writeFile(join(root, "secret.txt"), "private");
  const token = "synthetic-credential-for-draft";
  const transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (init?.method === "POST") {
      const { draft, files } = JSON.parse(String(init.body));
      expect(draft).toBe(true);
      expect(files["/secret.txt"]).toBeUndefined();
      expect(files["/meta/build.json"]).toBeTruthy();
      return Response.json({ id: "example", required: [files["/index.html"], files["/index.html"]] });
    }
    expect(init?.method).toBe("PUT");
    expect(url).toBe("https://api.netlify.com/api/v1/deploys/example/files/index.html");
    expect(Buffer.from(init?.body as Uint8Array).toString()).toBe("demo");
    return Response.json({});
  });
  try {
    expect((await deployNetlifyDraft(root, { site: "test", token, index: Buffer.from("demo") })).uploaded).toBe(1);
    expect(transport).toHaveBeenCalledTimes(2);
    await writeFile(join(root, "collection.json"), "different");
    await expect(deployNetlifyDraft(root, { site: "test", token })).rejects.toThrow("changed");
    expect(transport).toHaveBeenCalledTimes(2);
  } finally {
    transport.mockRestore();
  }
});
