import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { IFS } from "unionfs";
import type { BuildProgressCallbacks } from "../../util/build-progress.ts";
import { assertSafeSlug, makeGetSlugHelper } from "../../util/make-slug-helper.ts";
import { resolveNetworkConfig } from "../../util/network.ts";
import { readIiifFile } from "../../util/read-iiif-file.ts";
import { createStoreRequestCache } from "../../util/store-request-cache.ts";
import type { ParsedResource, Store } from "../../util/store.ts";
import type { BuildConfig } from "../build.ts";
import { defaultCacheDir } from "../generate.ts";

interface ParseStoresState {
  storeRequestCaches: Record<string, ReturnType<typeof createStoreRequestCache>>;
}

const EMPTY_CACHE: ParseStoresState = {
  storeRequestCaches: {},
};

function getRemoteStoreRootUrls(storeConfig: any): string[] {
  if (!storeConfig || storeConfig.type !== "iiif-remote") {
    return [];
  }
  if (Array.isArray(storeConfig.urls)) {
    return storeConfig.urls.filter(Boolean);
  }
  if (typeof storeConfig.url === "string" && storeConfig.url) {
    return [storeConfig.url];
  }
  return [];
}

export async function parseStores(
  buildConfig: BuildConfig,
  cache: ParseStoresState = EMPTY_CACHE,
  customFs?: IFS,
  progress?: BuildProgressCallbacks
) {
  const {
    //
    config,
    stores,
    options,
    requestCacheDir,
    storeTypes,
    slugs,
    manifestRewrites,
    collectionRewrites,
    files,
  } = buildConfig;
  const resolveFilePath = typeof files.resolve === "function" ? files.resolve.bind(files) : (path: string) => path;

  const storeResources: Record<string, ParsedResource[]> = {};
  const storeRequestCaches: Record<string, ReturnType<typeof createStoreRequestCache>> = {};
  const filesToWatch: string[] = [];
  const effectiveStoreConfigs: Record<string, any> = Object.fromEntries(
    Object.entries(config.stores).map(([storeId, store]) => [
      storeId,
      {
        ...store,
        ...(store.type === "iiif-json" && store.path ? { path: resolveFilePath(store.path) } : {}),
        ...(store.type === "iiif-json" && store.base ? { base: resolveFilePath(store.base) } : {}),
        ...(store.type === "iiif-remote" && store.overrides ? { overrides: resolveFilePath(store.overrides) } : {}),
      },
    ])
  );
  const effectiveStores = Array.from(new Set(stores));
  let estimatedResources = 0;
  const parsedSlugs = new Map<string, ParsedResource>();

  const publishEstimatedResources = async () => {
    const parsedResources = Object.values(storeResources).reduce((total, all) => total + all.length, 0);
    await progress?.onResourcesDiscovered?.({
      total: Math.max(parsedResources, estimatedResources),
    });
  };

  // If there are generated stores, add them to local derived config/stores.
  // Do not mutate buildConfig.config/buildConfig.stores to avoid repeated-build side effects.
  if (config.generators) {
    const keys = Object.keys(config.generators);
    for (const key of keys) {
      const generator = config.generators[key];
      // Skip if there is a configured output. This is for the user to deal with.
      if (generator.output) continue;

      if (!effectiveStoreConfigs[key]) {
        effectiveStoreConfigs[key] = {
          type: "iiif-json",
          path: `./${join(defaultCacheDir, key, "build")}`,
        };
      }
      if (!effectiveStores.includes(key)) {
        effectiveStores.push(key);
      }
    }
  }

  for (const storeId of effectiveStores) {
    const storeConfig = effectiveStoreConfigs[storeId];
    if (!storeConfig) {
      throw new Error(`Missing store config for "${storeId}"`);
    }
    const network = resolveNetworkConfig(buildConfig.network, storeConfig.network);
    const useNetworkCache = options.networkCache ?? true;
    const requestCache =
      useNetworkCache && cache.storeRequestCaches[storeId]
        ? cache.storeRequestCaches[storeId]
        : createStoreRequestCache(
            storeId,
            resolveFilePath(requestCacheDir),
            !useNetworkCache,
            customFs,
            network,
            async (event) => {
              await progress?.onFetch?.({
                ...event,
                phase: "parse-stores",
              });
            },
            buildConfig.fetch
          );
    storeRequestCaches[storeId] = requestCache;
    storeResources[storeId] = [];

    const rootUrls = getRemoteStoreRootUrls(storeConfig);
    if (rootUrls.length) {
      estimatedResources += rootUrls.length;
      await publishEstimatedResources();
    }

    const storeType: Store<any> = (storeTypes as any)[storeConfig.type];
    if (!storeType) {
      throw new Error(`Unknown store type: ${storeConfig.type}`);
    }

    const getSlug = makeGetSlugHelper(storeConfig, slugs);

    // Parse the store using the plugin definition. This will return one or more resources.
    const resources = await storeType.parse(storeConfig as any, {
      storeId,
      requestCache,
      getSlug,
      build: buildConfig,
      files: files,
      progress,
      reportEstimatedResources: async (delta: number) => {
        if (delta <= 0) {
          return;
        }
        estimatedResources += delta;
        await publishEstimatedResources();
      },
    });

    const folderAliases = new Map<string, string>();

    // Loop through the resources.
    for (const resource of resources) {
      // Rewrite the slug.
      if (resource.type === "Manifest") {
        for (const rewrite of manifestRewrites) {
          if (rewrite.rewrite) {
            const newSlug = await rewrite.rewrite(resource.slug, resource);
            if (newSlug && typeof newSlug === "string") {
              resource.slug = newSlug;
            }
          }
        }
      }
      if (resource.type === "Collection") {
        for (const rewrite of collectionRewrites) {
          if (rewrite.rewrite) {
            const newSlug = await rewrite.rewrite(resource.slug, resource);
            if (newSlug && typeof newSlug === "string") {
              resource.slug = newSlug;
            }
          }
        }
      }

      // Slug rewrites run before containment checks; intermediate identifiers are not paths.
      const outputPath = relative(resolve(buildConfig.cacheDir), resolve(join(buildConfig.cacheDir, resource.slug)));
      if (isAbsolute(outputPath) || outputPath === ".." || outputPath.startsWith(`..${sep}`)) {
        throw new Error(`Unsafe IIIF slug: ${resource.slug}`);
      }
      if (storeConfig.type === "iiif-remote" && storeConfig.validation?.strict) assertSafeSlug(resource.slug);
      const previous = parsedSlugs.get(resource.slug);
      if (previous && (previous.virtual || resource.virtual)) {
        const folder = resource.source.type === "disk" ? resource.source.filePath : null;
        const isAutomaticFolder =
          resource.virtual &&
          resource.source.type === "disk" &&
          folder === join(resource.source.path, resource.source.relativePath || "");
        if (
          isAutomaticFolder &&
          previous.type === "Collection" &&
          !previous.virtual &&
          previous.storeId === resource.storeId &&
          previous.source.type === "disk" &&
          (dirname(previous.source.filePath) === folder ||
            previous.source.filePath.replace(/\.(json|ya?ml)$/i, "") === folder)
        ) {
          // An authored collection owns this folder; retain its membership and metadata.
          const authored = await readIiifFile(files, previous.path, true);
          const generated = await files.loadJson(resource.path);
          const id = authored.id || authored["@id"];
          if (!id) throw new Error(`Missing IIIF id in ${previous.path}`);
          folderAliases.set(generated.id, id);
          continue;
        }
        throw new Error(`Conflicting collection slug "${resource.slug}": ${previous.path} and ${resource.path}`);
      }
      if (
        previous &&
        previous.path !== resource.path &&
        (storeConfig.validation?.strict || effectiveStoreConfigs[previous.storeId]?.validation?.strict)
      ) {
        throw new Error(`Conflicting resource slug "${resource.slug}": ${previous.path} and ${resource.path}`);
      }
      parsedSlugs.set(resource.slug, resource);

      if (resource.source?.type === "disk") {
        filesToWatch.push(resource.source.filePath);
      }
      storeResources[storeId].push(resource);
    }
    if (folderAliases.size) {
      for (const resource of storeResources[storeId]) {
        if (!resource.virtual) continue;
        const collection = await files.loadJson(resource.path);
        const seen = new Set<string>();
        collection.items = (collection.items || []).filter((item: any) => {
          if (!item || typeof item !== "object") return true;
          item.id = folderAliases.get(item.id) || item.id;
          if (seen.has(item.id)) return false;
          seen.add(item.id);
          return true;
        });
        // Keep aliases in memory until the final membership is resolved.
        await files.saveJson(resource.path, collection);
      }
    }
    const totalDiscovered = Object.values(storeResources).reduce((total, all) => total + all.length, 0);
    await progress?.onResourcesDiscovered?.({
      total: totalDiscovered,
      storeId,
    });
  }

  // Resolve final public slugs only after every store and rewrite has run.
  const readResource = (resource: ParsedResource) => {
    if (resource.source.type === "remote") return storeRequestCaches[resource.storeId].fetch(resource.path);
    if (resource.source.type === "memory")
      return effectiveStoreConfigs[resource.storeId].inputs[resource.source.index].resource;
    if (!resource.virtual && resource.source.type === "disk") {
      const summary = buildConfig.fileTypeCache?.summary(resource.source.filePath);
      if (summary) return summary;
    }
    return readIiifFile(files, resource.virtual ? resource.path : resource.source.filePath, !resource.virtual);
  };
  for (const resource of Object.values(storeResources).flat()) {
    if (!resource.virtual || resource.type !== "Collection") continue;
    const collection = await files.loadJson(resource.path);
    const seen = new Set<string>();
    const items = [];
    for (const entry of collection.items || []) {
      let item = entry;
      if (typeof entry === "string") {
        const target = parsedSlugs.get(entry);
        if (!target)
          throw new Error(
            `Unknown collection item slug "${entry}" in ${resource.source.type === "disk" ? resource.source.filePath : resource.path}`
          );
        const json = await readResource(target);
        item = { id: json.id || json["@id"], type: target.type, label: json.label };
      }
      if (!item || typeof item.id !== "string" || !item.id || !["Manifest", "Collection"].includes(item.type)) {
        throw new Error(
          `Invalid collection item in ${resource.path}: expected a resource slug or IIIF Manifest/Collection reference`
        );
      }
      if (item.id === collection.id) throw new Error(`Collection "${resource.slug}" cannot include itself`);
      if (!seen.has(item.id)) items.push(item);
      seen.add(item.id);
    }
    collection.items = items;
    await files.writeJsonIfChanged(resource.path, collection);
  }

  return {
    storeResources,
    storeRequestCaches,
    filesToWatch,
    storeIds: effectiveStores,
    storeConfigs: effectiveStoreConfigs,
  };
}
