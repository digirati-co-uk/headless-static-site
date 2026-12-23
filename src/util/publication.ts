import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import packageJson from "../../package.json";
import { supportedConfigFiles } from "./get-config.ts";
import type { BuildConfig, BuildOptions } from "../commands/build.ts";
import type { BuildManifest, OutputFile } from "../output-contract.ts";
import { readBuildResult } from "../output-validation.ts";
import {
  prepareLabels,
  saveIndex,
  observeLabels,
  type ManifestLabelPolicy,
  type LabelReceipt,
} from "./manifest-labels.ts";
import type { ActiveResourceJson } from "./store.ts";
import { readEditIndex, observeEdits, prepareEdit, type ManifestEditPolicy } from "./manifest-edits.ts";
import type { BuildBuiltIns } from "./get-build-config.ts";
import { observedGraph, type RustEngine } from "./rust-engine.ts";

/** The application owns this opt-in contract, including all JS and remote inputs. */
export interface PublicationPolicy {
  deterministic: true;
  manifestLabels?: ManifestLabelPolicy;
  manifestEdits?: ManifestEditPolicy;
  version: string;
  inputs: string[];
  environment: string[];
  /** Optional semantic equivalence for specific order-dependent exports.
   * Called only after a full build. Return undefined to require byte equality. */
  equivalenceKey?: (file: OutputFile, directory: string) => string | undefined | Promise<string | undefined>;
}

export function serializePublication(record: PublicationRecord) {
  return JSON.stringify({ record, digest: hash(JSON.stringify(record)) });
}

export type TreeStamp = { digest: string; files: number; entries?: [string, string][] };
export type PublicationRecord = {
  labels?: LabelReceipt;
  key: string;
  inputs: [string, string][];
  marker: string;
  output: string;
  inventory: string;
  liveInput?: boolean;
  stable: boolean;
};

const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

// Keep a Node control with the same conservative file-identity rules as Rust.
// Neither backend trusts just a directory mtime or a list of previously seen files.
function nodeStamp(root: string, detailed = false): TreeStamp | null {
  if (process.platform !== "darwin" && process.platform !== "linux") return null;
  const digest = createHash("sha256");
  let files = 0;
  const pending = [root];
  const entries: TreeStamp["entries"] = detailed ? [] : undefined;
  try {
    for (let i = 0; i < pending.length; i++) {
      const path = pending[i];
      const s = lstatSync(path, { bigint: true });
      if ((!s.isFile() && !s.isDirectory()) || !s.ino || !(s.ctimeNs % 1000000000n)) return null;
      const signature = [s.mode, s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join("/");
      digest.update(path).update("\0").update(signature).update("\0");
      entries?.push([path, (s.isFile() ? "f/" : "d/") + signature]);
      if (s.isFile()) files++;
      else for (const name of readdirSync(path).sort()) pending.push(join(path, name));
    }
    return { digest: digest.digest("hex"), files, entries };
  } catch {
    return null;
  }
}

// Only the files we replaced and their immediate directories may change
// between validation of the old marker and publication of the new one.
async function refreshNode(root: string, baseline: TreeStamp, writes: Map<string, Buffer>, marker: Buffer) {
  const next = nodeStamp(root, true);
  if (!baseline.entries || !next?.entries || baseline.entries.length !== next.entries.length)
    throw new Error("Output tree changed during publication");
  const expected = new Map([...writes].map(([name, data]) => [join(root, name), data]));
  expected.set(join(root, "meta/build.json"), marker);
  const directories = new Set([...expected.keys()].map((name) => dirname(name)));
  for (const [i, [path, key]] of next.entries.entries()) {
    const [old, prior] = baseline.entries[i];
    if (path !== old || (key !== prior && !expected.has(path) && !directories.has(path)))
      throw new Error("Unexpected output change: " + path);
  }
  for (const [path, bytes] of expected) {
    if (!(await readFile(path)).equals(bytes)) throw new Error("Published bytes changed: " + path);
  }
  return next.digest;
}

export class Publication {
  private readonly roots: string[];
  private readonly state: string;
  private readonly context: string;
  private previous?: PublicationRecord;
  private full?: PublicationRecord;
  liveInput = false;

  // Only a local pair of equivalent full observations can authorize a seed.
  // Restores and edits are reusable locally, never evidence for a new upload.
  get publishable() {
    const record = this.full ?? (!this.incremental && this.reason === "unchanged" ? this.previous : undefined);
    return !!(record?.stable && record.inventory && !record.labels?.pending && !record.liveInput);
  }

  get remoteInputs() {
    if (!this.key || this.previous?.labels?.pending || this.reason === "output-changed") return;
    if (this.before.some((stamp) => !stamp?.entries)) return;
    return this.before.flatMap((stamp) => stamp!.entries!);
  }

  async inputsUnchanged() {
    const now = await this.scan(this.roots);
    return !!this.key && now.every((stamp, i) => stamp && stamp.digest === this.before[i]?.digest);
  }

  private readonly portableEdits: boolean;
  get editState() {
    if (!this.automatic || !this.policy.manifestEdits || !this.builtIns) throw Error("Missing edit policy");
    return {
      path: this.state + ".labels",
      context: this.context,
      receipt: (this.full ?? this.previous)?.labels,
      stamps: this.before,
      options: this.options,
      builtIns: this.builtIns,
      policy: this.policy.manifestEdits,
    };
  }

  async adopt(manifest: BuildManifest, labels?: LabelReceipt) {
    const [stamp] = await this.scan([this.output]);
    if (!stamp || !this.key || stamp.files !== manifest.files.length + 1) throw Error("Invalid restored publication");
    const record: PublicationRecord = {
      key: this.key,
      marker: hash(await readFile(join(this.output, "meta/build.json"))),
      output: stamp.digest,
      inputs: this.roots.map((p, i) => [p, this.before[i]!.digest]),
      inventory: "",
      labels,
      stable: true,
    };
    if (this.rust) await this.rust.adopt(manifest, record);
    else await this.saveRecord(record);
  }
  private key?: string;
  private before: (TreeStamp | null)[] = [];
  incremental = false;
  patch?: Awaited<ReturnType<RustEngine["patch"]>>;
  // A policy change or a full fallback can invalidate the script-generated
  // views. Seed both views even when enabling this on an existing warm cache.
  get reloadManifests() {
    if (
      this.rust &&
      this.policy.manifestLabels &&
      (this.previous?.key !== this.key || !this.previous?.labels || this.reason === "inputs-changed")
    ) {
      return this.policy.manifestLabels.stores;
    }
  }

  private contributions: Record<string, Record<string, any>> = {};
  private references: Record<string, string[]> = {};
  get observeReference() {
    if (!this.policy.manifestEdits) return;
    return (parent: string, reference: Record<string, unknown>) => {
      this.references[JSON.stringify([parent, reference.id])] = Object.keys(reference);
    };
  }
  configure(config: BuildConfig) {
    const edits = this.policy.manifestEdits;
    if (!this.automatic || !edits) return;
    edits.stores = config.stores;
    edits.collectors = config.allExtractions
      .filter((e) => e.collect && (e.types.includes("Manifest") || e.types.includes("Canvas")))
      .map((e) => e.id);
  }
  private canReplay = true;
  private collectorOutputs: Record<string, string[]> = {};
  get observeCollector() {
    if (this.automatic && this.policy.manifestEdits)
      return (id: string, paths: string[], supported: boolean) => {
        if (!supported) this.canReplay = false;
        this.collectorOutputs[id] = paths;
      };
  }
  get captureCollectors() {
    if (!this.policy.manifestEdits) return;
    return async (temp: Record<string, Record<string, any>>) => {
      for (const id of this.policy.manifestEdits!.collectors) {
        if (!temp[id]) continue;
        try {
          this.contributions[id] = structuredClone(temp[id]);
        } catch {
          // A collector may use non-serializable values in normal builds.
          this.canReplay = false;
        }
      }
    };
  }
  reason = "unprimed";
  inputFiles = 0;
  scanMs = 0;

  constructor(
    private options: BuildOptions,
    private policy: PublicationPolicy,
    cache: string,
    private output: string,
    private rust?: RustEngine,
    private builtIns?: BuildBuiltIns,
    private automatic = false
  ) {
    const cwd = resolve(options.cwd || process.cwd());
    // Preserve reverse edges for a later explicit seed, even when the first
    // two observations ran offline without cache credentials.
    this.portableEdits = this.automatic && existsSync(join(cwd, "hss-cache.json"));
    if (
      policy?.deterministic !== true ||
      typeof policy.version !== "string" ||
      !policy.version.trim() ||
      !Array.isArray(policy.inputs) ||
      !policy.inputs.length ||
      !Array.isArray(policy.environment) ||
      ![...policy.inputs, ...policy.environment].every((v) => typeof v === "string" && v.trim())
    ) {
      throw new Error("Declare deterministic builds, version, input paths and environment names");
    }
    const edits = policy.manifestEdits;
    if (
      edits &&
      (policy.manifestLabels ||
        !Array.isArray(edits.collectors) ||
        !edits.collectors.every((id) => typeof id === "string" && id))
    )
      throw new Error("Declare one incremental policy and its collectors");
    const labels = policy.manifestLabels ?? edits;
    if (
      labels &&
      (!Array.isArray(labels.stores) ||
        (!this.automatic && !labels.stores.length) ||
        !labels.stores.every((s) => typeof s === "string" && s.trim()) ||
        typeof labels.updateExports !== "function")
    ) {
      throw new Error("Manifest updates require stores and an export handler");
    }
    // Include discovered configuration and scripts. Creating a higher-priority
    // config or a previously absent scripts folder changes the root list.
    const discovered = [
      ...(options.config ? [options.config] : [...supportedConfigFiles, "iiif-config"]),
      options.scripts || "scripts",
    ]
      .map((path) => resolve(cwd, path))
      .filter((path) => existsSync(path));
    this.roots = [...new Set([...policy.inputs.map((p) => resolve(cwd, p)), ...discovered])].sort();
    const overlap = (a: string, b: string) => a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
    if (overlap(cache, output) || this.roots.some((p) => overlap(p, cache) || overlap(p, output))) {
      throw new Error("Declared input paths, cache and output must be separate");
    }
    const environment = [
      ...new Set(["SERVER_URL", "DEV_SERVER", "NODE_ENV", "TZ", "LANG", ...policy.environment]),
    ].sort();
    this.context = hash(
      JSON.stringify([
        1,
        packageJson.version,
        process.version,
        process.platform,
        process.arch,
        cwd,
        output,
        options,
        policy.version,
        policy.manifestEdits,
        policy.manifestEdits?.updateExports.toString(),
        policy.manifestEdits?.patchCollector?.toString(),
        policy.manifestLabels?.stores,
        policy.manifestLabels?.updateExports?.toString(),
        policy.equivalenceKey?.toString(),
        this.roots,
        environment.map((k) => [k, process.env[k]]),
      ])
    );
    this.state = join(cache, "_publications", hash(output) + ".json");
  }

  private async scan(paths: string[], detailed = false) {
    const start = performance.now();
    const result = this.rust
      ? await this.rust.snapshot(paths, detailed)
      : paths.map((path) => nodeStamp(path, detailed));
    this.scanMs += performance.now() - start;
    return result;
  }

  async captureInputs() {
    this.before = await this.scan(this.roots, !!(this.policy.manifestLabels || this.policy.manifestEdits));
    if (this.before.some((s) => !s)) {
      this.reason = "unverifiable-input";
      return;
    }
    this.inputFiles = this.before.reduce((n, s) => n + s!.files, 0);
    this.key = hash(JSON.stringify([this.context, this.before.map((s) => [s!.digest, s!.files])]));
  }

  async lookup() {
    try {
      const raw = this.rust ? this.rust.previousAction : await readFile(this.state, "utf8");
      if (raw) {
        const { digest, record } = JSON.parse(raw);
        if (record && digest === hash(JSON.stringify(record))) this.previous = record;
      }
    } catch {
      /* No valid local publication. */
    }
    const prev = this.previous;
    await this.captureInputs();
    if (!this.key) return;
    if (!prev) return;
    const changed = prev.key !== this.key;
    const edit = changed || !!prev.labels?.pending;
    if (
      edit &&
      !(
        ((this.rust && this.policy.manifestLabels) || this.policy.manifestEdits) &&
        prev.labels?.context === this.context &&
        prev.stable
      )
    ) {
      this.reason = "inputs-changed";
      return;
    }
    if (prev.stable !== true) {
      this.reason = "confirming-output";
      return;
    }
    this.reason = "output-changed";
    const start = performance.now();
    const editIndex =
      edit && this.policy.manifestEdits
        ? readEditIndex(this.state + ".labels", prev.labels!, this.before, changed, this.options, this.builtIns!).catch(
            () => undefined
          )
        : undefined;
    let publishing = false;
    try {
      const output = edit && this.rust ? await this.rust.baseline() : (await this.scan([this.output], edit))[0];
      if (edit && this.rust) this.scanMs += performance.now() - start;
      if (!output || prev.output !== output.digest) return;
      const marker = hash(await readFile(join(this.output, "meta/build.json")));
      if (marker !== prev.marker || (this.rust && marker !== this.rust.previousMarker)) return;
      const result = await readBuildResult(this.output);
      if (
        result.status !== "complete" ||
        result.manifest.mode !== "full" ||
        result.manifest.files.length + 1 !== output.files
      )
        return;
      if (edit) {
        this.reason = "inputs-changed";
        const plan = this.policy.manifestEdits
          ? await prepareEdit(
              this.state + ".labels",
              prev.labels!,
              this.policy.manifestEdits,
              this.output,
              result.manifest,
              this.rust,
              changed,
              this.options,
              this.builtIns!,
              await editIndex
            )
          : await prepareLabels(
              this.state + ".labels",
              prev.labels!,
              this.before,
              this.policy.manifestLabels!,
              this.output,
              result.manifest,
              this.rust!,
              changed
            );
        if (!plan) return;
        publishing = true;
        const manifest = result.manifest;
        const modified: OutputFile[] = [];
        for (const file of manifest.files) {
          const bytes = plan.writes.get(file.path);
          if (!bytes) continue;
          const sha256 = hash(bytes);
          if (sha256 === file.sha256) {
            plan.writes.delete(file.path);
            continue;
          }
          file.sha256 = sha256;
          file.bytes = bytes.length;
          modified.push(file);
        }
        manifest.completedAt = new Date().toISOString();
        const markerData = Buffer.from(JSON.stringify(manifest, null, 2));
        const markerPath = join(this.output, "meta/build.json");
        const labels = await saveIndex(this.state + ".labels", this.context, plan.index, plan.pending);
        // Invalidate the completion marker before touching any public file.
        // A partial write or failed graph commit cannot be reused.
        await rm(markerPath);
        for (const [name, bytes] of [...plan.writes, ["meta/build.json", markerData] as const]) {
          const dest = join(this.output, name);
          const tmp = dest + "." + randomUUID();
          try {
            await writeFile(tmp, bytes, { flag: "wx" });
            await rename(tmp, dest);
          } finally {
            await rm(tmp, { force: true });
          }
        }
        const stamp = this.rust
          ? await this.rust.refresh(modified)
          : await refreshNode(this.output, output, plan.writes, markerData);
        const after = await this.scan(this.roots);
        if (after.some((s, i) => s?.digest !== this.before[i]!.digest)) {
          await rm(markerPath, { force: true });
          throw new Error("Inputs or output changed during incremental publication");
        }
        const record: PublicationRecord = {
          key: this.key,
          marker: hash(markerData),
          output: stamp,
          inventory: "",
          stable: true,
          labels,
          inputs: this.roots.map((p, i) => [p, this.before[i]!.digest]),
        };
        if (this.rust) this.patch = await this.rust.patch(record, modified);
        else await this.saveRecord(record);
        this.incremental = true;
        this.reason = changed ? (this.policy.manifestEdits ? "manifest-edit" : "manifest-label") : "manifest-settled";
      } else this.reason = "unchanged";
      return { ...result, diagnostics: { cache: "enabled" as const } };
    } catch (error) {
      if (publishing) throw error;
      if (edit) console.warn("Falling back to full build", error);
      return;
    } finally {
      const loaded = await editIndex;
      if (loaded) await rm(loaded.ready.tmp, { recursive: true, force: true });
    }
  }

  // Require two matching full observations for the same declared action.
  // This catches differences between a cold build and its first warm rebuild.
  async observe(
    manifest: BuildManifest,
    config: BuildConfig,
    resources: ActiveResourceJson[] = [],
    collections: Record<string, string[]> = {}
  ): Promise<PublicationRecord | undefined> {
    if (!this.key) return;
    // Generators may consume external state and have required side effects.
    if (this.automatic && config.options.generate && Object.keys(config.config.generators || {}).length) {
      this.reason = "generators";
      return;
    }
    for (const store of Object.values(config.config.stores)) {
      if (store.type !== "iiif-json" || !store.path) {
        this.reason = "unsupported-store";
        return;
      }
      const path = config.files.resolve(store.path);
      if (!this.roots.some((root) => path === root || path.startsWith(root + sep))) {
        this.reason = "undeclared-store";
        return;
      }
    }
    const after = await this.scan([...this.roots, this.output]);
    const output = after.pop();
    if (
      !output ||
      output.files !== manifest.files.length + 1 ||
      after.some((s, i) => !s || s.digest !== this.before[i]!.digest)
    ) {
      this.reason = "unstable-snapshot";
      return;
    }
    const hashes = [];
    for (const file of manifest.files) {
      const normalized = this.policy.equivalenceKey && (await this.policy.equivalenceKey(file, this.output));
      hashes.push([file.path, normalized === undefined ? ["bytes", file.sha256] : ["semantic", normalized]]);
    }
    const { completedAt: _date, files: _files, ...contract } = manifest;
    const inventory = hash(JSON.stringify([contract, hashes]));
    const marker = hash(await readFile(join(this.output, "meta/build.json")));
    if (marker !== hash(JSON.stringify(manifest, null, 2))) throw new Error("Publication marker changed");
    const stable = this.key === this.previous?.key && inventory === this.previous.inventory;
    const record: PublicationRecord = {
      key: this.key,
      marker,
      inventory,
      liveInput: this.liveInput || (this.previous?.key === this.key && this.previous.liveInput),
      stable,
      output: output.digest,
      inputs: this.roots.map((p, i) => [p, this.before[i]!.digest]),
    };
    // Unattributed managed exports can depend on arbitrary resources.
    // Keep unchanged reuse, but do not attempt isolated edits in this case.
    const managed = new Set(Object.values(this.collectorOutputs).flat());
    const supported =
      !this.automatic || [...config.managedMetaPaths].every((path) => managed.has(path) || path === "manifests.db");
    if (this.policy.manifestEdits && supported && this.canReplay) {
      record.labels = await observeEdits(
        this.state + ".labels",
        this.context,
        this.before,
        this.policy.manifestEdits,
        resources,
        this.contributions,
        this.references,
        this.automatic ? this.collectorOutputs : undefined,
        collections,
        this.rust && !this.portableEdits ? undefined : observedGraph(manifest, this.output, config.files)
      );
    }
    if (this.rust && this.policy.manifestLabels) {
      record.labels = await observeLabels(
        this.state + ".labels",
        this.context,
        this.before,
        this.policy.manifestLabels,
        this.output,
        resources,
        !!this.reloadManifests,
        this.previous?.labels
      );
    }
    if (!this.rust) await this.saveRecord(record);
    this.full = record;
    return record;
  }

  private async saveRecord(record: PublicationRecord) {
    await mkdir(dirname(this.state), { recursive: true });
    const tmp = this.state + "." + randomUUID();
    try {
      await writeFile(tmp, serializePublication(record), { flag: "wx" });
      await rename(tmp, this.state);
    } finally {
      await rm(tmp, { force: true });
    }
  }
}
