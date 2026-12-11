import { getScriptRegistry, type ScriptRegistry } from "../../lib/scripts.js";

function mergeRegistrations<T extends { id: string }>(items: T[]) {
  return [...new Map(items.map((item) => [item.id, item])).values()];
}

export function getNodeGlobals(projectRegistries: ScriptRegistry[] = []): ScriptRegistry {
  const registries = [getScriptRegistry(), ...projectRegistries];
  return {
    collectionFinalizers: mergeRegistrations(registries.flatMap((registry) => registry.collectionFinalizers)),
    extractions: mergeRegistrations(registries.flatMap((registry) => registry.extractions)),
    enrichments: mergeRegistrations(registries.flatMap((registry) => registry.enrichments)),
    linkers: mergeRegistrations(registries.flatMap((registry) => registry.linkers)),
    rewrites: mergeRegistrations(registries.flatMap((registry) => registry.rewrites)),
    generators: mergeRegistrations(registries.flatMap((registry) => registry.generators)),
  };
}
