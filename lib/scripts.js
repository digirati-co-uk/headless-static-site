import { AsyncLocalStorage } from "node:async_hooks";

const registryScopeKey = Symbol.for("iiif-hss.script-registry-scope");
const registryScope = globalThis[registryScopeKey] ??= new AsyncLocalStorage();

export async function captureScriptRegistry(load) {
  const registry = {};
  await registryScope.run(registry, load);
  return registrySnapshot(registry);
}

function ensureRegistry(key) {
  const registry = registryScope.getStore() ?? (globalThis.__hss ??= {});
  return registry[key] ??= [];
}

function upsertById(items, item) {
  if (!item || !item.id) {
    items.push(item);
    return;
  }
  const existingIndex = items.findIndex(
    (entry) => entry && entry.id === item.id,
  );
  if (existingIndex === -1) {
    items.push(item);
    return;
  }
  items[existingIndex] = item;
}

export function extract(config, handler) {
  if (!config) return;
  const extractions = ensureRegistry("extractions");
  upsertById(extractions, {
    invalidate: async () => true,
    ...config,
    handler: handler,
  });
}

export function enrich(config, handler) {
  if (!config || !handler) return;
  const enrichments = ensureRegistry("enrichments");
  upsertById(enrichments, {
    invalidate: async () => true,
    ...config,
    handler: handler,
  });
}

export function linker(config, handler) {
  if (!config || !handler) return;
  const linkers = ensureRegistry("linkers");
  upsertById(linkers, {
    ...config,
    handler: handler,
  });
}

export function rewrite(config) {
  if (!config) return;
  const rewrites = ensureRegistry("rewrites");
  upsertById(rewrites, config);
}

export function generator(config) {
  if (!config) return;
  const generators = ensureRegistry("generators");
  upsertById(generators, config);
}

export function finalizeCollection(config, handler) {
  if (!config || !handler) return;
  upsertById(ensureRegistry("collectionFinalizers"), { ...config, handler });
}


// Snapshot registered script definitions without exposing mutable registry arrays.
export function getScriptRegistry() {
  return registrySnapshot(registryScope.getStore() ?? globalThis.__hss ?? {});
}

function registrySnapshot(registry) {
  return Object.fromEntries(
    ["extractions", "collectionFinalizers", "enrichments", "linkers", "rewrites", "generators"]
      .map((key) => [key, [...(registry[key] || [])]])
  );
}
