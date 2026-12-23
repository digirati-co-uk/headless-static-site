#!/usr/bin/env node

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

// Select the native builder before loading the Node pipeline and its plugins.
const args = process.argv.slice(2);
if (args.includes("--blood")) {
  const binary = fileURLToPath(new URL("../native/hss", import.meta.url));
  if (!existsSync(binary)) {
    console.error("Build the native HSS executable first with `pnpm build:blood` in the iiif-hss package.");
    process.exit(1);
  }
  const child = spawnSync(binary, args.filter((arg) => arg !== "--blood"), { stdio: "inherit" });
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}

const entrypoint = new URL("../build/index.js", import.meta.url);

if (!existsSync(entrypoint)) {
  console.error("iiif-hss has not been built yet. Run `pnpm build` in the iiif-hss package directory first.");
  process.exit(1);
}

await import(entrypoint.href);
