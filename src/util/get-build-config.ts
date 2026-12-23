import { isSafeOutputPath } from "../output-validation.ts";
import type { CollectionFinalizer, CollectionOrder } from "./finalize-collection.ts";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { join } from "node:path";
import { cwd as nodeCwd } from "node:process";
// @ts-ignore
import { ImageServiceLoader } from "@atlas-viewer/iiif-image-api";
import chalk from "chalk";
import packageJson from "../../package.json";
import { OUTPUT_FORMAT_VERSION } from "../output-contract.ts";
import { combineSearchConfigs } from "./combine-search-configs";
import type { Enrichment } from "./enrich";
import type { Extraction, SearchExtractionConfig } from "./extract";
import { FileHandler } from "./file-handler";
import { createFiletypeCache } from "./file-type-cache";
import {
  type BuildConcurrencyConfig,
  type IIIFRC,
  type ResolvedConfigSource,
  getCustomConfigSource,
  resolveConfigSource,
} from "./get-config";
import { getNodeGlobals } from "./get-node-globals";
import type { Linker } from "./linker";
import { loadScripts } from "./load-scripts";
import { resolveNetworkConfig } from "./network";
import { resolveHostUrl } from "./resolve-host-url";
import type { Rewrite } from "./rewrite";
import { compileSlugConfig } from "./slug-engine";
import type { Store } from "./store";
import { createStoreRequestCache } from "./store-request-cache";
import { Tracer } from "./tracer";

export type BuildOptions = {
  cwd?: string;
  config?: string;
  cache?: boolean;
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

export interface QueueConcurrencySettings {
  load: number;
  link: number;
  extract: number;
  enrich: number;
  enrichCanvas: number;
  emit: number;
  emitCanvas: number;
  write: number;
}

function normalizeConcurrency(value: unknown, fallback: number) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(1, Math.floor(value));
}

export interface BuildBuiltIns {
  defaultRun: string[];
  rewrites: Rewrite[];
  extractions: Extraction[];
  enrichments: Enrichment[];
  collectionFinalizers?: CollectionFinalizer[];
  linkers: Linker[];

  defaultCacheDir: string;
  defaultBuildDir: string;
  devCache: string;
  devBuild: string;
  topicFolder: string;

  storeTypes: Record<string, Store<any>>;

  env?: {
    DEV_SERVER?: string;
    SERVER_URL?: string;
  };

  fileHandler?: FileHandler;
  tracer?: Tracer;
  customConfig?: IIIFRC;
  customConfigSource?: Omit<ResolvedConfigSource, "config">;
  fetch?: typeof globalThis.fetch;
}

export const CACHE_FORMAT_VERSION = 1;

export function getExternalCacheDirectory(cacheRoot: string, dev: boolean) {
  return join(
    cacheRoot,
    `cache-v${CACHE_FORMAT_VERSION}`,
    `output-v${OUTPUT_FORMAT_VERSION}`,
    `hss-${packageJson.version}`,
    dev ? "dev" : "build"
  );
}

export async function getBuildConfig(options: BuildOptions, builtIns: BuildBuiltIns) {
  const resolvedConfigSource = builtIns.customConfig
    ? ({
        ...getCustomConfigSource(builtIns.customConfig),
        ...(builtIns.customConfigSource || {}),
        config: builtIns.customConfig,
      } as ResolvedConfigSource)
    : await resolveConfigSource(options.config, options.cwd || nodeCwd());
  const config = resolvedConfigSource.config;
  const env = builtIns.env || {};
  const cwd = options.cwd || nodeCwd();
  const { devBuild, defaultBuildDir, defaultCacheDir, devCache, topicFolder } = builtIns;
  const runtimeParallelism =
    typeof os.availableParallelism === "function" ? os.availableParallelism() : Math.max(1, os.cpus().length || 1);
  const defaultCpuConcurrency = Math.max(1, Math.min(8, runtimeParallelism));
  const defaultIoConcurrency = Math.max(4, Math.min(24, runtimeParallelism * 2));
  const concurrencyConfig: BuildConcurrencyConfig = {
    ...(config.concurrency || {}),
    ...(options.concurrency || {}),
  };
  const cpuConcurrency = normalizeConcurrency(concurrencyConfig.cpu, defaultCpuConcurrency);
  const ioConcurrency = normalizeConcurrency(concurrencyConfig.io, defaultIoConcurrency);
  const localOnly = Object.values(config.stores || {}).every((store) => store.type === "iiif-json");
  const concurrency: QueueConcurrencySettings = {
    load: normalizeConcurrency(concurrencyConfig.load, Math.min(localOnly ? 12 : 4, ioConcurrency)),
    link: normalizeConcurrency(concurrencyConfig.link, cpuConcurrency),
    extract: normalizeConcurrency(concurrencyConfig.extract, cpuConcurrency),
    enrich: normalizeConcurrency(concurrencyConfig.enrich, cpuConcurrency),
    enrichCanvas: normalizeConcurrency(concurrencyConfig.enrichCanvas, ioConcurrency),
    emit: normalizeConcurrency(concurrencyConfig.emit, ioConcurrency),
    emitCanvas: normalizeConcurrency(concurrencyConfig.emitCanvas, ioConcurrency),
    write: normalizeConcurrency(concurrencyConfig.write, ioConcurrency),
  };
  const useNetworkCache = options.networkCache ?? true;
  const request = builtIns.fetch ?? globalThis.fetch;
  const network = resolveNetworkConfig(config.network, { prefetch: options.prefetch });

  const files = builtIns.fileHandler || new FileHandler(fs, cwd);

  const builtInScriptsConfig = config.builtInScripts;
  if (
    builtInScriptsConfig !== undefined &&
    typeof builtInScriptsConfig !== "boolean" &&
    (!Array.isArray(builtInScriptsConfig) || builtInScriptsConfig.some((id) => typeof id !== "string" || !id))
  ) {
    throw new Error("Invalid builtInScripts configuration: expected a boolean or list of built-in script IDs.");
  }
  const allowAllBuiltIns = builtInScriptsConfig === undefined || builtInScriptsConfig === true;
  const allowedBuiltInIds = Array.isArray(builtInScriptsConfig) ? new Set(builtInScriptsConfig) : null;
  if (allowedBuiltInIds) {
    const knownBuiltInIds = new Set(
      [
        ...builtIns.rewrites,
        ...builtIns.extractions,
        ...builtIns.enrichments,
        ...(builtIns.collectionFinalizers || []),
        ...builtIns.linkers,
      ].map((step) => step.id)
    );
    for (const id of allowedBuiltInIds) {
      if (!knownBuiltInIds.has(id)) {
        throw new Error(`Unknown built-in script "${id}" in builtInScripts.`);
      }
    }
  }

  const cacheDir = options.cacheRoot
    ? getExternalCacheDirectory(options.cacheRoot, Boolean(options.dev))
    : options.dev
      ? devCache
      : defaultCacheDir;
  const buildDir = options.dev ? devBuild : options.out || defaultBuildDir;
  const filesDir = join(cacheDir, "files");
  const reservedMetaPaths = new Set([
    "build.json", "resource-descriptors.json", "resources.json", "sitemap.json", "indices.json",
    "facets.json", "canvas-search-index.json", "editable.json", "overrides.json", "trace.json",
  ]);
  const managedMetaPaths = new Set<string>();
  const metaOutputPath = (path: string) => {
    if (!isSafeOutputPath(path) || reservedMetaPaths.has(path) || path === "search" || path.startsWith("search/")) {
      throw new Error(`Invalid managed metadata path: ${path}`);
    }
    if (managedMetaPaths.has(path)) throw new Error(`Output collision for managed metadata: meta/${path}`);
    managedMetaPaths.add(path);
    return join(buildDir, "meta", path);
  };
  const metaFiles = {
    async saveJson(path: string, data: object) {
      const output = metaOutputPath(path);
      if (options.emit) await files.saveJson(output, data, false, "managed metadata");
    },
    async writeFile(path: string, data: string | Buffer) {
      const output = metaOutputPath(path);
      if (options.emit) await files.saveBinary(output, Buffer.from(data), "managed metadata");
    },
  };

  const slugs = Object.fromEntries(
    Object.entries(config.slugs || {}).map(([key, value]) => {
      return [key, { info: value, compile: compileSlugConfig(value) }];
    })
  );

  const stores = Object.keys(config.stores).filter((s) => {
    if (!options.stores || options.stores.length === 0) return true;
    return options.stores.includes(s);
  });

  if (stores.length === 0) {
    if (options.stores && options.stores.length > 0) {
      throw new Error(`No stores found matching: ${options.stores.join(", ")}`);
    }
    throw new Error("No stores defined in config");
  }

  const defaultLogger = (...msg: any[]) => console.log(...msg);
  let internalLogger = defaultLogger;
  const log = (...args: any[]) => {
    options.debug && internalLogger(...args);
  };

  const setLogger = (logger: (...args: any[]) => void) => {
    internalLogger = logger;
  };

  const clearLogger = () => {
    internalLogger = defaultLogger;
  };

  const fileTypeCache = createFiletypeCache(files.resolve(join(cacheDir, "file-types.json")), options.cache !== false);

  const scriptsPath = options.scripts || resolvedConfigSource.defaultScriptsPath;
  const globals = getNodeGlobals(await loadScripts({ ...options, scripts: scriptsPath, cwd }, log));

  // Resolve IDs before selection and lifecycle setup, including store-only steps.
  const selectBuiltIns = <T extends { id: string }>(builtIn: T[]) => {
    if (allowAllBuiltIns) return builtIn;
    if (allowedBuiltInIds) return builtIn.filter((step) => allowedBuiltInIds.has(step.id));
    return [];
  };
  const mergeScripts = <T extends { id: string }>(builtIn: T[], custom: T[]) =>
    [...new Map([...selectBuiltIns(builtIn), ...custom].map((step) => [step.id, step])).values()];
  const allExtractions = mergeScripts(builtIns.extractions, globals.extractions);
  const allEnrichments = mergeScripts(builtIns.enrichments, globals.enrichments);
  const allCollectionFinalizers = mergeScripts(builtIns.collectionFinalizers || [], globals.collectionFinalizers);
  const allLinkers = mergeScripts(builtIns.linkers, globals.linkers);
  const allRewrites = mergeScripts(builtIns.rewrites, globals.rewrites);

  log("Available extractions:", allExtractions.map((e) => e.id).join(", "));
  log("Available enrichments:", allEnrichments.map((e) => e.id).join(", "));
  log("Available collection finalizers:", allCollectionFinalizers.map((e) => e.id).join(", "));
  log("Available linkers:", allLinkers.map((e) => e.id).join(", "));
  log("Available rewrites:", allRewrites.map((e) => e.id).join(", "));

  // We manually skip some.
  const toRun = new Set(
    config.run || (allowAllBuiltIns ? builtIns.defaultRun : allowedBuiltInIds ? Array.from(allowedBuiltInIds) : [])
  );
  // If topic extraction is configured, ensure the step runs even when omitted from `run`.
  if (config.config?.["extract-topics"]) {
    toRun.add("extract-topics");
  }
  // If topic thumbnail enrichment is configured, ensure the step runs.
  if (config.config?.["enrich-topic-thumbnails"]) {
    toRun.add("enrich-topic-thumbnails");
  }
  for (const extraction of allExtractions) {
    if (extraction.alwaysRun) {
      toRun.add(extraction.id);
    }
  }
  const selectScripts = <T extends { id: string }>(scripts: T[]) =>
    Array.from(toRun).flatMap((id) => scripts.filter((script) => script.id === id));
  const rewrites = selectScripts(allRewrites);
  const extractions = selectScripts(allExtractions);
  const enrichments = selectScripts(allEnrichments);
  const linkers = selectScripts(allLinkers);
  const collectionFinalizers = selectScripts(allCollectionFinalizers);
  const fullEmission = options.emit && !options.exact && !options.stores?.length;
  const lateCollectionOrdering = Boolean(fullEmission && collectionFinalizers.some((step) => step.id === "collection-item-order"));
  const lateCollectionThumbnails = Boolean(fullEmission && collectionFinalizers.some((step) => step.id === "collection-thumbnail"));
  // Store-only steps need lifecycle hooks too; unselected project scripts must not run setup/collect.
  const activeScriptIds = new Set([...toRun, ...stores.flatMap((store) => config.stores[store].run || [])]);
  const availableScripts = <T extends { id: string }>(scripts: T[]) =>
    scripts.filter((script) => activeScriptIds.has(script.id));

  const manifestRewrites = rewrites.filter((e) => e.types.includes("Manifest"));
  const collectionRewrites = rewrites.filter((e) => e.types.includes("Collection"));
  const manifestExtractions = extractions.filter((e) => e.types.includes("Manifest"));
  const collectionExtractions = extractions.filter((e) => e.types.includes("Collection"));
  const canvasExtractions = extractions.filter((e) => e.types.includes("Canvas"));

  const manifestEnrichment = enrichments.filter((e) => e.types.includes("Manifest"));
  const collectionEnrichment = enrichments.filter((e) => e.types.includes("Collection"));
  const canvasEnrichment = enrichments.filter((e) => e.types.includes("Canvas"));

  // Keep network request cache shared between dev and production builds.
  const requestCacheDir = options.cacheRoot ? join(cacheDir, "_requests") : join(defaultCacheDir, "_requests");
  const virtualCacheDir = join(cacheDir, "_virtual");

  const server = options.dev
    ? { url: resolveHostUrl((typeof config.server === "string" ? config.server : config.server?.url) || env.DEV_SERVER || "http://localhost:7111") }
    : config.server || env.SERVER_URL;

  const time = async <T>(label: string, promise: Promise<T>): Promise<T> => {
    const startTime = Date.now();
    const resp = await promise;
    log(chalk.blue(label) + chalk.grey(` (${Date.now() - startTime}ms)`));
    return resp;
  };

  const requestCache = createStoreRequestCache(
    "_thumbs",
    files.resolve(requestCacheDir),
    !useNetworkCache,
    undefined,
    network,
    undefined,
    request
  );
  const imageServiceLoader = new (class extends ImageServiceLoader {
    async fetch(input: RequestInfo, init?: RequestInit) {
      if (typeof input !== "string") return request(input, init);
      return Response.json(await requestCache.fetch(input, init));
    }
  })();

  const topicsDir = join(cwd, topicFolder);
  const configUrl = (
    typeof server === "string" ? resolveHostUrl(server) : server?.url ? resolveHostUrl(server.url) : server?.url
  )?.replace(/\/+$/, "");
  if (options.emit && !configUrl) {
    throw new Error(
      "A canonical server URL is required when emitting output. Set server.url in the IIIF configuration or SERVER_URL."
    );
  }
  const makeId = ({ type, slug }: { type: string; slug: string }) => {
    return `${configUrl}/${slug}/${type.toLowerCase()}.json`;
  };

  // Search.
  const configuredIndexNames = config.search?.indexNames || [];
  const defaultIndex = config.search?.defaultIndex || ["manifests", "manifest"].find((name) =>
    configuredIndexNames.includes(name)
  ) || null;
  const indexNames = configuredIndexNames.length ? configuredIndexNames : defaultIndex ? [defaultIndex] : [];
  const storeScriptIds = new Set(stores.flatMap((store) => config.stores[store].run || []));
  const searchExtractions = [...extractions, ...allExtractions.filter((step) => storeScriptIds.has(step.id) && !toRun.has(step.id))];
  const searchEnrichments = [...enrichments, ...allEnrichments.filter((step) => storeScriptIds.has(step.id) && !toRun.has(step.id))];
  const searchIndexes: Array<SearchExtractionConfig & { indexName: string }> = indexNames.flatMap((index) => {
    const searchConfigs: SearchExtractionConfig[] = [...searchExtractions, ...searchEnrichments]
      .flatMap((step) => step.search?.[index] ? [step.search[index]] : []);
    for (const finalizer of collectionFinalizers) {
      const schema = finalizer.search?.[index] || (index === defaultIndex ? finalizer.searchDefault : undefined);
      if (schema) searchConfigs.push(schema);
    }
    return searchConfigs.length ? [combineSearchConfigs(index, searchConfigs)] : [];
  });
  const search = {
    indexNames,
    defaultIndex,
    indexes: searchIndexes,
    emitRecord: config.search?.emitRecord ?? true,
  };

  const trace = builtIns.tracer || (options.dev || options.debug ? new Tracer() : null);

  return {
    trace,
    files,
    options,
    network,
    fetch: request,
    server,
    configUrl,
    search,
    config,
    extractions,
    linkers,
    allRewrites: availableScripts(allRewrites),
    allExtractions: availableScripts(allExtractions),
    allEnrichments: availableScripts(allEnrichments),
    allLinkers: availableScripts(allLinkers),
    canvasExtractions,
    manifestExtractions,
    collectionExtractions,
    manifestRewrites,
    collectionRewrites,
    enrichments,
    canvasEnrichment,
    manifestEnrichment,
    collectionEnrichment,
    collectionFinalizers,
    lateCollectionOrdering,
    lateCollectionThumbnails,
    collectionOrder: new Map<string, CollectionOrder>(),
    requestCacheDir,
    virtualCacheDir,
    topicsDir,
    cacheDir,
    extractionCacheGeneration: randomUUID(),
    buildDir,
    filesDir,
    metaFiles,
    managedMetaPaths,
    stores,
    concurrency,

    // Helpers based on config.
    time,
    log,
    makeId,
    setLogger,
    clearLogger,
    slugs,
    imageServiceLoader,
    fileTypeCache,
    configSource: resolvedConfigSource,
    configMode: resolvedConfigSource.mode,
    configPath: resolvedConfigSource.configPath,
    configWatchPaths: resolvedConfigSource.watchPaths,
    resolvedScriptsPath: scriptsPath,
    storeTypes: builtIns.storeTypes,
  };
}

export type BuildConfig = Awaited<ReturnType<typeof getBuildConfig>>;
