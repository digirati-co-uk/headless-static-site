import { readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isSafeOutputPath } from "../output-validation.ts";
import { parse } from "yaml";
import { z } from "zod";
import type { RustEngine } from "../util/rust-engine.ts";
import type { BuildOptions } from "../commands/build.ts";
import { OUTPUT_FORMAT_VERSION, OUTPUT_CONTRACT_VERSION } from "../output-contract.ts";
import packageJson from "../../package.json";
import { concurrent, hash } from "./client.ts";
import { neutral } from "./packs.ts";

const envName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .refine((name) => !/(?:SECRET|TOKEN|PASSWORD|KEY|HSS_CACHE)/i.test(name));
const contract = z
  .object({
    version: z.literal(1),
    deterministic: z.literal(true),
    environment: z.array(envName),
    portableEdits: z
      .object({
        baseline: z.string().regex(/^[a-zA-Z0-9._-]{1,128}$/),
        roots: z.array(z.string().refine(isSafeOutputPath)).min(1),
        collectors: z.array(z.string().min(1)),
      })
      .strict()
      .optional(),
    baseUrlEnv: z.enum(["IIIF_PREVIEW_URL", "IIIF_URL", "SERVER_URL"]).optional(),
  })
  .strict();

export const contractName = "hss-cache.json";

// Only called by the single-use CLI on an explicit seed or preview request.
export async function useNeutralOrigin() {
  if (!existsSync(contractName)) return;
  const policy = contract.parse(JSON.parse(await readFile(contractName, "utf8")));
  if (policy.baseUrlEnv) process.env[policy.baseUrlEnv] = neutral;
}
export function inside(root: string, path: string) {
  const name = relative(root, path);
  return name !== "" && name !== ".." && !name.startsWith(".." + sep) && !isAbsolute(name);
}
async function eligibility(root: string, options: BuildOptions) {
  if (
    options.config ||
    options.python ||
    options.html ||
    options.watch ||
    options.debug ||
    options.topics ||
    options.client === false ||
    options.enrich === false ||
    options.extract === false ||
    options.extractionCache === false ||
    options.networkCache === false ||
    options.exact ||
    options.stores?.length
  )
    return;
  if (options.scripts && (!inside(root, resolve(root, options.scripts)) || isAbsolute(options.scripts))) return;
  const file = join(root, contractName);
  // Arbitrary JS must explicitly attest that dependencies are local or pinned
  // and all effects of the base URL are literal, generated JSON strings.
  if (existsSync(file)) return contract.parse(JSON.parse(await readFile(file, "utf8")));
  // Default to a narrow declarative subset. Never evaluate JS to decide a hit.
  if (options.scripts || existsSync(join(root, "scripts")) || existsSync(join(root, "iiif-config"))) return;
  const config = join(root, ".iiifrc.yml");
  if (!existsSync(config)) return;
  const site = parse(await readFile(config, "utf8"));
  if (
    !site?.stores ||
    !site.server?.url ||
    site.generators ||
    site.scripts ||
    site.builtInScripts ||
    !Array.isArray(site.run) ||
    site.run.some((step: unknown) => step !== "flat-manifests") ||
    Object.values(site.stores).some(
      (s: any) => s?.type !== "iiif-json" || s.run || typeof s.path !== "string" || !inside(root, resolve(root, s.path))
    )
  )
    return;
  return contract.parse({ version: 1, deterministic: true, environment: [] });
}

export async function actionKey(
  root: string,
  output: string,
  options: BuildOptions,
  entries: [string, string][],
  engine?: RustEngine
) {
  if (!inside(root, output) || isAbsolute(options.out ?? "") || !["darwin", "linux"].includes(process.platform)) return;
  const policy = await eligibility(root, options);
  if (!policy) return;
  const base = policy.baseUrlEnv ? process.env[policy.baseUrlEnv]?.replace(/\/+$/, "") : undefined;
  // Restrict expansion to a literal URL which needs no JSON escaping.
  if (
    policy.baseUrlEnv &&
    (!base ||
      base.length > 512 ||
      !/^https?:\/\/[a-zA-Z0-9.-]+(?::\d+)?(?:\/[a-zA-Z0-9._~-]+)*$/.test(base) ||
      new URL(base).origin + new URL(base).pathname.replace(/\/$/, "") !== base)
  )
    return;
  const names = [
    ...new Set([
      "IIIF_URL",
      "IIIF_PREVIEW_URL",
      "SERVER_URL",
      "NODE_ENV",
      "TZ",
      "LANG",
      "LC_ALL",
      ...policy.environment,
    ]),
  ].sort();
  const env = names.filter((name) => name !== policy.baseUrlEnv).map((name) => [name, process.env[name]]);
  const files = new Map<string, string>();
  const portable = !!policy.baseUrlEnv;
  const edits = policy.portableEdits && {
    collectors: policy.portableEdits.collectors,
    hashes: new Map<string, string>(),
  };
  const inputs: { path: string; name: string; digest: string }[] = [];
  for (const [path, stamp] of new Map(entries)) {
    const name = relative(root, path).split(sep).join("/");
    if (/(^|\/)\.npmrc$/.test(name)) continue;
    if (/(^|\/)\.env(?:\.|$)/.test(name)) throw Error("Undeclared environment file");
    if (stamp.startsWith("d/")) files.set(name, "directory");
    else inputs.push({ path, name, digest: "" });
  }
  if (engine) {
    const digests = await engine.hashInputs(
      inputs.map((i) => i.path),
      portable
    );
    inputs.forEach((input, i) => (input.digest = digests[i]));
  } else {
    await concurrent(
      inputs,
      async (input) => {
        if ((await stat(input.path)).size > 128 * 1024 * 1024) throw Error("Large input");
        const bytes = await readFile(input.path);
        if (portable && bytes.includes("hss-portable.invalid")) throw Error("Reserved URL in source");
        input.digest = hash(bytes);
      },
      16
    );
  }
  // File membership is always in the key. Only an explicit seed may
  // supply the omitted hashes, and only indexed changes can replay.
  for (const { name, digest } of inputs) {
    if (edits && name.endsWith(".json") && policy.portableEdits!.roots.some((dir) => name.startsWith(dir + "/"))) {
      edits.hashes.set(name, digest);
      files.set(name, "indexed");
    } else files.set(name, digest);
  }
  const { cwd: _, ui: _ui, rustEngine: _binary, ...settings } = options;
  const action = hash(
    JSON.stringify([
      edits ? "hss-portable-edits-v1" : "hss-snapshot-v1",
      OUTPUT_FORMAT_VERSION,
      OUTPUT_CONTRACT_VERSION,
      packageJson.version,
      process.version,
      engine ? "rust" : "node",
      process.platform,
      process.arch,
      Intl.DateTimeFormat().resolvedOptions().timeZone,
      relative(root, output),
      Object.entries(settings)
        .filter(
          ([name, v]) =>
            v !== undefined &&
            !(
              v === true &&
              [
                "emit",
                "cache",
                "client",
                "enrich",
                "extract",
                "generate",
                "networkCache",
                "extractionCache",
                "prefetch",
              ].includes(name)
            )
        )
        .sort(),
      env,
      [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ])
  );
  // A network round trip alone can exceed a tiny local build. Keep the
  // heuristic to small flat JSON projects without user code or remote stores.
  let smallSite = false;
  if (
    edits &&
    inputs.length <= 64 &&
    !options.scripts &&
    !existsSync(join(root, "scripts")) &&
    existsSync(join(root, ".iiifrc.yml"))
  ) {
    const config = parse(await readFile(join(root, ".iiifrc.yml"), "utf8"));
    const size = entries.reduce(
      (total, [, stamp]) => total + (stamp.startsWith("f/") ? Number(stamp.split("/")[engine ? 3 : 4]) : 0),
      0
    );
    smallSite =
      size <= 4 * 1024 * 1024 &&
      config?.run?.length === 1 &&
      config.run[0] === "flat-manifests" &&
      !!config.stores &&
      Object.values(config.stores).every((s: any) => s?.type === "iiif-json" && !s.run) &&
      !config.generators &&
      !config.scripts &&
      !config.builtInScripts;
  }
  return { action, base, edits, smallSite, canPublish: !portable || base === neutral };
}
