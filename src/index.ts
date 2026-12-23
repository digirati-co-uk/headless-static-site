#!/usr/bin/env node

import { deployNetlifyDraft } from "./remote-cache/netlify.ts";
import { useNeutralOrigin } from "./remote-cache/action.ts";
import { cliCache } from "./remote-cache/cli.ts";
import { argv } from "node:process";
import { Command } from "commander";
import { buildCommand, seedCache, previewCache } from "./commands/build";
import { generateCommand } from "./commands/generate.ts";
import { initCommand } from "./commands/init.ts";
import { searchIndexCommand } from "./commands/search-index.ts";
import { serveCommand } from "./commands/serve.ts";
import { validateCommand } from "./commands/validate.ts";
import { warmCommand } from "./commands/warm.ts";

const program = new Command();

program
  .command("build")
  .description("Build headless static site")
  .option("--incremental", "Reuse stable local builds and replay manifest edits (default for full cached builds)")
  .option("--no-incremental", "Run the full pipeline, including all generators and scripts")
  .option("--reuse-inputs <policy>", "Reuse stable full builds under a deterministic JSON input policy")
  .option("--rust-engine <path>", "Use an experimental hss-engine executable (absolute path)")
  .option("--no-cache", "Disable caching")
  .option("--no-extraction-cache", "Recompute cacheable extractions while retaining source caches")
  .option("--no-network-cache", "Disable network request caching")
  .option("-w, --watch", "Watch for changes")
  .option("-s, --scripts <path>", "Build scripts")
  .option("--debug", "Debug")
  .option("--validate", "Validate config before building")
  .option("-e, --exact <path>", "Build single path only")
  .option("-c, --config <path>", "Path to config file")
  .option("--stores <name...>", "Names of stores to build")
  .option("--no-emit", "Disable emitting")
  .option("--no-extract", "Disable extraction")
  .option("--no-enrich", "Disable enrichment")
  .option("--no-client", "Disable client.js building")
  .option("--no-generate", "Disable IIIF generator")
  .option("--no-prefetch", "Skip remote request-cache warm-up")
  .option("--html", "Include HTML in build")
  .option("--python", "Allow python scripts")
  .option("--topics", "Flush topic data to /topics folder")
  .option("-o, --out <path>", "Output path")
  .action((options, command) => buildCommand(options, command, cliCache()));

program
  .command("netlify-draft")
  .description("Submit a completed build to Netlify as an unpublished draft")
  .requiredOption("--site <site>", "Netlify site ID")
  .option("-o, --out <path>", "Completed build directory", ".iiif/build")
  .option("--index <path>", "Additional static index.html")
  .action(async ({ site, out, index }) => {
    const token = process.env.NETLIFY_AUTH_TOKEN;
    if (!token) throw Error("Set NETLIFY_AUTH_TOKEN for draft deployment");
    const html = index ? await (await import("node:fs/promises")).readFile(index) : undefined;
    console.log(JSON.stringify(await deployNetlifyDraft(out, { site, token, index: html })));
  });

const cache = program.command("cache").description("Manage the optional remote cache");
cache.command("status").action(async () => {
  const remote = cliCache();
  if (!remote) return console.log("HSS cache disabled");
  const { name, scope, mode, previews } = await remote.client.status();
  console.log(JSON.stringify({ name, scope, mode, previews: !!previews }));
});
cache
  .command("preview")
  .description("Publish a temporary IIIF preview from a trusted neutral cache baseline")
  .option("-s, --scripts <path>", "Build scripts")
  .option("-o, --out <path>", "Output path used by the baseline")
  .action(async (options) => {
    const remote = cliCache();
    if (!remote) throw Error("Remote cache unavailable");
    await useNeutralOrigin();
    console.log(JSON.stringify(await previewCache({ ...options, ui: false }, remote)));
  });

cache
  .command("seed")
  .description("Publish a stable full build, running the pipeline up to three times if necessary")
  .option("-s, --scripts <path>", "Build scripts")
  .option("-o, --out <path>", "Output path")
  .action(async (options) => {
    const remote = cliCache();
    if (!remote) throw Error("Remote cache unavailable");
    await useNeutralOrigin();
    await seedCache({ ...options, ui: true }, remote);
  });

program
  //
  .command("serve")
  .description("Serve headless static site")
  .option("--no-build", "Build initial assets")
  .option("--no-watch", "Watch for changes")
  .option("-s, --scripts <path>", "Build scripts")
  .option("-c, --config <path>", "Path to config file")
  .action(serveCommand);

program
  //
  .command("generate")
  .description("Run IIIF generators")
  .option("--no-cache", "Disable caching")
  .option("--no-network-cache", "Disable network request caching")
  .option("-s, --scripts <path>", "Build scripts")
  .option("-c, --config <path>", "Path to config file")
  .option("--debug", "Debug generation")
  .action(generateCommand);

program
  //
  .command("warm")
  .description("Warm request cache for remote stores")
  .option("--no-cache", "Disable caching")
  .option("--no-network-cache", "Disable network request caching")
  .option("-c, --config <path>", "Path to config file")
  .option("--stores <name...>", "Names of stores to warm")
  .option("-s, --scripts <path>", "Build scripts")
  .option("--debug", "Debug")
  .action(warmCommand);

program
  //
  .command("validate")
  .description("Validate config")
  .option("-c, --config <path>", "Path to config file")
  .option("-o, --out <path>", "Output path")
  .action(validateCommand);

program
  //
  .command("init")
  .description("Initialize config")
  .action(initCommand);

program
  //
  .command("index")
  .description("Manage search index")
  .option("--typesense", "Index into Typesense index")
  .option("--resource-index <name>", "Validate a combined resource index; with --typesense, upsert its records")
  .option("--iiif-build-dir <path>", "Path to IIIF build directory")
  .option("--frozen-lockfile", "Do not update lock file")
  .option("--check-remote", "Check remote records hashes")
  .action(searchIndexCommand);

await program.parseAsync(argv);
