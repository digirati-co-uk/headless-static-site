# Adopting the HSS review fixes in Delft

The canonical work is local on `feature/updates` in HSS. The Delft fixture and
full build use a temporary copy of Delft's application, configuration, scripts,
manifests, and collections. Use the normal Delft dependency update when a
reviewed package is available.

## Local verification

From the HSS root, with dependencies installed in both checkouts:

```sh
pnpm run build
node_bin="$(command -v node)"
stage="$(node benchmarks/stage-delft.mjs ../heritage.tudelft.nl/apps/iiif)"
cd "$stage"
TMPDIR="$stage/.scratch" "$node_bin" --test tests/*.test.js
"$node_bin" node_modules/iiif-hss/build/index.js build --out ./build --scripts ./scripts
"$node_bin" tests/verify-build.js
```

Repeat the build and verifier on the same stage for a warm-cache check. The
script copies inputs before running any build and resolves Delft application
dependencies from the existing dependency installation. Pin the Node binary
before changing directories if your shell picks Node versions by project.

## Current Delft configuration

- Keep the existing built-in allowlist, collection hydration, featured ordering,
  and `output.topicSlugCollisions: merge`. Delft's `flat-manifests` rewrite
  preserves its published manifest slugs when HSS makes destination paths
  relative to the configured source store. Sidecars stay at
  `manifests/<slug>/canvases/<index>/ocr.json`. Affected cached files refresh
  from source through the store's cache key.
- Keep `search.defaultIndex: manifests` and the `featured-part-of` search flag.
  The first featured breadcrumb remains the primary `partOf` and background.
  Shared objects can now appear under every applicable collection facet.
- The library entry point still exports `getManifestImageServices` and ships
  the adjacent build CLI. The dev server retains `X-IIIF-Post-Url` and the
  existing edit route and write methods.

## Optional changes in Delft

1. Move title fallback into a linker that runs before extraction. The existing
   `delft-labels` enrichment runs after `delft-extract-labels` and
   `extract-search-record` regardless of their order across phases. A linker
   can use the same builder logic and return `didChange` so the normalized
   Vault feeds extraction on cold and warm builds. Verify `meta.intlLabel`,
   the published manifest label, and search JSONL for a manifest with an empty
   source label. Use a clean project cache for the first verification.
2. Migrate build-wide collectors to `api.build.metaFiles.saveJson(relativePath,
   value)` or `writeFile(relativePath, buffer)`. The supplied path is relative
   to public `meta/`. For SQLite, create a clean temporary database, close it,
   then stage its bytes as `manifests.db` if Delft keeps that artifact. For each
   converted artifact, remove the corresponding legacy
   `.iiif/cache/files/meta/` copy once. Otherwise the two producers claim the
   same output path. Full HSS builds manage the lifetime of staged artifacts.
   The existing raw `filesDir` API remains available to unmigrated scripts.
3. Consider the built-in label and thumbnail options after comparing their
   generated metadata with Delft's custom scripts. Thumbnail fallback sizes
   are explicit. The multilingual label option adds configured language maps
   and can include collections. Topic extraction now honors the preferred
   language and repeated labels. Delft's project-specific date ranges and
   translations still belong in its scripts.
4. Programmatic scripts registered via `iiif-hss` can inspect a snapshot with
   `getScriptRegistry()`. Build-loaded scripts are scoped to their project.
   Existing tests that import and register Delft scripts directly can continue
   to run through the package entry point.
5. Verify vault action parity before upgrading the HSS IIIF dependency majors.
   Current Delft scripts use their own v4 helpers/parser alongside HSS's
   current versions. An upgrade should exercise local-thumbnail and rewrite
   actions against a real Vault and compare the resulting manifests.

## Verified cold and warm differences

Delft's verifier accepted both builds and both published the same 12,558 paths.
The first cached rerun populated label fields on 237 resources that were empty
on the cold build. The label and full-label values also changed in their search
records. Three manifests gained 1000 × 1000 image dimensions on the cached
rerun (`bandoeng-bandung`, `collection-wall`, `corona-chronicles`). The dimension
difference still needs a project-side diagnosis. The sorted topic values match
across both runs. Use the title-linker change above when exact label parity is
required.
