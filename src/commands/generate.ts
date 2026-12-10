import fs from "node:fs";
import { join, resolve } from "node:path";
import { cwd } from "node:process";
import { IIIFBuilder } from "@iiif/builder";
import type { Command } from "commander";
import { nasaGenerator } from "../generator/nasa-generator.ts";
import { type IIIFRC, resolveConfigSource } from "../util/get-config.ts";
import { getNodeGlobals } from "../util/get-node-globals.ts";
import type { IIIFGenerator } from "../util/iiif-generator.ts";
import { type LazyValue, lazyValue } from "../util/lazy-value.ts";
import { loadJson } from "../util/load-json.ts";
import { loadScripts } from "../util/load-scripts.ts";
import { makeProgressBar } from "../util/make-progress-bar.ts";
import { resolveNetworkConfig } from "../util/network.ts";
import { createStoreRequestCache } from "../util/store-request-cache.ts";

interface GenerateOptions {
  cwd?: string;
  config?: string;
  scripts?: string;
  debug?: boolean;
  cache?: boolean;
  networkCache?: boolean;
  ui?: boolean;
  fetch?: typeof globalThis.fetch;
}

const defaultGenerators: IIIFGenerator[] = [
  //
  nasaGenerator,
];

export const defaultCacheDir = "./.iiif/_generator";

export async function generateCommand(options: GenerateOptions, command?: Command) {
  await generate(options);
}

export async function generate(options: GenerateOptions, customConfig?: IIIFRC) {
  const workingDirectory = options.cwd || cwd();
  const resolvedConfig = customConfig ? undefined : await resolveConfigSource(options.config, workingDirectory);
  const config = customConfig ?? resolvedConfig?.config;
  if (!config?.generators || !Object.keys(config.generators).length) return;
  const { debug, ui } = options;
  const network = resolveNetworkConfig(config.network);

  const globals = getNodeGlobals(await loadScripts({
    ...options, cwd: workingDirectory, scripts: options.scripts || resolvedConfig?.defaultScriptsPath,
  }));
  const generatorDirectory = join(workingDirectory, defaultCacheDir);
  const allGenerators = [...defaultGenerators, ...globals.generators];

  await fs.promises.mkdir(generatorDirectory, { recursive: true });
  let savingFiles: Promise<any>[] = [];
  const saveJson = (file: string, contents: any) => {
    savingFiles.push(fs.promises.writeFile(file, JSON.stringify(contents, null, 2)));
  };
  const waitSavingFiles = async () => {
    await Promise.all(savingFiles);
    savingFiles = [];
  };

  let totalResources = 0;

  if (config.generators) {
    const generators = Object.keys(config.generators);
    for (const generatorName of generators) {
      const generator = config.generators[generatorName];
      const generatorType = generator.type;
      const generatorConfig = generator.config || {};

      const foundGenerator = allGenerators.find((g) => g.id === generatorType);

      if (!foundGenerator) {
        throw new Error(`Unknown generator type: ${generatorType}`);
      }

      const buildDirectory = generator.output
        ? resolve(workingDirectory, generator.output)
        : join(generatorDirectory, generatorName, "build");
      const cacheDirectory = join(generatorDirectory, generatorName);
      const resourcesDirectory = join(cacheDirectory, "resources");
      const useNetworkCache = options.networkCache ?? true;
      const requestCache = createStoreRequestCache(
        "requests",
        cacheDirectory,
        !useNetworkCache,
        undefined,
        network,
        undefined,
        options.fetch
      );

      await fs.promises.mkdir(cacheDirectory, { recursive: true });
      await fs.promises.mkdir(buildDirectory, { recursive: true });

      const globalCacheFile = join(cacheDirectory, "cache.json");
      const openCache = (path: string) => lazyValue(() => options.cache === false ? Promise.resolve({}) : loadJson(path));
      const globalCache = openCache(globalCacheFile);
      const generatorApi = {
        config: generatorConfig,
        caches: globalCache,
        cacheDirectory,
        saveJson: (file: string, contents: any) => saveJson(join(buildDirectory, file), contents),
        builder: new IIIFBuilder(),
        requestCache,
      };
      const resources = await foundGenerator.prepare(generatorApi);
      const resourceCaches: Record<string, LazyValue<any>> = {};
      const invalidateMap: Record<string, boolean> = {};

      const progress = makeProgressBar(
        `Generating ${generator.type} using ${foundGenerator.name}`,
        resources.length,
        options.ui
      );

      totalResources += resources.length;

      const invalidate = options.cache === false || (foundGenerator.invalidate
        ? await foundGenerator.invalidate(resources, generatorApi)
        : !fs.existsSync(globalCacheFile));
      let globalInvalidate = invalidate;

      for (const resource of resources) {
        if (!resource.id) throw new Error(`Resource ${resource.type} has no id`);
        const resourceCacheFile = join(resourcesDirectory, resource.id, "cache.json");
        resourceCaches[resource.id] = openCache(resourceCacheFile);
        invalidateMap[resource.id] = invalidate || !fs.existsSync(resourceCacheFile) ||
          Boolean(await foundGenerator.invalidateEach?.(resource, generatorApi));
        globalInvalidate ||= invalidateMap[resource.id];
      }

      for (const resource of resources) {
        const shouldRun = invalidate || invalidateMap[resource.id];
        if (!shouldRun) {
          progress.increment();
          continue;
        }

        const resourceCache = resourceCaches[resource.id];
        const resourceDirectory = join(resourcesDirectory, resource.id);
        const generateApi = {
          config: generatorConfig,
          caches: resourceCache,
          cacheDirectory: resourceDirectory,
          saveJson: (file: string, contents: any) => saveJson(join(buildDirectory, file), contents),
          builder: new IIIFBuilder(),
          requestCache,
        };

        await fs.promises.mkdir(resourceDirectory, { recursive: true });

        const response = foundGenerator.generateEach
          ? await foundGenerator.generateEach(resource, buildDirectory, generateApi)
          : { cache: {} };

        const cache = response.cache || {};

        progress.increment();
        saveJson(join(resourceDirectory, "cache.json"), cache);
      }
      await waitSavingFiles();

      if (globalInvalidate) {
        const response = await foundGenerator.generate?.(resources, cacheDirectory, generatorApi);
        saveJson(globalCacheFile, response?.cache || {});
      }
      await waitSavingFiles();

      if (foundGenerator.postGenerate) {
        await foundGenerator.postGenerate(resources, cacheDirectory, generatorApi);
      }

      await waitSavingFiles();
      progress.stop();
    }
    if (debug) {
      console.log(`Generated ${totalResources} resources`);
    }
  }
}
