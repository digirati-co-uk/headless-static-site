import { basename, dirname, join, sep } from "node:path";
import { Vault, createThumbnailHelper } from "@iiif/helpers";
import { emptyCollection, emptyManifest } from "@iiif/parser";
import type { Canvas, Collection, Manifest } from "@iiif/presentation-3";
import PQueue from "p-queue";
import { getValue } from "../../extract/extract-label-string.ts";
import type { CanvasSearchIndex, CanvasSearchIndexFile } from "../../util/enrich.ts";
import { makeProgressBar } from "../../util/make-progress-bar.ts";
import type { ActiveResourceJson } from "../../util/store.ts";
import type { BuildConfig } from "../build.ts";

export async function emit(
  {
    allResources,
    allPaths,
    idsToSlugs,
  }: {
    allResources: Array<ActiveResourceJson>;
    allPaths?: Record<string, string>;
    idsToSlugs?: Record<string, { slug: string; type: string }>;
  },
  { options, configUrl, cacheDir, buildDir, log, imageServiceLoader, files, concurrency, config, lateCollectionThumbnails, lateCollectionOrdering }: BuildConfig,
  { canvasSearchIndex, observeReference }: {
    canvasSearchIndex?: CanvasSearchIndex;
    observeReference?: (parent: string, reference: Record<string, unknown>) => void;
  }
) {
  if (!options.emit) {
    return {};
  }

  const start = Date.now();
  const stats = {
    collections: 0,
    manifests: 0,
    canvases: 0,
    total: 0,
  };
  const queue = new PQueue({ concurrency: concurrency.emit });
  const canvasQueue = new PQueue({ autoStart: false, concurrency: concurrency.emitCanvas });
  const canvasSearchIndexFile: CanvasSearchIndexFile = {};
  const failures: unknown[] = [];
  const siteMap: Record<
    string,
    {
      type: string;
      source?: any;
      label?: string;
      canvases?: number;
      hasCanvasData?: boolean;
    }
  > = {};

  let totalResources = allResources.length;
  for (const resource of allResources) {
    totalResources += resource.subResources || 0;
  }

  if (options.exact) {
    console.log(`Saving ${totalResources} files`);
  }

  const progress = makeProgressBar("Saving output", totalResources, options.ui);

  const resolveFullId = (id: string) => {
    if (idsToSlugs?.[id]) {
      const { slug, type } = idsToSlugs[id];

      if (type === "Manifest") {
        return `${configUrl}/${slug}/manifest.json`;
      }
      if (type === "Collection") {
        return `${configUrl}/${slug}/collection.json`;
      }
    }
    return id;
  };

  // Include pending JSON contributions before FileHandler flushes them to disk.
  const cacheRoot = files.resolve(cacheDir);
  const bufferedEntries = new Map<string, Map<string, boolean>>();
  for (const [path, changed] of files.openJsonChanged) {
    if (!changed || !path.startsWith(`${cacheRoot}${sep}`)) continue;
    let directory = false;
    for (let child = path; child !== cacheRoot; child = dirname(child)) {
      const parent = dirname(child);
      const entries = bufferedEntries.get(parent) || new Map<string, boolean>();
      if (entries.has(basename(child))) break;
      entries.set(basename(child), directory);
      bufferedEntries.set(parent, entries);
      directory = true;
    }
  }

  function hasEntries(path: string) {
    const directory = files.resolve(path);
    return bufferedEntries.has(directory) ||
      (files.dirExists(directory) && files.fs.readdirSync(directory).length > 0);
  }
  function readEntries(path: string) {
    const directory = files.resolve(path);
    const entries = new Map(bufferedEntries.get(directory));
    if (files.dirExists(directory)) {
      for (const entry of files.fs.readdirSync(directory, { withFileTypes: true })) {
        entries.set(entry.name, entry.isDirectory());
      }
    }
    return entries;
  }
  function listRelativeFiles(directory: string, prefix = ""): string[] {
    return [...readEntries(directory)].flatMap(([name, isDirectory]) => {
      const path = prefix ? `${prefix}/${name}` : name;
      return isDirectory ? listRelativeFiles(join(directory, name), path) : [path];
    });
  }

  const filesDir = join(cacheDir, "files");
  if (hasEntries(filesDir)) files.copy(filesDir, buildDir, { overwrite: true });

  const indexCollection: Record<string, any> = Object.create(null);
  const collectionItems: Record<string, any[]> = {};
  const storeCollections: Record<string, Array<any>> = {};
  const manifestCollection: any[] = [];
  const snippets: Record<string, any> = {};
  const metaThumbnailBySlug: Record<string, any> = {};
  const resourceOrdinal = new Map(allResources.map((resource, index) => [resource.slug, index]));
  const idToSlugMap: Record<
    string,
    {
      slug: string;
      type: string;
    }
  > = {};

  if (idsToSlugs) {
    for (const [id, value] of Object.entries(idsToSlugs)) {
      idToSlugMap[id] = value;
      if (configUrl) {
        const fileName = value.type === "Manifest" ? "manifest.json" : "collection.json";
        idToSlugMap[`${configUrl}/${value.slug}/${fileName}`] = value;
      }
    }
  }

  const normalizeThumbnail = (thumbnail: any) => {
    if (!thumbnail) {
      return null;
    }
    if (Array.isArray(thumbnail)) {
      return thumbnail.length ? thumbnail : null;
    }
    if (typeof thumbnail === "string") {
      return [{ id: thumbnail, type: "Image" }];
    }
    if (thumbnail.id || thumbnail["@id"]) {
      return [thumbnail];
    }
    return null;
  };

  const getMetaThumbnailForSlug = async (slug: string) => {
    if (Object.prototype.hasOwnProperty.call(metaThumbnailBySlug, slug)) {
      return metaThumbnailBySlug[slug];
    }

    const metaPath = join(cacheDir, slug, "meta.json");
    if (!files.exists(metaPath)) {
      metaThumbnailBySlug[slug] = null;
      return null;
    }

    const metaJson = await files.loadJson(metaPath);
    if (lateCollectionThumbnails && metaJson["hss:thumbnail"]?.source === "collection-item") return null;
    const thumbnail = normalizeThumbnail(
      (metaJson as any)["hss:thumbnail"]?.image || (metaJson as any).thumbnail || (metaJson as any).default?.thumbnail
    );
    metaThumbnailBySlug[slug] = thumbnail;
    return thumbnail;
  };

  for (let iteration = 0; iteration < 2; iteration++) {
    for (const manifest of allResources) {
      // Iteration 0: Skip collections.
      if (manifest.type === "Collection" && iteration === 0) {
        continue;
      }
      // Iteration 1: Skip manifests.
      if (manifest.type === "Manifest" && iteration === 1) {
        continue;
      }

      const { slug } = manifest;
      const manifestBuildDirectory = join(buildDir, slug);

      void queue.add(async () => {
        const extension = manifest.type === "Manifest" ? "manifest.json" : "collection.json";
        const url = manifest.saveToDisk ? `${configUrl}/${slug}/${extension}` : manifest.path;

        const manifestBuildDirectory = join(buildDir, slug);
        const manifestCacheDirectory = join(cacheDir, slug);
        const cache = {
          "vault.json": join(manifestCacheDirectory, "vault.json"),
          "meta.json": join(manifestCacheDirectory, "meta.json"),
          "indices.json": join(manifestCacheDirectory, "indices.json"),
          "search-record.json": join(manifestCacheDirectory, "search-record.json"),
        };

        // const folderPath = allPaths[manifest.path];
        // const source = manifest.source;

        // Still always load the resource.
        const vault = manifest.vault || new Vault();
        if (!manifest.vault) vault.getStore().setState(await files.loadJson(cache["vault.json"]));

        // @todo thumbnail extraction step and use this.
        const getMetaThumbnail = async () => {
          try {
            const metaJson = await files.loadJson(cache["meta.json"]);
            if (manifest.type === "Collection" && lateCollectionThumbnails && metaJson["hss:thumbnail"]?.source === "collection-item") return null;
            return metaJson["hss:thumbnail"]?.image || metaJson.thumbnail || metaJson.default?.thumbnail || null;
          } catch (err) {
            return null;
          }
        };

        const getThumbnail = async () => {
          try {
            if (resource.thumbnail) {
              return resource.thumbnail;
            }
            return getMetaThumbnail();
          } catch (err) {
            return null;
          }
        };

        const helper = createThumbnailHelper(vault, { imageServiceLoader });
        const ref = vault.get(manifest.id);
        let resource = vault.toPresentation3<Manifest | Collection>(ref);

        if (!resource) return;

        // The IIIF serializer omits extension properties retained by the Vault.
        const defaults = resource.type === "Collection" ? emptyCollection : emptyManifest;
        resource = {
          ...resource,
          ...Object.fromEntries(Object.entries(ref).filter(([key]) =>
            !Object.prototype.hasOwnProperty.call(defaults, key) && key !== "@context" && !key.startsWith("iiif-parser:")
          )),
        };

        siteMap[manifest.slug] = {
          type: manifest.type,
          label: getValue(resource.label),
          ...(config.output?.includeSourceConfig ? { source: manifest.source } : {}),
        };

        let thumbnail = null;
        if (manifest.type === "Manifest") {
          siteMap[manifest.slug].canvases = resource.items?.length;

          const maybeThumbnail = await getThumbnail();
          if (maybeThumbnail) {
            const best = Array.isArray(maybeThumbnail)
              ? maybeThumbnail[0]
              : typeof maybeThumbnail === "string"
                ? { id: maybeThumbnail }
                : maybeThumbnail;
            if (best) {
              thumbnail = { best };
            }
          }

          if (!thumbnail) {
            thumbnail = resource.thumbnail
              ? null
              : await helper.getBestThumbnailAtSize(
                  resource,
                  {
                    maxWidth: 512,
                    maxHeight: 512,
                  },
                  false
                );
          }
          if (!thumbnail?.best && !resource.thumbnail) {
            thumbnail = await helper.getBestThumbnailAtSize(
              resource,
              {
                maxWidth: 512,
                maxHeight: 512,
              },
              true
            );
          }
        }

        if (manifest.type === "Collection" && !resource.thumbnail) {
          const metaThumbnail = normalizeThumbnail(await getMetaThumbnail());
          if (metaThumbnail) {
            resource.thumbnail = metaThumbnail as any;
          }
        }

        const { "@context": _context, items: _items, annotations: _annotations, structures: _structures, ...properties } =
          resource as Manifest;
        const snippet = {
          ...properties,
          id: url,
          "hss:slug": manifest.slug,
          "hss:totalItems": resource.type === "Collection" ? resource.items?.length || 0 : undefined,
          thumbnail:
            normalizeThumbnail(
              resource.thumbnail ||
                (thumbnail?.best
                  ? [
                      {
                        id: thumbnail.best.id,
                        type: "Image",
                        width: thumbnail.best.width,
                        height: thumbnail.best.height,
                      },
                    ]
                  : null) ||
                undefined
            ) || undefined,
        };
        snippets[url] = snippet;

        // Store collection.
        if (manifest.storeId) {
          storeCollections[manifest.storeId] = storeCollections[manifest.storeId] || [];
          storeCollections[manifest.storeId].push(snippet);
        }

        // Index collection.
        indexCollection[manifest.slug] = snippet;

        if (manifest.type === "Manifest") {
          manifestCollection.push(snippet);
        }

        // 1. create build directory
        await files.mkdir(manifestBuildDirectory);

        if (manifest.saveToDisk) {
          const fileName = manifest.type === "Manifest" ? "manifest.json" : "collection.json";

          // @todo allow raw preprocessing here.
          //   This is a weak part of the system for now.
          if (configUrl) {
            resource.id = `${configUrl}/${manifest.slug}/${fileName}`;
          }

          if (!(resource as any)["hss:slug"]) {
            (resource as any)["hss:slug"] = manifest.slug;
          }

          if (resource.type === "Collection") {
            if (!allPaths) {
              log("WARNING: Skipping Collection generation");
              return;
            }

            if (resource.items) {
              const rewrittenItems: any[] = [];
              for (const rawItem of resource.items as any[]) {
                const item = rawItem as any;
                if (allPaths[item.path]) {
                  if (item.type === "Manifest") {
                    item.id = `${configUrl}/${allPaths[item.path]}/manifest.json`;
                  } else {
                    item.id = `${configUrl}/${allPaths[item.path]}/collection.json`;
                  }
                }

                const newId = resolveFullId(item.id);
                if (newId) {
                  item.id = newId;
                }

                if (item.type === "Manifest") observeReference?.(manifest.slug, item);
                let hasSnippet = snippets[item.id];
                if (!hasSnippet) {
                  const lookup = item.id ? idToSlugMap[item.id] : null;
                  if (lookup) {
                    const fileName = lookup.type === "Manifest" ? "manifest.json" : "collection.json";
                    const resolvedId = configUrl ? `${configUrl}/${lookup.slug}/${fileName}` : item.id;
                    hasSnippet = snippets[resolvedId] || indexCollection[lookup.slug];
                    if (!hasSnippet) {
                      const fallbackThumbnail = await getMetaThumbnailForSlug(lookup.slug);
                      hasSnippet = {
                        label: item.label,
                        "hss:slug": lookup.slug,
                        thumbnail: fallbackThumbnail || undefined,
                      };
                    }
                  }
                }

                if (hasSnippet) {
                  item.label = item.label || hasSnippet.label;
                  item.thumbnail = item.thumbnail || hasSnippet.thumbnail;
                  item["hss:slug"] = item["hss:slug"] || hasSnippet["hss:slug"];
                }

                rewrittenItems.push(item);
              }
              resource.items = rewrittenItems as any;
            }

            if (!lateCollectionThumbnails && !resource.thumbnail && resource.items?.length) {
              const firstItemWithThumbnail = resource.items.find((item: any) => item?.thumbnail);
              const derivedItemThumbnail = normalizeThumbnail(firstItemWithThumbnail?.thumbnail);
              if (derivedItemThumbnail) {
                resource.thumbnail = derivedItemThumbnail as any;
                snippet.thumbnail = derivedItemThumbnail;
              }
            }
          }

          files.saveJson(join(manifestBuildDirectory, fileName), resource);
        }

        if (resource.type === "Collection") {
          collectionItems[slug] = resource.items || [];
        }

        if (resource.type === "Manifest" && config.output?.includeCanvasIndex) {
          const canvasEntries = (resource.items || []).map((canvasRef, position) => {
            const canvas = vault.toPresentation3<Canvas>(vault.get(canvasRef.id)) || (canvasRef as Canvas);
            const canvasCacheDirectory = join(cacheDir, manifest.slug, "canvases", String(position));
            const canvasFilesDirectory = join(canvasCacheDirectory, "files");
            const outputPrefix = `canvases/${position}`;
            const artifactFiles = listRelativeFiles(canvasFilesDirectory).map((path) => `${outputPrefix}/${path}`);
            const searchEntries: any[] = [];
            for (const [index, details] of Object.entries(canvasSearchIndex?.[manifest.slug] || {})) {
              if (details.records.length) {
                searchEntries.push({ index, type: "file", path: `${index}.search.jsonl` });
              }
              searchEntries.push(
                ...details.remoteRecords
                  .filter((record) => record.canvasIndex === position)
                  .map((record) => ({
                    index,
                    type: "remote",
                    url: record.url,
                    format: record.format,
                    recordId: record.recordId,
                  }))
              );
            }
            return {
              id: canvas.id,
              position,
              label: canvas.label,
              width: canvas.width,
              height: canvas.height,
              thumbnail: normalizeThumbnail(canvas.thumbnail),
              meta: files.exists(join(canvasCacheDirectory, "meta.json")) ? `${outputPrefix}/meta.json` : undefined,
              files: artifactFiles,
              search: searchEntries,
            };
          });
          await files.saveJson(join(manifestBuildDirectory, "canvases", "index.json"), canvasEntries);
        }

        if (canvasSearchIndex?.[manifest.slug]) {
          const searchIndexesToEmit = Object.keys(canvasSearchIndex[manifest.slug]);
          if (searchIndexesToEmit.length) {
            canvasSearchIndexFile[manifest.slug] = canvasSearchIndexFile[manifest.slug] || [];
            for (const searchIndex of searchIndexesToEmit) {
              const indexDetails = canvasSearchIndex[manifest.slug][searchIndex];
              const { records, remoteRecords } = indexDetails;

              if (remoteRecords.length) {
                for (const remoteRecord of remoteRecords) {
                  if (remoteRecord.url) {
                    canvasSearchIndexFile[manifest.slug].push({
                      index: searchIndex,
                      type: "remote",
                      canvasIndex: remoteRecord.canvasIndex,
                      canvas: remoteRecord.canvas,
                      format: remoteRecord.format,
                      url: remoteRecord.url,
                      recordId: remoteRecord.recordId,
                    });
                  }
                }
              }

              if (records.length) {
                const indexFile = `${searchIndex}.search.jsonl`;
                canvasSearchIndexFile[manifest.slug].push({
                  index: searchIndex,
                  type: "file",
                  format: "record-jsonl",
                  path: join(manifest.slug, indexFile),
                });
                await files.writeFile(
                  join(manifestBuildDirectory, indexFile),
                  records.map((item) => JSON.stringify(item)).join("\n")
                );
              }
            }
          }
        }

        files.copy(
          // 3. Save the meta file to disk
          join(cacheDir, manifest.slug, "meta.json"),
          join(manifestBuildDirectory, "meta.json"),
          { overwrite: true }
        );

        files.copy(join(cacheDir, manifest.slug, "indices.json"), join(manifestBuildDirectory, "indices.json"), {
          overwrite: true,
        });

        // 4. Copy the contents of `files/`
        const filesDir = join(cacheDir, manifest.slug, "files");
        if (hasEntries(filesDir)) {
          files.copy(filesDir, manifestBuildDirectory, { overwrite: true });
        }

        progress.increment();
      }).catch((error) => failures.push(error));

      // Canvases.
      void canvasQueue.add(async () => {
        const canvasesDir = join(cacheDir, manifest.slug, "canvases");
        const canvases = readEntries(canvasesDir);
        if (canvases.size) {
          siteMap[manifest.slug].hasCanvasData = true;
          for (const [canvasIndex, isDirectory] of canvases) {
            if (!isDirectory) continue;
            const canvasDir = join(canvasesDir, canvasIndex);
            const metaFile = join(canvasDir, "meta.json");
            const canvasBuildDirectory = join(manifestBuildDirectory, "canvases", canvasIndex);
            await files.mkdir(canvasBuildDirectory);
            if (files.exists(metaFile)) {
              files.copy(join(canvasDir, "meta.json"), join(canvasBuildDirectory, "meta.json"), { overwrite: true });
            }
            const filesDir = join(canvasesDir, canvasIndex, "files");
            if (hasEntries(filesDir)) {
              files.copy(filesDir, canvasBuildDirectory, { overwrite: true });
            }

            progress.increment();
          }
        } else {
          progress.increment(manifest.subResources || 0);
        }
      }).catch((error) => failures.push(error));
    }
    await queue.onIdle();
    if (failures.length) {
      canvasQueue.clear();
      progress.stop();
      throw failures[0];
    }
    if (iteration === 0) {
      stats.manifests = Date.now() - start;
    }
    if (iteration === 1) {
      stats.collections = Date.now() - start - stats.manifests;
    }
  }

  // Resolve collection references only after every final snippet is available.
  const finalById = new Map(allResources.map((resource) => [resource.id, indexCollection[resource.slug]]));
  for (const resource of allResources.filter((resource) => resource.type === "Collection")) {
    const members = collectionItems[resource.slug];
    if (!members) continue;
    collectionItems[resource.slug] = members.map((item) => ({
      ...item,
      ...(finalById.get(item.id) || indexCollection[item["hss:slug"]] || snippets[item.id]),
    }));
    const snippet = indexCollection[resource.slug];
    if (!snippet) continue;
    snippet["hss:totalItems"] = members.length;
    if (!lateCollectionThumbnails) snippet.thumbnail ||= collectionItems[resource.slug].find((item) => item.thumbnail?.length)?.thumbnail;
    if (resource.saveToDisk) {
      const path = join(buildDir, resource.slug, "collection.json");
      const collection = await files.loadJson(path);
      collection.items = collectionItems[resource.slug];
      collection.thumbnail ||= snippet.thumbnail;
      collection["hss:totalItems"] = members.length;
      await files.saveJson(path, collection);
    }
  }

  const startCanvases = Date.now();
  canvasQueue.start();
  await canvasQueue.onIdle();
  stats.canvases = Date.now() - startCanvases;
  progress.stop();
  if (failures.length) throw failures[0];

  stats.total = Date.now() - start;

  const bySourceOrder = (a: any, b: any) =>
    (resourceOrdinal.get(a?.["hss:slug"]) ?? Number.MAX_SAFE_INTEGER) -
      (resourceOrdinal.get(b?.["hss:slug"]) ?? Number.MAX_SAFE_INTEGER) ||
    String(a?.["hss:slug"] || "").localeCompare(String(b?.["hss:slug"] || ""));
  if (!lateCollectionOrdering) {
    manifestCollection.sort(bySourceOrder);
    for (const items of Object.values(storeCollections)) items.sort(bySourceOrder);
  }

  // Emit the canvasSearchIndexFile
  // @todo also emit meta/search/{index}.mapping.json
  await files.saveJson(join(buildDir, "meta", "canvas-search-index.json"), canvasSearchIndexFile);

  return {
    stats,
    indexCollection,
    collectionItems,
    storeCollections,
    manifestCollection,
    siteMap,
  };
}
