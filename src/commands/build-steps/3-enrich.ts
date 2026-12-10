import { projectSearchRecord, type ResourceSearchRecords } from "../../util/resource-search-records.ts";
import { join } from "node:path";
import PQueue from "p-queue";
import type { BuildProgressCallbacks } from "../../util/build-progress.ts";
import { createCacheResource } from "../../util/cached-resource.ts";
import { createResourceHandler } from "../../util/create-resource-handler.ts";
import type { CanvasSearchIndex, Enrichment } from "../../util/enrich.ts";
import type { RemoteRecordLink, SearchIndexes, SearchRecordReturn } from "../../util/extract.ts";
import { makeProgressBar } from "../../util/make-progress-bar.ts";
import { createStoreRequestCache } from "../../util/store-request-cache.ts";
import type { ActiveResourceJson } from "../../util/store.ts";
import type { BuildConfig } from "../build.ts";

export async function enrich(
  { allResources }: { allResources: Array<ActiveResourceJson> },
  buildConfig: BuildConfig,
  progressEvents?: BuildProgressCallbacks
) {
  const {
    options,
    config,
    cacheDir,
    canvasEnrichment,
    manifestEnrichment,
    collectionEnrichment,
    allEnrichments: configuredEnrichments,
    requestCacheDir,
    files,
    search,
    trace,
    concurrency,
  } = buildConfig;

  const start = performance.now();
  const queue = new PQueue({ concurrency: concurrency.enrich });

  const allEnrichments = options.enrich ? configuredEnrichments : [];
  const stats = {
    configiure: {} as Record<string, number>,
    run: {} as Record<string, number>,
    total: 0,
  };

  // Search setup.
  const searchIndexes: SearchIndexes = Object.fromEntries(
    search.indexes.map((index) => [
      index.indexName,
      {
        ...index,
        records: [] as Array<Record<string, any>>,
        remoteRecords: {} as Record<string, RemoteRecordLink[]>,
        keys: (index.schema.fields || []).map((field) => {
          if (field.name.includes(".")) {
            const parts = field.name.split(".");
            return parts[0]; // object keys.
          }
          return field.name;
        }),
      },
    ])
  );

  const canvasSearchIndex: CanvasSearchIndex = {};
  const resourceSearchRecords: ResourceSearchRecords = new Map();
  const hasCanvasExtractionSearch = search.indexes.length > 0 &&
    buildConfig.allExtractions.some((step) => step.types.includes("Canvas") && step.search);

  function addToSearchIndex(search: Partial<SearchRecordReturn>, indices: Record<string, string[]>) {
    const result: Array<{ index: string; record?: any; remoteRecords?: RemoteRecordLink[] }> = [];
    if (search.indexes && search.record) {
      for (const index of search.indexes) {
        if (Object.hasOwn(searchIndexes, index)) {
          const record = projectSearchRecord(search.record, searchIndexes[index], indices);
          if (search.remoteRecords?.[index]) {
            result.push({ index, remoteRecords: search.remoteRecords?.[index] });
          }
          if (Object.keys(record).length) {
            searchIndexes[index].records.push(record);
            result.push({ index, record });
          }
        }
      }
    }
    return result;
  }

  const indexValues = new Map<string, Set<string>>();
  function recordIndices(indices: Record<string, string[]>) {
    for (const [index, values] of Object.entries(indices)) {
      const unique = indexValues.get(index) || new Set<string>();
      for (const value of values) unique.add(value);
      indexValues.set(index, unique);
    }
  }

  const enrichmentConfigs: Record<string, any> = {};
  const temp: Record<string, Record<string, any>> = {};
  for (const enrichment of allEnrichments) {
    if (enrichment.configure) {
      const enrichmentConfig = config.config?.[enrichment.id];
      const start = performance.now();
      enrichmentConfigs[enrichment.id] = await enrichment.configure(
        { config, build: buildConfig, fileHandler: files },
        enrichmentConfig
      );
      stats.configiure[enrichment.id] = performance.now() - start;
    } else {
      enrichmentConfigs[enrichment.id] = config.config?.[enrichment.id];
    }
  }

  let totalResources = allResources.length;
  for (const resource of allResources) {
    totalResources += resource.subResources || 0;
  }

  const progress = makeProgressBar("Enrichment", totalResources, options.ui);
  const useNetworkCache = options.networkCache ?? true;
  const requestCache = createStoreRequestCache(
    "_enrich",
    files.resolve(requestCacheDir),
    !useNetworkCache,
    undefined,
    buildConfig.network,
    async (event) => {
      await progressEvents?.onFetch?.({
        ...event,
        phase: "enrich-resources",
      });
    },
    buildConfig.fetch
  );

  const processManifest = async (manifest: ActiveResourceJson) => {
    trace?.startEnrich(manifest);

    const resourceStoreConfig = config.stores[manifest.storeId] || {};
    const skipSteps = resourceStoreConfig.skip || [];
    const runSteps = resourceStoreConfig.run;

    const cachedResource = createCacheResource({
      resource: manifest,
      resourcePath: join(cacheDir, manifest.slug),
      temp,
      collections: {},
      fileHandler: files,
    });

    function selectEnrichments(steps: Enrichment[], type: string) {
      if (!options.enrich) return [];
      const globalSteps = steps.filter((step) => !skipSteps.includes(step.id));
      if (!runSteps) return globalSteps;
      const storeSteps = runSteps
        .map((id) => allEnrichments.find((step) => step.id === id && step.types.includes(type)))
        .filter((step): step is Enrichment => step !== undefined && !skipSteps.includes(step.id));
      return [...new Set([...storeSteps, ...globalSteps])];
    }

    const enrichmentList = selectEnrichments(
      manifest.type === "Manifest" ? manifestEnrichment : collectionEnrichment,
      manifest.type
    );
    const canvasEnrichmentSteps = manifest.type === "Manifest" ? selectEnrichments(canvasEnrichment, "Canvas") : [];

    const filesDir = cachedResource.filesDir;
    let builder: ReturnType<typeof cachedResource.getVaultBuilder> | undefined;
    const getBuilder = () => builder ||= cachedResource.getVaultBuilder();
    const runEnrichment = async (enrichment: Enrichment) => {
      const resource = await cachedResource.attachVault();
      const builder = await getBuilder();
      const startTime = performance.now();
      const resourceFiles = createResourceHandler(filesDir, files, `enrichment:${enrichment.id}`);
      const storeConfig = enrichmentConfigs[enrichment.id] || {};
      const enrichmentConfig = Object.assign({}, storeConfig, resourceStoreConfig.config?.[enrichment.id] || {});

      const valid =
        !options.cache ||
        (await enrichment.invalidate(
          manifest,
          {
            caches: cachedResource.caches,
            resource,
            config,
            build: buildConfig,
            files: filesDir,
            filesDir,
            fetch: buildConfig.fetch,
            resourceFiles,
            fileHandler: files,
          },
          enrichmentConfig
        ));
      if (!valid) {
        trace?.enrichCacheHit(manifest, enrichment);
        // console.log('Skipping "' + enrichment.name + '" for "' + manifest.slug + '" because it is not modified');
        return;
      }

      const result = await enrichment.handler(
        manifest,
        {
          meta: cachedResource.meta,
          indices: cachedResource.indices,
          caches: cachedResource.caches,
          searchRecord: cachedResource.searchRecord,
          config,
          build: buildConfig,
          builder,
          resource,
          files: filesDir,
          filesDir,
          requestCache,
          fileHandler: files,
          resourceFiles,
          fetch: buildConfig.fetch,
        },
        enrichmentConfig
      );
      trace?.enrich(manifest, enrichment, result, startTime, performance.now());
      cachedResource.handleResponse(result, enrichment);

      stats.run[enrichment.id] = (stats.run[enrichment.id] || 0) + (performance.now() - startTime);
    };

    for (const enrichment of enrichmentList) {
      try {
        await runEnrichment(enrichment);
      } catch (cause) {
        throw enrichmentError(enrichment, manifest, cause);
      }
    }

    const indices = await cachedResource.indices.value;
    const search = structuredClone(await cachedResource.searchRecord.value);
    resourceSearchRecords.set(manifest.slug, { search, indices });
    recordIndices(indices);
    await cachedResource.save();
    progress.increment();

    // Canvas extraction can produce search records without any canvas enrichment.
    const hasCanvasSearch = manifest.type === "Manifest" && hasCanvasExtractionSearch;
    if (canvasEnrichmentSteps.length || hasCanvasSearch) {
      const manifestQueue = new PQueue({ concurrency: concurrency.enrichCanvas });
      const failures: unknown[] = [];
      const resource = await cachedResource.attachVault();
      const canvases = resource.items || [];
      for (let canvasIndex = 0; canvasIndex < canvases.length; canvasIndex++) {
        const canvasRef = canvases[canvasIndex];
        const cachedCanvasResource = createCacheResource({
          resource: canvasRef,
          resourcePath: join(cacheDir, manifest.slug, "canvases", canvasIndex.toString()),
          temp,
          collections: {},
          canvasIndex,
          parentManifest: manifest,
          fileHandler: files,
        });

        const canvasResource = cachedCanvasResource.getCanvasResource();
        const runCanvasEnrichment = async (enrichment: Enrichment) => {
          const canvas = manifest.vault!.getObject(canvasRef.id) || canvasRef;
          const startTime = performance.now();
          const storeConfig = enrichmentConfigs[enrichment.id] || {};
          const enrichmentConfig = Object.assign({}, storeConfig, resourceStoreConfig.config?.[enrichment.id] || {});
          const resourceFiles = createResourceHandler(
            cachedCanvasResource.filesDir,
            files,
            `canvas-enrichment:${enrichment.id}`
          );

          const canvasApi = {
            config,
            build: buildConfig,
            parent: resource,
            parentResource: manifest,
            parentResourceFiles: createResourceHandler(filesDir, files, `canvas-enrichment:${enrichment.id}`),
            resource: canvas,
            caches: cachedCanvasResource.caches,
            files: cachedCanvasResource.filesDir,
            filesDir: cachedCanvasResource.filesDir,
            resourceFiles,
            fileHandler: files,
            fetch: buildConfig.fetch,
          };
          const valid =
            !options.cache ||
            (await enrichment.invalidate(canvasResource, canvasApi, enrichmentConfig));
          if (!valid) return;
          const result = await enrichment.handler(
            canvasResource,
            {
              ...canvasApi,
              meta: cachedCanvasResource.meta,
              indices: cachedCanvasResource.indices,
              searchRecord: cachedCanvasResource.searchRecord,
              builder: await getBuilder(),
              requestCache,
            },
            enrichmentConfig
          );

          cachedCanvasResource.handleResponse(result, enrichment);
          cachedResource.didChange(result.didChange);
          stats.run[enrichment.id] = (stats.run[enrichment.id] || 0) + (performance.now() - startTime);
        };
        void manifestQueue.add(async () => {
          for (const enrichment of canvasEnrichmentSteps) {
            try {
              await runCanvasEnrichment(enrichment);
            } catch (cause) {
              throw enrichmentError(enrichment, canvasResource, cause);
            }
          }

          const recordPath = join(cacheDir, canvasResource.slug, "search-record.json");
          await cachedCanvasResource.save();
          const record = files.exists(recordPath) ? await cachedCanvasResource.searchRecord.value : {};
          const searchIndexResult = addToSearchIndex(record, indices);
          for (const result of searchIndexResult) {
            if (result.index) {
              canvasSearchIndex[manifest.slug] = canvasSearchIndex[manifest.slug] || {};
              canvasSearchIndex[manifest.slug][result.index] = canvasSearchIndex[manifest.slug][result.index] || {
                records: [],
                remoteRecords: [],
              };
              if (result.remoteRecords) {
                for (const remote of result.remoteRecords) {
                  const canvasIndexForRecord = remote.canvasIndex ?? canvasIndex;
                  const existing = canvasSearchIndex[manifest.slug][result.index].remoteRecords;
                  if (!existing.some((r) => r.url === remote.url && r.recordId === remote.recordId &&
                    r.canvasIndex === canvasIndexForRecord)) {
                    existing.push({ ...remote, canvasIndex: canvasIndexForRecord });
                  }
                }
              }
              if (result.record) {
                // Add to manifest
                canvasSearchIndex[manifest.slug][result.index].records.push(result.record);
              }
            }
          }
          progress.increment();
        }).catch((error) => failures.push(error));
      }
      await manifestQueue.onIdle();
      if (failures.length) throw failures[0];
    } else {
      progress.increment(manifest.subResources || 0);
    }
    trace?.endEnrich(manifest);
    await cachedResource.saveVault();
  };

  const failures: unknown[] = [];
  try {
    for (const manifest of allResources) {
      void queue.add(() => processManifest(manifest)).catch((error) => failures.push(error));
    }

    await queue.onIdle();
    const completedResources = failures.length === 0;
    for (const enrichment of allEnrichments) {
      void queue.add(async () => {
        const startTime = performance.now();
        const enrichmentConfig = enrichmentConfigs[enrichment.id] || {};
        try {
          if (completedResources && enrichment.collect) {
            await enrichment.collect(
              temp[enrichment.id],
              { config, build: buildConfig, fileHandler: files },
              enrichmentConfig
            );
            stats.run[enrichment.id] = (stats.run[enrichment.id] || 0) + (performance.now() - startTime);
          }
        } finally {
          await enrichment.close?.(enrichmentConfig);
        }
      }).catch((error) => failures.push(error));
    }
    await queue.onIdle();
    if (failures.length) throw failures[0];
  } finally {
    progress.stop();
  }

  stats.total = performance.now() - start;

  return {
    stats,
    searchIndexes,
    canvasSearchIndex,
    resourceSearchRecords,
    allIndices: Object.fromEntries([...indexValues].map(([index, values]) => [index, [...values]])),
  };
}

function enrichmentError(enrichment: Enrichment, resource: ActiveResourceJson, cause: unknown) {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new Error(`Enrichment "${enrichment.id}" failed for "${resource.slug}": ${detail}`, { cause });
}
