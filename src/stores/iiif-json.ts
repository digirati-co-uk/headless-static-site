import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { Vault } from "@iiif/helpers";
import type { Manifest } from "@iiif/presentation-3";
import { copy, pathExists } from "fs-extra/esm";
import objectHash from "object-hash";
import type { FileHandler } from "../util/file-handler.ts";
import { readAllFiles } from "../util/read-all-files";
import { readFilteredFiles } from "../util/read-filtered-files.ts";
import { readIiifFile } from "../util/read-iiif-file.ts";
import { rewritePath } from "../util/rewrite-path.ts";
import {
  type ParsedResource,
  type ProtoResourceDirectory,
  type Store,
  type StoreApi,
  createProtoDirectory,
} from "../util/store";
import { materializeFolderCollections } from "../util/materialize-folder-collections.ts";

export interface IIIFJSONStore {
  run?: string[];
  skip?: string[];
  type: "iiif-json";
  path: string;
  pattern?: string;
  ignore?: string | string[];
  subFiles?: boolean;
  base?: string;
  destination?: string;
  config?: any;
  /** Maps an absolute or store-relative source file path to an opaque public caller key. */
  inputKeys?: Record<string, string>;
}

const withoutExtension = (path: string) => path.replace(/\.[A-Za-z0-9]+$/, "");

export async function copyResourceSidecars(files: FileHandler, path: string, directory: string) {
  const sidecarDir = withoutExtension(path);
  const manifestFilesDir = files.resolve(join(directory, "files"));
  const canvasSidecars = join(sidecarDir, "canvases");
  // Old caches put these files under both the resource and the individual canvas.
  const legacyCanvasFiles = join(manifestFilesDir, "canvases");
  if (files.exists(legacyCanvasFiles)) await files.remove(legacyCanvasFiles);
  if (sidecarDir === path || !(await pathExists(sidecarDir))) return;

  await copy(sidecarDir, manifestFilesDir, { overwrite: true, filter: (file) => file !== canvasSidecars });
  if (!(await pathExists(canvasSidecars))) return;
  for (const canvas of await readdir(canvasSidecars, { withFileTypes: true })) {
    if (!canvas.isDirectory()) continue;
    const destination = files.resolve(join(directory, "canvases", canvas.name, "files"));
    await copy(join(canvasSidecars, canvas.name), destination, { overwrite: true });
  }
}

function getSidecarOwner(path: string, root: string, owners: Set<string>) {
  let owner: string | undefined;
  for (let parent = dirname(path); parent !== root && parent !== dirname(parent); parent = dirname(parent)) {
    if (owners.has(parent)) owner = parent;
  }
  return owner;
}

export const IIIFJSONStore: Store<IIIFJSONStore> = {
  async parse(store: IIIFJSONStore, api: StoreApi): Promise<ParsedResource[]> {
    const allFiles = readFilteredFiles(store).filter((file) => !/(^|\/)_?collection\.(json|ya?ml)$/.test(file));
    const fileNameToPath = rewritePath(store);
    const newAllFiles: Array<[string, string]> = [];
    const subFileMap = new Map<string, string[]>();
    const sidecarOwners = new Set(store.subFiles ? allFiles.map(withoutExtension) : []);

    // A directory with the same stem as a source file contains that resource's
    // sidecars. Walk parent directories so similarly named siblings stay independent.
    for (const file of allFiles) {
      const owner = store.subFiles ? getSidecarOwner(file, store.path, sidecarOwners) : undefined;
      if (owner) {
        const subFiles = subFileMap.get(owner) || [];
        subFiles.push(file);
        subFileMap.set(owner, subFiles);
      } else {
        newAllFiles.push([file, fileNameToPath(file)]);
      }
    }

    const manifests: ParsedResource[] = [];
    const concurrency = api.build.concurrency?.load ?? 4;
    for (let start = 0; start < newAllFiles.length; start += concurrency) {
      const batch = newAllFiles.slice(start, start + concurrency);
      const types = await Promise.all(batch.map(([file]) => api.build.fileTypeCache.getFileType(file)));
      for (const [index, [file, fileWithoutExtension]] of batch.entries()) {
        const fileType = types[index];
        if (!fileType) {
          api.build.log(`Warning: Could not determine file type for "${file}"`);
        }
        const source: ProtoResourceDirectory["resource.json"]["source"] = {
          type: "disk",
          path: store.path,
          filePath: file,
        };

        if (store.path) {
          const dir = dirname(file);
          if (dir) {
            source.relativePath = relative(store.path, dir);
          }
        }

        manifests.push({
          path: file,
          slug: fileWithoutExtension,
          type: fileType || "Manifest",
          storeId: api.storeId,
          subFiles: subFileMap.get(withoutExtension(file)),
          source: source,
          saveToDisk: true,
          inputKey: store.inputKeys?.[file] || store.inputKeys?.[relative(store.path, file)],
        });
      }
    }
    return materializeFolderCollections(store, api, manifests);
  },

  async invalidate(store: IIIFJSONStore, resource: ParsedResource, caches: ProtoResourceDirectory["caches.json"]) {
    if (!caches.load) {
      return true;
    }

    const key = await getKey(store, resource);
    return key !== caches.load;
  },

  async load(store: IIIFJSONStore, resource, directory, api): Promise<ProtoResourceDirectory | null> {
    const files = api.files;
    const cacheKey = await getKey(store, resource);
    const json = await readIiifFile(files, resource.path, true);
    const vault = new Vault();
    const id = json?.id || json?.["@id"];

    if (!id) {
      throw new Error(`Missing IIIF id in ${resource.path}`);
    }

    if (store.subFiles && !resource.virtual) {
      await copyResourceSidecars(files, resource.path, directory);
    }

    try {
      const res = await vault.load<Manifest>(id, json);
      if (!res) {
        throw new Error(`Failed to load resource: ${id}`);
      }

      return createProtoDirectory(
        {
          id,
          type: resource.type,
          path: resource.path,
          slug: resource.slug,
          storeId: resource.storeId,
          subResources: (res.items || []).length,
          saveToDisk: true,
          inputKey: resource.inputKey,
          source: resource.source,
          virtual: resource.virtual,
        },
        vault,
        { load: cacheKey }
      );
    } catch (err) {
      console.log("\n\n");
      console.error("Warning: error loading resource\n\n", id, "\n", resource.path, "\n", err, "\n");
      return null;
    }
  },
};

export async function getKey(store: { subFiles?: boolean }, resource: ParsedResource) {
  const file = await stat(resource.path);
  const key = `${file.mtimeMs}-${file.ctimeMs}-${file.size}`;

  if (store.subFiles && !resource.virtual) {
    const subFilesFolderPath = withoutExtension(resource.path);
    if (subFilesFolderPath !== resource.path && existsSync(subFilesFolderPath)) {
      const allFiles = [...readAllFiles(subFilesFolderPath)].sort();
      const keys = [];
      for (const fileName of allFiles) {
        const file = await stat(fileName);
        keys.push([relative(subFilesFolderPath, fileName), file.mtimeMs, file.ctimeMs, file.size]);
      }

      const dirHash = objectHash(keys);
      return `${key}_sidecars-v2: ${dirHash}`;
    }
  }

  return key;
}
