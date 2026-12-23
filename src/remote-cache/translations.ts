import { AsyncLocalStorage } from "node:async_hooks";
import { CacheClient, hash } from "./client.ts";

export interface Translation {
  provider: string;
  model: string;
  revision: string;
  sourceLanguage: string;
  targetLanguage: string;
  sourceText: string;
}

export function translationKey(t: Translation) {
  return hash(
    JSON.stringify([
      "iiif-translation-v1",
      t.provider,
      t.model,
      t.revision,
      t.sourceLanguage,
      t.targetLanguage,
      t.sourceText,
    ])
  );
}

// The provider runs locally. Never send the source, an exception or a fallback string.
// Return null on a transient provider failure, even if the UI can display the original.
export function createTranslationCache(key: string | CacheClient) {
  const client = typeof key === "string" ? new CacheClient(key) : key;
  const pending = new Map<string, Promise<string | null>>();
  return (t: Translation, provider: () => Promise<string | null>) => {
    const digest = translationKey(t);
    const active = pending.get(digest);
    if (active) return active;
    const run = async () => {
      let canWrite = false;
      try {
        const hit = await client.translation(digest);
        if (hit !== undefined) return hit;
        canWrite = true;
      } catch {
        /* Offline or denied. Do not try a second network operation. */
      }
      const result = await provider();
      if (canWrite && result?.trim() && !result.includes("\0") && Buffer.byteLength(result) <= 16384) {
        await client.translation(digest, result).catch(() => undefined);
      }
      return result;
    };
    const promise = run().finally(() => pending.delete(digest));
    pending.set(digest, promise);
    return promise;
  };
}

export const buildTranslations = new AsyncLocalStorage<ReturnType<typeof createTranslationCache>>();
