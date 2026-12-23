import { RemoteBuild, type RemoteOptions } from "../remote-cache/build.ts";
import { discoverEngine } from "../util/discover-engine.ts";
import { automaticPublication } from "../util/automatic-publication.ts";
import { loadResourceSearchRecords } from "../util/resource-search-records.ts";
import { emitSearch } from "./build-steps/7-emit-search.ts";
import { collectionItemOrder } from "../finalize/collection-item-order.ts";
import { collectionThumbnail } from "../finalize/collection-thumbnail.ts";
import { featuredPartOf } from "../finalize/featured-part-of.ts";
import { finalizeCollections } from "./build-steps/6-finalize-collections.ts";
import { EXTRACTION_CACHE_COMMIT } from "../util/extraction-cache.ts";
import { isSafeOutputPath } from "../output-validation.ts";
import fs from "node:fs";
import { LocalBuildCache } from "../util/local-build-cache.ts";
import { createHash } from "node:crypto";
import { watch as watchFs } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { cwd, env } from "node:process";
import type { Command } from "commander";
import PQueue from "p-queue";
import packageJson from "../../package.json";
import { canvasThumbnail } from "../enrich/canvas-thumbnail.ts";
import { filesRewrite } from "../enrich/files-rewrite.ts";
import { homepageProperty } from "../enrich/homepage-property";
// import { manifestSqlite } from "../enrich/manifest-sqlite.ts";
import { enrichTopicThumbnails } from "../enrich/topic-thumbnails.ts";
import { translateMetadata } from "../enrich/translate-metadata.ts";
import { enrichTypesense } from "../enrich/typesense-index.ts";
import { typesensePlaintext } from "../enrich/typesense-plaintext.ts";
import { extractCanvasDims } from "../extract/extract-canvas-dims.ts";
import { extractCollectionThumbnail } from "../extract/extract-collection-thumbnail.ts";
import { extractFilesList } from "../extract/extract-files-list.ts";
import { extractFolderCollections } from "../extract/extract-folder-collections.ts";
import { extractLabelString } from "../extract/extract-label-string";
import { extractMetadataAnalysis } from "../extract/extract-metadata-analysis.ts";
import { extractPartOfCollection } from "../extract/extract-part-of-collection.ts";
import { extractPlaintext } from "../extract/extract-plaintext.ts";
import { extractRemoteSource } from "../extract/extract-remote-source.ts";
import { extractRuntimeHints } from "../extract/extract-runtime-hints.ts";
import { extractSearchRecord } from "../extract/extract-search-record.ts";
import { extractSlugSource } from "../extract/extract-slug-source";
import { extractThumbnail } from "../extract/extract-thumbnail.ts";
import { extractTopics } from "../extract/extract-topics.ts";
import { flatManifests } from "../rewrite/flat-manifests.ts";
import { IIIFJSONStore } from "../stores/iiif-json";
import { IIIFRemoteStore } from "../stores/iiif-remote";
import { IIIFMemoryStore } from "../stores/iiif-memory.ts";
import {
  BUILD_STEP_ORDER,
  type BuildProgressCallbacks,
  type BuildStepId,
  type HssBuildEvent,
} from "../util/build-progress.ts";
import type { Enrichment } from "../util/enrich.ts";
import type { Extraction } from "../util/extract.ts";
import { FileHandler } from "../util/file-handler.ts";
import { Publication, type PublicationPolicy } from "../util/publication.ts";
import { RustEngine } from "../util/rust-engine.ts";
import { type BuildBuiltIns, getBuildConfig, getExternalCacheDirectory } from "../util/get-build-config.ts";
import { acquireCacheLock } from "../util/cache-lock.ts";
import type { BuildConcurrencyConfig, IIIFRC, ResolvedConfigSource } from "../util/get-config.ts";
import type { Linker } from "../util/linker.ts";
import type { Rewrite } from "../util/rewrite.ts";
import type { Tracer } from "../util/tracer.ts";
import {
  OUTPUT_CONTRACT_VERSION,
  OUTPUT_FORMAT_VERSION,
  type BuildManifest,
  type OutputFile,
} from "../output-contract.ts";
import { BUILD_RESULT_VERSION, type BuildEntrypoints, type HssBuildResult } from "../output-contract.ts";
import { createResourceOutputDescriptors } from "../util/resource-output-descriptors.ts";
import { warmRemoteStores } from "./build-steps/-1-warm-remote.ts";
import { parseStores } from "./build-steps/0-parse-stores.ts";
import { link } from "./build-steps/1-link.ts";
import { loadStores } from "./build-steps/1-load-stores.ts";
import { extract } from "./build-steps/2-extract.ts";
import { enrich } from "./build-steps/3-enrich.ts";
import { emit } from "./build-steps/4-emit.ts";
import { indices } from "./build-steps/5-indices.ts";
import { generate } from "./generate.ts";
import { validateCommand } from "./validate.ts";

export type BuildOptions = {
  cwd?: string;
  config?: string;
  cache?: boolean;
  /** Programmatic external cache root. HSS owns the versioned layout below this directory. */
  cacheRoot?: string;
  /** Absolute path to a trusted, experimental hss-engine executable. */
  rustEngine?: string;
  networkCache?: boolean;
  extractionCache?: boolean;
  exact?: string;
  watch?: boolean;
  debug?: boolean;
  scripts?: string;
  generate?: boolean;
  stores?: string[];
  dev?: boolean;
  validate?: boolean;
  extract?: boolean;
  enrich?: boolean;
  emit?: boolean;
  skipFirstBuild?: boolean;
  client?: boolean;
  html?: boolean;
  python?: boolean;
  topics?: boolean;
  out?: string;
  ui?: boolean;
  remoteRecords?: boolean;
  prefetch?: boolean;
  concurrency?: BuildConcurrencyConfig;

  // Programmatic only
  onBuild?: () => void | Promise<void>;
};

const defaultCacheDir = ".iiif/cache";
const defaultBuildDir = ".iiif/build";
const devCache = ".iiif/dev/cache";
const devBuild = ".iiif/dev/build";
const topicFolder = "content/topics";

const defaultRun = [
  extractRuntimeHints.id,
  extractRemoteSource.id,
  extractSearchRecord.id,
  extractLabelString.id,
  extractSlugSource.id,
  homepageProperty.id,
  extractMetadataAnalysis.id,
  extractFolderCollections.id,
  extractFilesList.id,
  extractCollectionThumbnail.id,
  filesRewrite.id,
  collectionItemOrder.id,
  collectionThumbnail.id,
];

const buildInRewrites: Rewrite[] = [
  //
  flatManifests,
];

const builtInExtractions: Extraction[] = [
  extractLabelString,
  extractSlugSource,
  extractCanvasDims,
  extractThumbnail,
  extractCollectionThumbnail,
  extractTopics,
  extractMetadataAnalysis,
  extractRuntimeHints,
  extractRemoteSource,
  extractFolderCollections,
  extractPlaintext,
  extractFilesList,
  // This is really slow, so we don't run it by default.
  extractPartOfCollection,
  extractSearchRecord,
];
const buildInEnrichments: Enrichment[] = [
  homepageProperty,
  canvasThumbnail,
  translateMetadata,
  // manifestSqlite,
  enrichTypesense,
  typesensePlaintext,
  filesRewrite,
  enrichTopicThumbnails,
  // pdiiif
];
const builtInLinkers: Linker[] = [];

const builtInEnrichmentsMap = {
  [homepageProperty.id]: homepageProperty,
  [canvasThumbnail.id]: canvasThumbnail,
  [translateMetadata.id]: translateMetadata,
  [filesRewrite.id]: filesRewrite,
  [enrichTopicThumbnails.id]: enrichTopicThumbnails,
  // [pdiiif.id]: pdiiif,
};

const builtInExtractionsMap = {
  [extractLabelString.id]: extractLabelString,
  [extractSlugSource.id]: extractSlugSource,
  [extractCanvasDims.id]: extractCanvasDims,
};

const storeTypes = {
  "iiif-json": IIIFJSONStore,
  "iiif-remote": IIIFRemoteStore,
  "iiif-memory": IIIFMemoryStore,
};

export const defaultBuiltIns: BuildBuiltIns = {
  defaultRun,
  rewrites: buildInRewrites,
  extractions: builtInExtractions,
  enrichments: buildInEnrichments,
  collectionFinalizers: [collectionItemOrder, collectionThumbnail, featuredPartOf],
  linkers: builtInLinkers,
  defaultCacheDir,
  defaultBuildDir,
  devCache,
  devBuild,
  topicFolder,
  storeTypes,
  env: {
    DEV_SERVER: env.DEV_SERVER,
    get SERVER_URL() {
      return env.SERVER_URL;
    },
  },
};

const BUILD_PHASE_LABELS: Record<BuildStepId, string> = {
  "warm-remote": "Warming remote cache",
  "parse-stores": "Parsing stores",
  "load-stores": "Loading resources",
  "link-resources": "Linking resources",
  "extract-resources": "Extracting resources",
  "enrich-resources": "Enriching resources",
  "emit-files": "Emitting files",
  "build-indices": "Building indices",
  "finalize-collections": "Finalizing collections",
  "emit-search": "Emitting search records",
  "save-files": "Saving files",
};

function canReuse(options: BuildOptions) {
  return !(
    options.dev ||
    options.watch ||
    options.stores?.length ||
    options.exact ||
    options.cacheRoot ||
    options.cache === false ||
    options.emit === false ||
    options.onBuild ||
    options.validate
  );
}

export async function buildCommand(
  { reuseInputs, incremental, ...options }: BuildOptions & { reuseInputs?: string; incremental?: boolean },
  command?: Command,
  remote?: RemoteOptions
) {
  if (incremental !== undefined && reuseInputs !== undefined) {
    throw new Error("Choose --incremental, --no-incremental or --reuse-inputs");
  }
  const automatic =
    canReuse(options) &&
    !options.debug &&
    !options.topics &&
    options.networkCache !== false &&
    options.extractionCache !== false &&
    options.extract !== false &&
    options.enrich !== false;
  if (reuseInputs !== undefined || (incremental ?? automatic)) {
    const policy =
      reuseInputs === undefined
        ? undefined
        : JSON.parse(await fs.promises.readFile(resolve(options.cwd || cwd(), reuseInputs), "utf8"));
    const started = Date.now();
    const report = await buildIfChanged({ ...options, ui: true }, policy, automatic && !policy ? remote : undefined);
    console.log(
      report.reason === "remote-hit"
        ? "Restored cached publication"
        : report.reused
          ? "Reused unchanged publication"
          : "Built site (" + report.reason + ")"
    );
    console.log(`Done in ${Date.now() - started}ms`);
    return;
  }
  if (options.rustEngine !== undefined && options.watch) throw new Error("Rust builds do not support watch mode");
  if (options.validate) {
    await validateCommand({ config: options.config });
  }

  const startTime = Date.now();
  const initial = await build({
    ui: true,
    ...options,
    watch: false,
  });
  console.log("");
  console.log(`Done in ${Date.now() - startTime}ms`);

  if (!options.watch) {
    return;
  }

  const workingDirectory = options.cwd || cwd();
  const watchTargets = new Map<string, { path: string; recursive: boolean }>();
  const addWatchTarget = (path: string, recursive: boolean) => {
    const absolutePath = isAbsolute(path) ? path : resolve(workingDirectory, path);
    const key = `${absolutePath}:${recursive ? "recursive" : "file"}`;
    watchTargets.set(key, { path: absolutePath, recursive });
  };

  for (const store of Object.values(initial.buildConfig.config.stores || {})) {
    if (store.type === "iiif-json" && store.path) {
      addWatchTarget(store.path, true);
    }
  }
  for (const watchPath of initial.buildConfig.configWatchPaths || []) {
    addWatchTarget(watchPath.path, watchPath.recursive);
  }
  for (const watchedResourcePath of initial.parsed.filesToWatch || []) {
    addWatchTarget(watchedResourcePath, false);
  }

  const ac = new AbortController();
  let watchCount = 0;
  let isBuilding = false;
  let hasPendingBuild = false;
  let isStopping = false;

  const runBuild = async (source: string) => {
    if (isStopping) {
      return;
    }
    if (isBuilding) {
      hasPendingBuild = true;
      return;
    }

    isBuilding = true;
    let reason = source;

    while (true) {
      const rebuildStart = Date.now();
      console.log(`\nRebuilding (${reason})...`);
      try {
        await build({
          ui: true,
          ...options,
          watch: false,
        });
        console.log(`Done in ${Date.now() - rebuildStart}ms`);
      } catch (error) {
        console.error(error);
      }

      if (!hasPendingBuild || isStopping) {
        hasPendingBuild = false;
        break;
      }
      hasPendingBuild = false;
      reason = "queued changes";
    }

    isBuilding = false;
  };

  for (const target of watchTargets.values()) {
    if (!fs.existsSync(target.path)) {
      continue;
    }

    const watcher = watchFs(target.path, {
      signal: ac.signal,
      recursive: target.recursive,
    });
    watchCount++;

    (async () => {
      try {
        for await (const event of watcher) {
          const changed = event.filename ? `${target.path}/${event.filename}` : target.path;
          await runBuild(changed);
        }
      } catch (error) {
        if ((error as Error).name !== "AbortError") {
          console.error(`Watch error for ${target.path}:`, error);
        }
      }
    })();
  }

  if (watchCount === 0) {
    console.log("No watchable paths were found.");
    return;
  }

  console.log(`Watching ${watchCount} paths (Ctrl+C to stop).`);

  await new Promise<void>((resolveStop) => {
    const stopWatching = () => {
      if (isStopping) {
        return;
      }
      isStopping = true;
      ac.abort();
      process.off("SIGINT", stopWatching);
      process.off("SIGTERM", stopWatching);
      resolveStop();
    };

    process.on("SIGINT", stopWatching);
    process.on("SIGTERM", stopWatching);
  });
}

export interface BuildContext {
  fileHandler?: FileHandler;
  pathCache?: { allPaths: Record<string, string> };
  storeRequestCaches?: Record<string, any>;
  tracer?: Tracer;
  customConfig?: IIIFRC;
  customConfigSource?: Omit<ResolvedConfigSource, "config">;
  progress?: BuildProgressCallbacks;
  onEvent?: (event: HssBuildEvent) => void | Promise<void>;
  fetch?: typeof globalThis.fetch;
}

export async function build(options: BuildOptions, builtIns = defaultBuiltIns, context: BuildContext = {}) {
  await context.onEvent?.({ type: "build-started", at: new Date().toISOString() });
  try {
    const output = await buildWithExternalCacheFallback(options, builtIns, context);
    await context.onEvent?.({ type: "build-completed", result: output.result, at: new Date().toISOString() });
    return output;
  } catch (error) {
    const buildError = error instanceof Error ? error : new Error(String(error));
    try {
      await context.onEvent?.({
        type: "build-failed",
        error: { name: buildError.name, message: buildError.message },
        at: new Date().toISOString(),
      });
    } catch {
      // Reporting failures must not replace the build failure.
    }
    throw error;
  }
}

export async function previewCache(options: BuildOptions, remote: RemoteOptions) {
  if (!canReuse(options)) throw Error("Preview requires a full cached publication");
  const root = resolve(options.cwd || cwd()),
    cache = resolve(root, defaultCacheDir),
    output = resolve(root, options.out || defaultBuildDir);
  const release = await acquireCacheLock(cache);
  let engine: RustEngine | undefined;
  try {
    const binary = options.rustEngine ?? discoverEngine();
    if (binary) {
      engine = new RustEngine(binary, cache, output);
      if (!(await engine.start(options.rustEngine === undefined))) {
        await engine.close();
        engine = undefined;
      }
    }
    const publication = new Publication(
      options,
      automaticPublication(root, cache, output, !!engine),
      cache,
      output,
      engine,
      defaultBuiltIns,
      true
    );
    return await new RemoteBuild(remote, root, cache, output, options, publication, engine).preview();
  } finally {
    try {
      await engine?.close();
    } finally {
      await release();
    }
  }
}

export async function seedCache(options: BuildOptions, remote: RemoteOptions) {
  if ((await remote.client.status()).scope !== "write") throw Error("Cache seed needs write access");
  for (let i = 0; i < 3; i++) {
    let outcome = "";
    const result = await buildIfChanged(options, undefined, {
      ...remote,
      seed: true,
      report(message) {
        outcome = message;
        remote.report?.(message);
      },
    });
    if (outcome === "published" || outcome === "already published") return;
    if (outcome !== "unconfirmed output" || result.reused)
      throw Error("Cannot seed cache (" + (outcome || result.reason) + ")");
  }
  throw Error("Cache seed could not confirm stable full output");
}

/** Publish a deterministic site. Omit the policy to discover local inputs.
 * Hits return the public result only,
 * without fabricating in-memory Vault objects or replaying JS callbacks. */
export async function buildIfChanged(options: BuildOptions, policy?: PublicationPolicy, remote?: RemoteOptions) {
  if (!canReuse(options)) {
    throw new Error("Publication reuse requires a full local cached build without callbacks or validation");
  }
  const root = resolve(options.cwd || cwd());
  const cache = resolve(root, defaultCacheDir);
  const output = resolve(root, options.out || defaultBuildDir);
  const binary = options.rustEngine ?? (policy === undefined ? discoverEngine() : undefined);
  let engine: RustEngine | undefined;
  let hosted: RemoteBuild | undefined;
  let release;
  try {
    release = await acquireCacheLock(cache);
    if (binary !== undefined) {
      engine = new RustEngine(binary, cache, output);
      if (!(await engine.start(options.rustEngine === undefined))) {
        await engine.close();
        engine = undefined;
        console.warn("Native HSS helper unavailable, using Node");
      }
    }
    const publication = new Publication(
      options,
      policy === undefined ? automaticPublication(root, cache, output, !!engine) : policy,
      cache,
      output,
      engine,
      defaultBuiltIns,
      policy === undefined
    );
    const previous = await publication.lookup();
    const report = () => ({
      reason: publication.reason,
      scanMs: publication.scanMs,
      inputFiles: publication.inputFiles,
    });
    if (remote?.client.enabled && !policy && (!previous || remote.seed)) {
      hosted = new RemoteBuild(remote, root, cache, output, options, publication, engine);
      const restored = await hosted.lookup();
      if (restored && hosted.edited)
        return {
          result: restored,
          reused: false as const,
          incremental: true as const,
          graph: publication.patch,
          ...report(),
          reason: "remote-edit",
        };
      if (restored) return { result: restored, reused: true as const, ...report(), reason: "remote-hit" };
      if (previous && remote.seed && publication.publishable) await hosted.prepare();
    }
    if (previous && publication.incremental) {
      return {
        result: previous,
        reused: false as const,
        incremental: true as const,
        graph: publication.patch,
        ...report(),
      };
    }
    if (previous) return { result: previous, reused: true as const, ...report() };
    const run = (fetch?: typeof globalThis.fetch) =>
      buildInternal({ ...options, cache: true }, defaultBuiltIns, { fetch }, engine, publication);
    const full = hosted ? await hosted.run(run) : await run();
    if (full.result.status === "complete") await hosted?.prepare();
    return {
      result: full.result,
      reused: false as const,
      ...report(),
      timings: full.timings,
      writes: full.buildConfig.files.writeStats,
      reusedCopies: full.buildConfig.files.reusedCopies,
      graph: full.rustGraph,
    };
  } finally {
    try {
      await engine?.close();
    } finally {
      await release?.();
      await hosted?.finish();
    }
  }
}

async function buildWithExternalCacheFallback(options: BuildOptions, builtIns: BuildBuiltIns, context: BuildContext) {
  if (options.rustEngine !== undefined) {
    if (
      options.cache === false ||
      options.dev ||
      options.watch ||
      options.exact ||
      options.stores?.length ||
      options.cacheRoot ||
      context.fileHandler ||
      options.emit === false
    ) {
      throw new Error("Rust requires a full local build with caching and the default filesystem");
    }
    const root = options.cwd || cwd();
    const engine = new RustEngine(
      options.rustEngine,
      resolve(root, builtIns.defaultCacheDir),
      resolve(root, options.out || builtIns.defaultBuildDir)
    );
    try {
      await engine.start();
      return await buildInternal({ ...options, cache: true }, builtIns, context, engine);
    } finally {
      await engine.close();
    }
  }
  if (!options.cacheRoot) {
    return buildInternal(options, builtIns, context);
  }
  const cacheDirectory = resolve(
    options.cwd || cwd(),
    getExternalCacheDirectory(options.cacheRoot, Boolean(options.dev))
  );
  let release: () => Promise<void>;
  try {
    release = await acquireCacheLock(cacheDirectory);
  } catch (error) {
    if (!isExternalCacheIoFailure(error, cacheDirectory)) {
      throw error;
    }
    await reportCacheFallback(context, error);
    return buildInternal({ ...options, cacheRoot: undefined, cache: false, networkCache: false }, builtIns, context);
  }
  try {
    return await buildInternal(options, builtIns, context);
  } catch (error) {
    if (!isExternalCacheIoFailure(error, cacheDirectory)) {
      throw error;
    }
    await reportCacheFallback(context, error);
    return buildInternal({ ...options, cacheRoot: undefined, cache: false, networkCache: false }, builtIns, context);
  } finally {
    try {
      await release();
    } catch (error) {
      await context.onEvent?.({
        type: "diagnostic",
        level: "warning",
        code: "CACHE_LOCK_RELEASE_FAILED",
        message: `External cache lock cleanup failed: ${(error as Error).message}`,
        at: new Date().toISOString(),
      });
    }
  }
}

const CACHE_IO_ERROR_CODES = new Set([
  "EACCES",
  "EPERM",
  "EROFS",
  "ENOSPC",
  "EDQUOT",
  "EIO",
  "EMFILE",
  "ENFILE",
  "ELOCKED",
]);

function isExternalCacheIoFailure(error: unknown, cacheDirectory: string) {
  let current: any = error;
  while (current) {
    if (CACHE_IO_ERROR_CODES.has(String(current.code || ""))) {
      const errorPath = current.path ? resolve(String(current.path)) : null;
      return !errorPath || errorPath === cacheDirectory || errorPath.startsWith(`${cacheDirectory}${sep}`);
    }
    current = current.cause;
  }
  return false;
}

async function reportCacheFallback(context: BuildContext, error: unknown) {
  await context.onEvent?.({
    type: "diagnostic",
    level: "warning",
    code: "CACHE_FALLBACK",
    message: `External cache unavailable; retrying without cache: ${(error as Error).message}`,
    at: new Date().toISOString(),
  });
}

async function buildInternal(
  options: BuildOptions,
  builtIns: BuildBuiltIns = defaultBuiltIns,
  {
    fileHandler = new FileHandler(fs, options.cwd || cwd(), true),
    pathCache = { allPaths: {} },
    storeRequestCaches,
    tracer,
    customConfig,
    customConfigSource,
    progress,
    onEvent,
    fetch,
  }: BuildContext = {},
  rust?: RustEngine,
  publication?: Publication
) {
  const buildConfig = await getBuildConfig(
    {
      extract: true,
      enrich: true,
      dev: false,
      emit: true,
      remoteRecords: false,
      prefetch: true,
      networkCache: true,
      ...options,
    },
    {
      ...builtIns,
      fileHandler,
      tracer,
      customConfig,
      customConfigSource,
      fetch,
    }
  );

  publication?.configure(buildConfig);
  if (rust) buildConfig.fileTypeCache.useRust(rust);
  let discoveredResources = 0;
  let processedResources = 0;
  const progressCallbacks: BuildProgressCallbacks = {
    onPhase: (details) => progress?.onPhase?.(details),
    async onResourcesDiscovered(details) {
      discoveredResources = Math.max(discoveredResources, details.total);
      await progress?.onResourcesDiscovered?.(details);
      await onEvent?.({ type: "resources-discovered", ...details, at: new Date().toISOString() });
    },
    async onResourceProcessed(details) {
      processedResources += 1;
      await progress?.onResourceProcessed?.(details);
      await onEvent?.({
        type: "resource-progress",
        processed: processedResources,
        total: discoveredResources,
        ...details,
        at: new Date().toISOString(),
      });
    },
    onFetch: (event) => progress?.onFetch?.(event),
    async onMessage(message) {
      await progress?.onMessage?.(message);
      await onEvent?.({ type: "diagnostic", level: "info", message, at: new Date().toISOString() });
    },
  };

  if (buildConfig.options.generate) {
    await generate(
      { ...buildConfig.options, scripts: buildConfig.resolvedScriptsPath, fetch: buildConfig.fetch },
      buildConfig.config
    );
  }

  const { time } = buildConfig;
  const timings: Record<string, number> = {};
  fileHandler.localCache = undefined;
  buildConfig.files.clearProducerClaims();
  buildConfig.files.writtenFiles.clear();
  buildConfig.files.writtenHashes.clear();
  buildConfig.files.reusedCopies = 0;

  await buildConfig.files.mkdir(buildConfig.cacheDir);
  // Collectors may write public metadata before enrichment setup runs.
  await buildConfig.files.mkdir(join(buildConfig.filesDir, "meta"));
  const isPartialBuild = Boolean(buildConfig.options.exact || buildConfig.options.stores?.length);
  let previousOutput: string[] = [];
  if (buildConfig.options.dev && buildConfig.options.emit && !isPartialBuild) {
    try {
      const previous = JSON.parse(
        await buildConfig.files.fs.promises.readFile(
          buildConfig.files.resolve(join(buildConfig.buildDir, "meta/build.json")),
          "utf8"
        )
      );
      previousOutput = (previous.files || []).map((file: OutputFile) => file.path).filter(isSafeOutputPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (buildConfig.options.emit && !buildConfig.options.dev && !isPartialBuild) {
    const output = fileHandler.resolve(buildConfig.buildDir);
    const cache = fileHandler.resolve(buildConfig.cacheDir);
    if (
      buildConfig.options.cache &&
      !buildConfig.options.cacheRoot &&
      fileHandler.fs === fs &&
      !fileHandler.readSnapshot &&
      !fileHandler.savedFiles &&
      cache !== output &&
      !cache.startsWith(output + sep) &&
      !output.startsWith(cache + sep)
    ) {
      fileHandler.localCache = new LocalBuildCache(cache, output);
    }
    const prepareStarted = performance.now();
    if (!(await fileHandler.localCache?.prepare())) await buildConfig.files.remove(buildConfig.buildDir);
    timings["local-cache-prepare"] = performance.now() - prepareStarted;
  }
  if (buildConfig.options.emit) await buildConfig.files.mkdir(buildConfig.buildDir);
  if (isPartialBuild && buildConfig.options.emit) {
    await buildConfig.files.remove(join(buildConfig.buildDir, "meta", "build.json"));
  }
  await buildConfig.files.mkdir(buildConfig.requestCacheDir);

  const parseState = { storeRequestCaches: storeRequestCaches || {} };

  const enterPhase = async (id: BuildStepId) => {
    const details = {
      id,
      label: BUILD_PHASE_LABELS[id],
      index: BUILD_STEP_ORDER.indexOf(id) + 1,
      total: BUILD_STEP_ORDER.length,
    };
    await progressCallbacks.onPhase?.(details);
    await onEvent?.({
      type: "phase-started",
      phase: id,
      label: details.label,
      index: details.index,
      total: details.total,
      at: new Date().toISOString(),
    });
    return Date.now();
  };
  const runPhase = async <T>(id: BuildStepId, label: string, task: () => Promise<T>) => {
    const startedAt = await enterPhase(id);
    const result = await time(label, task());
    timings[id] = Date.now() - startedAt;
    await onEvent?.({
      type: "phase-completed",
      phase: id,
      durationMs: Date.now() - startedAt,
      at: new Date().toISOString(),
    });
    return result;
  };

  const useNetworkCache = buildConfig.options.networkCache ?? true;
  if (buildConfig.network.prefetch && useNetworkCache) {
    await runPhase("warm-remote", "Warmed remote request cache", () =>
      warmRemoteStores(buildConfig, parseState, progressCallbacks)
    );
  } else {
    await progressCallbacks.onMessage?.("Skipping remote cache warmup");
  }

  // Parse stores.
  const parsed = await runPhase("parse-stores", "Parsed stores", () =>
    parseStores(buildConfig, parseState, undefined, progressCallbacks)
  );

  const loadTargetTotal = Object.values(parsed.storeResources).reduce((total, resources) => {
    if (!buildConfig.options.exact) {
      return total + resources.length;
    }
    return (
      total +
      resources.filter(
        (resource) => resource.slug === buildConfig.options.exact || resource.path === buildConfig.options.exact
      ).length
    );
  }, 0);
  await progressCallbacks.onResourcesDiscovered?.({ total: loadTargetTotal });

  // Load stores.
  const stores = await runPhase("load-stores", "Loaded stores", () =>
    loadStores(parsed, buildConfig, undefined, progressCallbacks, publication?.reloadManifests)
  );

  pathCache.allPaths = { ...stores.allPaths };

  const linked = await runPhase("link-resources", "Linking resources", () => link(stores, buildConfig));

  // Extract.
  const extractions = await runPhase("extract-resources", "Extracting resources", () =>
    extract(stores, buildConfig, progressCallbacks, publication?.captureCollectors, publication?.observeCollector)
  );

  const enrichments = await runPhase("enrich-resources", "Enriching resources", () =>
    enrich(stores, buildConfig, progressCallbacks)
  );

  const emitted = await runPhase("emit-files", "Emitting files", () =>
    emit(stores, buildConfig, {
      canvasSearchIndex: enrichments.canvasSearchIndex,
      observeReference: publication?.observeReference,
    })
  );

  await runPhase("build-indices", "Building indices", () =>
    indices(
      {
        allResources: stores.allResources,
        editable: stores.editable,
        overrides: stores.overrides,
        collections: extractions.collections,
        manifestCollection: emitted.manifestCollection,
        storeCollections: emitted.storeCollections,
        indexCollection: emitted.indexCollection,
        collectionItems: emitted.collectionItems,
        allIndices: enrichments.allIndices,
        siteMap: emitted.siteMap,
      },
      buildConfig
    )
  );

  const resourceSearchRecords = await loadResourceSearchRecords(
    stores.allResources,
    buildConfig,
    enrichments.resourceSearchRecords
  );
  const searchRecords = new Map(
    [...resourceSearchRecords].flatMap(([slug, entry]) =>
      entry.search.record ? [[slug, entry.search.record] as const] : []
    )
  );
  await runPhase("finalize-collections", "Finalizing collections", () =>
    finalizeCollections(emitted, stores.allResources, buildConfig, searchRecords)
  );
  await runPhase("emit-search", "Emitting search records", () =>
    emitSearch(resourceSearchRecords, enrichments.searchIndexes, enrichments.allIndices, buildConfig)
  );

  await buildConfig.fileTypeCache.save();

  let manifest: BuildManifest | undefined;
  let outputRoot: string | undefined;
  const saveStartedAt = await enterPhase("save-files");
  const { failedToWrite, timings: saveTimings } = await fileHandler.saveAll(false, buildConfig.concurrency.write);
  Object.assign(timings, saveTimings);
  if (failedToWrite.length) {
    const details = failedToWrite
      .slice(0, 5)
      .map(({ filePath, err }) => `${filePath}: ${err instanceof Error ? err.message : String(err)}`)
      .join("\n");
    const cause = failedToWrite[0].err;
    throw Object.assign(new Error(`Failed to write ${failedToWrite.length} output file(s):\n${details}`, { cause }), {
      code: (cause as NodeJS.ErrnoException)?.code,
      path: failedToWrite[0].filePath,
    });
  }

  if (buildConfig.options.emit) {
    const inventoryStarted = performance.now();
    fileHandler.localCache?.prune(fileHandler.writtenFiles);
    const resolvedOutputRoot = buildConfig.files.resolve(buildConfig.buildDir);
    for (const path of previousOutput) {
      const absolute = join(resolvedOutputRoot, path);
      if (!buildConfig.files.writtenFiles.has(absolute)) await buildConfig.files.remove(absolute);
    }
    outputRoot = resolvedOutputRoot;
    const inventory: OutputFile[] = rust ? await rust.inventory(fileHandler) : [];
    const inventoryQueue = new PQueue({ concurrency: buildConfig.concurrency.write });
    const visit = async (directory: string) => {
      const entries = await buildConfig.files.fs.promises.readdir(directory, { withFileTypes: true });
      await Promise.all(
        entries.map(async (entry) => {
          const filePath = join(directory, entry.name);
          if (entry.isDirectory()) {
            await visit(filePath);
            return;
          }
          const outputPath = relative(resolvedOutputRoot, filePath).split("\\").join("/");
          if (outputPath === "meta/build.json" || outputPath === "meta/resource-descriptors.json") {
            return;
          }
          await inventoryQueue.add(async () => {
            // Generated bytes were already hashed by the writer. Copies and external
            // producers still need a read from the completed output.
            let digest = buildConfig.files.writtenHashes.get(filePath);
            if (!digest) {
              const data = await buildConfig.files.fs.promises.readFile(filePath);
              digest = { bytes: data.byteLength, sha256: createHash("sha256").update(data).digest("hex") };
            }
            inventory.push({ path: outputPath, ...digest });
          });
        })
      );
    };
    if (!rust) await visit(resolvedOutputRoot);
    timings["inventory"] = performance.now() - inventoryStarted;
    const descriptorsStarted = performance.now();
    if (buildConfig.config.output?.includeResourceDescriptors) {
      const message =
        "Resource descriptors are enabled; generating per-resource artifact metadata adds build time and output size.";
      if (!onEvent) console.warn(message);
      await onEvent?.({ type: "diagnostic", level: "warning", message, at: new Date().toISOString() });
      const resourceDescriptors = await createResourceOutputDescriptors(
        resolvedOutputRoot,
        stores.allResources,
        inventory,
        emitted.indexCollection
      );
      const descriptorJson = JSON.stringify(resourceDescriptors, null, 2);
      await buildConfig.files.writeFile(
        join(buildConfig.buildDir, "meta", "resource-descriptors.json"),
        descriptorJson
      );
      inventory.push({
        path: "meta/resource-descriptors.json",
        bytes: Buffer.byteLength(descriptorJson),
        sha256: createHash("sha256").update(descriptorJson).digest("hex"),
      });
    } else {
      // Remove stale opt-in output in dev and partial builds too.
      await buildConfig.files.remove(join(buildConfig.buildDir, "meta", "resource-descriptors.json"));
    }
    timings["descriptors"] = performance.now() - descriptorsStarted;
    inventory.sort((a, b) => a.path.localeCompare(b.path));
    const features = [
      inventory.some(({ path }) => path.startsWith("meta/search/")) && "search",
      inventory.some(({ path }) => path.includes("/canvases/index.json")) && "canvas-discovery",
      inventory.some(({ path }) => path === "topics/collection.json") && "topics",
      buildConfig.options.debug && "debug",
    ].filter(Boolean) as string[];
    const entrypointCandidates: Record<keyof BuildEntrypoints, string> = {
      rootCollection: "collection.json",
      manifestsCollection: "manifests/collection.json",
      collectionsCollection: "collections/collection.json",
      featuredCollection: "featured/collection.json",
      resources: "meta/resources.json",
      resourceDescriptors: "meta/resource-descriptors.json",
      sitemap: "meta/sitemap.json",
      indices: "meta/indices.json",
      facets: "meta/facets.json",
      canvasSearch: "meta/canvas-search-index.json",
    };
    const inventoryPaths = new Set(inventory.map(({ path }) => path));
    const entrypoints = Object.fromEntries(
      Object.entries(entrypointCandidates).filter(([, path]) => inventoryPaths.has(path))
    ) as BuildEntrypoints;
    manifest = {
      formatVersion: OUTPUT_FORMAT_VERSION,
      contractVersion: OUTPUT_CONTRACT_VERSION,
      hssVersion: packageJson.version,
      mode: isPartialBuild ? "partial" : "full",
      canonicalBaseUrl: buildConfig.configUrl as string,
      completedAt: new Date().toISOString(),
      stores: [...buildConfig.stores].sort(),
      features,
      search: inventory.filter(({ path }) => path.endsWith(".mapping.json")).map(({ path }) => path),
      analysis: inventory.filter(({ path }) => /(^|\/)[^/]*analysis[^/]*\.json$/i.test(path)).map(({ path }) => path),
      entrypoints,
      resources: {
        manifests: emitted.indexCollection
          ? Object.values(emitted.indexCollection).filter((item: any) => item.type === "Manifest").length
          : 0,
        collections: emitted.indexCollection
          ? Object.values(emitted.indexCollection).filter((item: any) => item.type === "Collection").length
          : 0,
        canvases: Object.values(emitted.siteMap || {}).reduce(
          (total: number, entry: any) => total + (entry.canvases || 0),
          0
        ),
      },
      files: inventory,
    };
    await buildConfig.files.writeFile(
      join(buildConfig.buildDir, "meta", "build.json"),
      JSON.stringify(manifest, null, 2)
    );
  }
  const cacheStarted = performance.now();
  await fileHandler.localCache?.commit().catch((error) => buildConfig.log("Could not persist local cache", error));
  timings["local-cache-commit"] = performance.now() - cacheStarted;
  timings["save-files"] = Date.now() - saveStartedAt;
  await onEvent?.({
    type: "phase-completed",
    phase: "save-files",
    durationMs: Date.now() - saveStartedAt,
    at: new Date().toISOString(),
  });

  const result: HssBuildResult = manifest
    ? {
        resultVersion: BUILD_RESULT_VERSION,
        status: "complete",
        directory: outputRoot as string,
        manifestPath: "meta/build.json",
        manifest,
        diagnostics: { cache: buildConfig.options.cacheRoot || buildConfig.options.cache ? "enabled" : "disabled" },
      }
    : { resultVersion: BUILD_RESULT_VERSION, status: "not-emitted" };

  if (manifest && !isPartialBuild && Object.keys(extractions.cacheStats || {}).length) {
    // Entries saved by a failed output build must not become reusable cache hits.
    await buildConfig.files.writeFile(
      join(buildConfig.cacheDir, EXTRACTION_CACHE_COMMIT),
      buildConfig.extractionCacheGeneration
    );
  }

  const action =
    publication && manifest
      ? await publication
          .observe(manifest, buildConfig, stores.allResources, extractions.collections)
          .catch((error) => {
            console.warn("Could not record HSS publication", error);
            return undefined;
          })
      : undefined;
  let rustGraph;
  if (rust && manifest) {
    const started = performance.now();
    // Publication has already succeeded. Graph errors leave an unusable
    // marker and must never cause a second execution of user hooks.
    rustGraph = await rust.commit(manifest, fileHandler, action).catch((error) => {
      console.warn("Could not commit HSS Rust graph", error);
    });
    timings["rust-graph"] = performance.now() - started;
  }

  return {
    ...(rustGraph ? { rustGraph } : {}),
    result,
    timings,
    emitted,
    enrichments,
    linked,
    extractions,
    stores,
    parsed,
    buildConfig,
  };
}

export type BuildConfig = Awaited<ReturnType<typeof getBuildConfig>>;
