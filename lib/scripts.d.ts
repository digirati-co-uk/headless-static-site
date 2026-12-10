import type { CollectionFinalizer } from "../src/util/finalize-collection.js";
import type { Enrichment } from "../src/util/enrich.js";
import type { Extraction } from "../src/util/extract.js";
import type { IIIFGenerator } from "../src/util/iiif-generator.js";
import type { Linker } from "../src/util/linker.js";
import type { Rewrite } from "../src/util/rewrite.js";

declare global {
  namespace __hss {
    let extractions: Extraction[] | undefined;
    let collectionFinalizers: CollectionFinalizer[] | undefined;
    let enrichments: Enrichment[] | undefined;
    let linkers: Linker[] | undefined;
    let rewrites: Rewrite[] | undefined;
    let generators: IIIFGenerator[] | undefined;
  }
}

export function extract<Config = any, Temp = any>(
  config: Omit<Extraction<Config, Temp>, "handler" | "invalidate"> & {
    invalidate?: Extraction<Config, Temp>["invalidate"];
  },
  handler: Extraction<Config, Temp>["handler"]
): void;

export function enrich<Config = any, Temp = any>(
  config: Omit<Enrichment<Config, Temp>, "handler" | "invalidate"> & {
    invalidate?: Enrichment<Config, Temp>["invalidate"];
  },
  handler: Enrichment<Config, Temp>["handler"]
): void;

export function linker<Config = any>(
  config: Omit<Linker<Config>, "handler" | "invalidate"> & {
    invalidate?: Linker<Config>["invalidate"];
  },
  handler: Linker<Config>["handler"]
): void;

export function rewrite(config: Rewrite): void;

export function generator<Config = any, Temp = any>(config: IIIFGenerator<Temp, Config>): void;

export function finalizeCollection<Config = any>(
  config: Omit<CollectionFinalizer<Config>, "handler">,
  handler: CollectionFinalizer<Config>["handler"]
): void;


export interface ScriptRegistry {
  extractions: Extraction[];
  collectionFinalizers: CollectionFinalizer[];
  enrichments: Enrichment[];
  linkers: Linker[];
  rewrites: Rewrite[];
  generators: IIIFGenerator[];
}
export function getScriptRegistry(): ScriptRegistry;
/** @internal */
export function captureScriptRegistry(load: () => Promise<unknown>): Promise<ScriptRegistry>;
