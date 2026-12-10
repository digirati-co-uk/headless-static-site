# iiif-hss

Build and serve a headless static IIIF site from local JSON or remote IIIF resources. Node.js 20 or newer is required.

## Install

```sh
pnpm add iiif-hss
```

## Vite

```ts
import { defineConfig } from "vite";
import { iiifPlugin } from "iiif-hss/vite-plugin";

export default defineConfig({
  plugins: [
    iiifPlugin({
      collection: "https://example.org/iiif/collection.json",
      onBuild(event) {
        console.log(event.type, event);
      },
    }),
  ],
});
```

During development, the IIIF routes are mounted at `/iiif` and the inspection UI is available at `/iiif/_debug/`. Configure local and remote stores in `.iiifrc.yml`, `iiif.config.js`, or an `iiif-config` folder; see [CONFIG.md](./CONFIG.md).

For the complete generated directory and file contract, including conditional outputs and consumption patterns, see [FILE-OUTPUT.md](./FILE-OUTPUT.md).

The Vite-only `onBuild` callback is awaited for production and development builds. It receives `start`, `success`, `error`, or `skipped` events; development events include initial, watched, and debug-triggered rebuilds.

## Programmatic builds

Programmatic callers can inject a fetch-compatible request function. Every build-time network request, including remote stores, pagination, retries, extraction, enrichment, generators, and image services, uses this function. CLI, Vite, and Astro callers continue to use `globalThis.fetch` by default. Vite/Astro integrations also accept an explicit `fetch` option; Astro readers use their existing `fetchFn` option. See [opt-in remote publication checks](./CONFIG.md#opt-in-remote-publication-checks) for guarded requests and strict discovery.

```ts
import { build } from "iiif-hss/library";

await build({ ...options, cacheRoot: "/var/cache/iiif-hss" }, builtIns, {
  fetch: secureFetch,
  async onEvent(event) {
    await persistBuildEvent(event);
  },
});
```

The external cache path includes an HSS cache-format generation as well as output and package versions, so preview builds do not reuse an older implementation's cache layout. Cache I/O failures emit `CACHE_FALLBACK` and retry once with both resource and network caches disabled.

`build()` keeps its existing detailed pipeline return for compatibility and exposes the portable contract as `output.result`. A result with `status: "not-emitted"` is never deployable. Use `readBuildResult()` or `validateBuildOutput()` from `iiif-hss/library` to read and validate an emitted tree; checksum verification is enabled with `{ sha256: true }`.

Already-loaded resources can use the programmatic `iiif-memory` store. Each input accepts `resource` or `url`, plus an optional publishable `inputKey` and `saveToDisk` policy. Supplying both `resource` and its upstream `url` declares a local override. URL fetches and every downstream build request use the injected `fetch`.

## Schema and compatibility policy

Output schemas have canonical `https://iiif-hss.dev/schemas/output-v1/` IDs and are available offline through `iiif-hss/schemas/output-v1/*`. `formatVersion` changes only for incompatible tree or semantic changes. Additive contract changes retain the format version and increment `contractVersion`; consumers must ignore unknown fields. `resultVersion` independently versions the portable programmatic build result. Readers and validators shipped by a release enforce that release's declared contract.

### Delft faceted search example

[examples/vite-delft-search](examples/vite-delft-search/README.md) demonstrates
Vite + React + React InstantSearch with 16 Delft objects, coloured featured
collection facets and the search CLI. Typesense runs on host port 18108.

## Releasing to npm

1. On GitHub, run **Create Release PR** from `main` and select a patch, minor, or major bump. The workflow opens or updates a draft PR from `release/next` with generated release notes.
2. Review the version and notes, mark the PR ready, and approve any pending workflow runs in the PR. Merge it when it is ready to publish.
3. **Release NPM package** builds, tests, and checks the package at the merge commit, publishes it to npm, and creates a matching GitHub release and tag. A pushed `v*` tag also starts a release if it matches the version in `package.json`. Stable versions publish to `latest` and prereleases to `next`.

The [npm trusted publisher](https://www.npmjs.com/package/iiif-hss/access) uses GitHub Actions with organization `digirati-co-uk`, repository `headless-static-site`, workflow `publish.yml`, and **Allow npm publish** enabled. Complete the first publish within two days of creating the connection. See the [npm trusted publishing docs](https://docs.npmjs.com/trusted-publishers/).
