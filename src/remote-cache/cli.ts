// CLI entrypoint only. Capture transport secrets before loading site modules.
import "dotenv/config";
import { CacheClient } from "./client.ts";
import type { RemoteOptions } from "./build.ts";

const key = process.env.HSS_CACHE_KEY;
delete process.env.HSS_CACHE_KEY;
export function cliCache(): RemoteOptions | undefined {
  if (!key || process.env.HSS_CACHE === "off") return;
  try {
    const client = new CacheClient(key);
    if (!client.enabled) {
      console.warn("HSS cache disabled until service verification keys are pinned.");
      return;
    }
    return {
      client,
      preferLocalForSmallSites: process.env.HSS_CACHE !== "force",
      report: (message) => console.log("HSS cache " + message),
    };
  } catch {
    console.warn("Invalid HSS_CACHE_KEY. Continuing locally.");
  }
}
