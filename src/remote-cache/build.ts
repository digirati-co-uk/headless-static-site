import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { RustEngine } from "../util/rust-engine.ts";
import type { BuildOptions } from "../commands/build.ts";
import { readBuildResult } from "../output-validation.ts";
import { projectInputs } from "../util/automatic-publication.ts";
import type { Publication } from "../util/publication.ts";
import { exportEdits, importEdits, matchesSeed, metadata } from "./edits.ts";
import { actionKey } from "./action.ts";
import { CacheClient, type Context, hash } from "./client.ts";
import { freeze, unpack, snapshotFile, packFiles, openSnapshot, previewLimits, neutral } from "./packs.ts";
import { buildTranslations, createTranslationCache } from "./translations.ts";

export interface RemoteOptions {
  client: CacheClient;
  seed?: boolean;
  /** Prefer cold local builds for small, simple static sites on a hosted connection. */
  preferLocalForSmallSites?: boolean;
  report?: (message: string) => void;
}

// One per invocation. Keep credentials and transports out of BuildOptions,
// publication records, project hooks and subprocess environments.
export class RemoteBuild {
  edited = false;
  private miss?: Context;
  private key?: Awaited<ReturnType<typeof actionKey>>;
  private roots: string[] = [];
  private send?: () => Promise<string>;
  private stage?: string;
  private live = false;
  private get client() {
    return this.config.client;
  }
  constructor(
    private config: RemoteOptions,
    private root: string,
    private cache: string,
    private output: string,
    private options: BuildOptions,
    private publication: Publication,
    private engine?: RustEngine
  ) {}
  private report(message: string) {
    this.config.report?.(message);
  }
  private async unchanged() {
    if (
      !isDeepStrictEqual(this.roots, projectInputs(this.root, this.cache, this.output)) ||
      !(await this.publication.inputsUnchanged())
    )
      throw Error("Inputs changed during remote operation");
  }
  // A preview is an explicit publication. Never let a failed preview silently
  // become a production deploy, a seed, or a full local rebuild.
  async preview() {
    this.roots = projectInputs(this.root, this.cache, this.output);
    const [access] = await Promise.all([this.client.status(), this.publication.captureInputs()]);
    if (access.scope !== "write" || access.mode !== "normal" || !access.previews)
      throw Error("Preview publishing requires write access and an enabled Worker preview origin");
    const inputs = this.publication.remoteInputs;
    if (!inputs) throw Error("Unverifiable preview inputs");
    const key = await actionKey(this.root, this.output, this.options, inputs, this.engine);
    if (!key?.edits || key.base !== neutral) throw Error("Preview requires portableEdits and a neutral baseUrlEnv");
    const ref = await this.client.lookup(key.action);
    if (!("envelope" in ref)) throw Error("No matching portable baseline. Seed the trusted base first.");
    const base = ref.envelope;
    if (base.project !== access.project || base.epoch !== access.epoch) throw Error("Preview project changed");
    const limits = previewLimits(access.previewLimits);
    const view = await openSnapshot(this.client, ref, limits);
    const stage = await mkdtemp(join(this.cache, "preview-"));
    try {
      const state = { ...this.publication.editState, path: join(stage, "index") };
      const { writes } = await importEdits(this.root, key.edits, state, view.state, stage, view.manifest, view.read);
      const changedFiles = writes.size;
      writes.set(
        "_hss/preview.json",
        Buffer.from(JSON.stringify({ version: 1, baseAction: base.action, baseManifest: base.manifest }))
      );
      writes.set("meta/build.json", Buffer.from(JSON.stringify(view.manifest, null, 2)));
      const files = Array.from(writes, ([path, data]) => ({ path, bytes: data.length, sha256: hash(data) })).sort(
        (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
      );
      if (files.some((f) => f.bytes > limits.file(f.path))) throw Error("Preview file exceeds Worker limit");
      const action = hash(JSON.stringify(["hss-preview-v1", base.manifest, files]));
      const send = await packFiles(this.client, base, action, stage, files, async (file) => writes.get(file.path)!);
      await this.unchanged();
      const existing = await this.client.lookup(action);
      let reused = "envelope" in existing;
      if (!reused) reused = (await send()) !== "published";
      if (reused) {
        const other = "envelope" in existing ? existing : await this.client.lookup(action);
        if (!("envelope" in other) || other.envelope.manifest !== send.digest) throw Error("Conflicting preview");
      }
      const url = await this.client.preview(base, action, send.digest);
      return {
        url,
        changedFiles,
        totalFiles: view.manifest.files.length,
        deltaBytes: send.stored,
        reused,
        ...view.stats,
      };
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  async lookup() {
    const inputs = this.publication.remoteInputs;
    if (!inputs || !this.client.enabled) return;
    try {
      this.roots = projectInputs(this.root, this.cache, this.output);
      const key = await actionKey(this.root, this.output, this.options, inputs, this.engine);
      if (!key) {
        this.report("unsupported inputs");
        return;
      }
      if (!this.config.seed && this.config.preferLocalForSmallSites && key.smallSite) {
        this.report("small site, building locally");
        return;
      }
      this.key = key;
      const ref = await this.client.lookup(key.action);
      if (!("envelope" in ref)) {
        if (ref.scope === "write" && key.canPublish && (!key.edits || this.config.seed)) this.miss = ref;
        this.report(ref.scope === "read" ? "read-only miss" : "miss");
        return;
      }
      if (this.config.seed) {
        if (key.edits && !matchesSeed(key.edits, await snapshotFile(this.client, ref, metadata))) {
          this.report("baseline already exists with different inputs, change portableEdits.baseline");
          return;
        }
        this.report("already published");
        return;
      }
      // A fresh runner can install by a single same-volume rename. Never
      // replace, merge or discard an existing tree, including on a repair.
      if (await present(this.output)) {
        this.report("existing output");
        return;
      }
      const e = ref.envelope;
      const receipt = join(this.cache, "_refs", hash(JSON.stringify([e.project, e.epoch, e.action])));
      if (existsSync(receipt) && Number(await readFile(receipt, "utf8")) > e.generation)
        throw Error("Stale generation");
      const stage = await mkdtemp(join(this.cache, "restore-"));
      try {
        const state = key.edits ? new Map<string, Buffer>() : undefined;
        const manifest = await unpack(this.client, ref, stage, key.base, state, this.engine);
        const labels =
          key.edits &&
          (await importEdits(this.root, key.edits, this.publication.editState, state!, stage, manifest)).labels;
        this.edited = !!labels?.pending;
        await this.unchanged();
        if (
          (await present(this.output)) ||
          (await realpath(dirname(this.output))) !==
            join(await realpath(this.root), relative(this.root, dirname(this.output)))
        )
          throw Error("Unsafe output");
        await mkdir(dirname(receipt), { recursive: true });
        await writeFile(receipt, String(e.generation));
        await rename(stage, this.output);
        const result = await readBuildResult(this.output);
        if (result.status !== "complete") throw Error("Incomplete restore");
        try {
          await this.publication.adopt(manifest, labels);
        } catch {
          this.report("restored without local receipt");
        }
        this.report("restored");
        return result;
      } finally {
        await rm(stage, { recursive: true, force: true }).catch(() => undefined);
      }
    } catch {
      this.report("unavailable or invalid snapshot");
    }
  }
  async run<T>(build: (request: typeof fetch) => Promise<T>) {
    const live = () => {
      this.live = true;
      this.publication.liveInput = true;
    };
    const call: typeof fetch = (...args) => {
      live();
      return globalThis.fetch(...args);
    };
    const translations = createTranslationCache(this.client);
    return buildTranslations.run(
      (input, load) => {
        live();
        return translations(input, load);
      },
      () => build(call)
    );
  }
  async prepare() {
    if (!this.miss || !this.key) return;
    if (this.live || !this.publication.publishable) {
      this.report(this.live ? "live input" : "unconfirmed output");
      return;
    }
    try {
      this.stage = await mkdtemp(join(this.cache, "publish-"));
      const state = this.key.edits && (await exportEdits(this.root, this.key.edits, this.publication.editState));
      const send = await freeze(
        this.client,
        this.miss,
        this.key.action,
        this.output,
        this.stage,
        !!this.key.base,
        state
      );
      await this.unchanged();
      this.send = send;
    } catch {
      this.report("snapshot skipped");
    }
  }
  async finish() {
    try {
      if (this.send) this.report(await this.send());
    } catch {
      this.report("upload failed");
    } finally {
      if (this.stage) await rm(this.stage, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
async function present(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
