# IIIF HSS config files

This package supports two config styles:

1. A single root config file (`.iiifrc.yml`, `.iiifrc.yaml`, `iiif.config.js`, or `iiif.config.ts`)
2. A folder config (`iiif-config/`) with split files

When both exist, root files win over `iiif-config/`.

## JSON Schemas

These schemas are in `./schemas`:

- `schemas/iiif-hss.root-config.schema.json`
- `schemas/iiif-hss.store.schema.json`
- `schemas/iiif-hss.plugin-config.schema.json`

They currently use a placeholder hosted ID:

- `https://schemas.example.org/iiif-hss/...`

Replace that host/path with your final location before publishing.

## 1) Root config file (`.iiifrc.yml` / `iiif-config/config.yml`)

Use `schemas/iiif-hss.root-config.schema.json`.

Typical keys:

- `server`
- `run`
- `builtInScripts`
- `generators`
- `stores`
- `slugs`
- `config`
- `collections`
- `search`
- `network`
- `concurrency`
- `fileTemplates`
- `output`

A project script with the same ID as a built-in replaces that built-in within
its script kind (extraction, enrichment, rewrite, linker or collection finalizer).
Only the replacement is available to `run`, store-level lookup and lifecycle
hooks. The whole registration is replaced: types, `alwaysRun`, configuration and
handlers are not inherited. Default run lists still refer to the same ID, so a
replacement also works without adding an explicit `run` entry. Repeated project
registrations use the latest registration for that ID. IDs in different script
kinds remain independent.

Set `builtInScripts: false` to use only project scripts from the scripts directory, or pass an array of built-in script IDs (for example `builtInScripts: ["collection-item-order", "collection-thumbnail", "featured-part-of"]`) to opt into specific built-in steps while owning the rest locally.
Disabling built-ins removes unselected built-in extractions (including runtime hints), enrichments, rewrites,
linkers and collection finalizers, and disables the default run list. Select project scripts explicitly in
`run` or each store's `run` (when `run` is omitted with an array `builtInScripts`, those listed built-ins run by default). Within each build phase, scripts run in `run` order;
store-only steps follow the global steps. Projects using runtime helpers should provide their own
`extract-runtime-hints` step (or include it in `builtInScripts`) to emit `hss:runtime` metadata.

Production output omits source store configuration, editable source paths, and overrides by default. Opt in only when those operational details are safe to publish:

```yaml
output:
  includeSourceConfig: true
  includeDebugMetadata: true
```

Per-Manifest Canvas indexes are also disabled by default because they can add significantly to large builds. Enable them when clients use `getCanvasIndex(slug)`:

```yaml
output:
  includeCanvasIndex: true
```

Topic labels that normalize to the same URL fail by default. For legacy datasets,
`output.topicSlugCollisions: merge` combines their resources into one topic collection,
deduplicates members, and records alternate labels in the topic metadata's `aliases`.
The first label in sorted order is displayed; raw indices and search facets retain
the original labels. Topic type collisions still fail.

YAML example:

```yaml
$schema: https://schemas.example.org/iiif-hss/iiif-hss.root-config.schema.json

stores:
  local:
    type: iiif-json
    path: ./content
```

Set `collections.index.items` to replace the root collection's default items with
collection or manifest slugs in the given order. Other collection customisations
still apply. Omit `items` to keep the defaults, or use `items: []` for an empty
index. Unknown slugs fail the build. Generated collection slugs such as `topics`,
`manifests`, `collections`, and `stores/<store-id>` can also be included.

```yaml
collections:
  index:
    label:
      en: [Featured items]
    items:
      - stores/local
      - my-manifest
```

## 2) Store files (`iiif-config/stores/*.json`)

Use `schemas/iiif-hss.store.schema.json`.

Supported store types:

- `iiif-json`
- `iiif-remote`

Important: `remote-json` is not a supported type.

Remote store example:

```json
{
  "$schema": "https://schemas.example.org/iiif-hss/iiif-hss.store.schema.json",
  "type": "iiif-remote",
  "url": "https://example.org/iiif/collection.json",
  "network": {
    "concurrency": 1,
    "minDelayMs": 300,
    "maxRetries": 6
  },
  "slugTemplate": {
    "type": "Manifest",
    "domain": "example.org",
    "prefix": "/iiif/manifests/",
    "suffix": "-manifest.json"
  }
}
```

`network` can also be set globally in root config. Useful options are:

- `prefetch` (default `true`) - run warm-up automatically in `iiif-hss build`
- `concurrency` - max concurrent remote fetches
- `minDelayMs` - minimum delay between request starts
- `maxRetries`, `baseDelayMs`, `maxDelayMs`, `retryStatuses`, `respectRetryAfter`

CLI:

- `iiif-hss warm` warms the remote request cache
- `iiif-hss build --no-prefetch` skips warm-up for one run

`slugTemplate` can be inline on the store (object or array). `slugTemplates` still works for referencing entries from top-level `slugs`.

Local store example:

```json
{
  "$schema": "https://schemas.example.org/iiif-hss/iiif-hss.store.schema.json",
  "type": "iiif-json",
  "path": "./content",
  "pattern": "**/*.json"
}
```

## 3) Nested store files (`iiif-config/stores/<name>/_store.json`)

Use the same store schema: `schemas/iiif-hss.store.schema.json`.

For nested `iiif-json` stores, if `path` is omitted, it defaults to:

- `iiif-config/stores/<name>/manifests`

## 4) Plugin config fragments (`iiif-config/config/*.json`)

Use `schemas/iiif-hss.plugin-config.schema.json`.

These files are mounted into `config.<fileName>` and are intentionally plugin-specific, so the schema only enforces valid object JSON.

## Featured collections

Configure `collections.featured` to emit `featured/collection.json`. It gathers
Collections whose final, explicitly authored `behavior` includes `hss:featured`.
Source IIIF, folder declarations (`collection.json`, `collection.yml`,
`collection.yaml` and their `_collection` equivalents), and ordinary collection
enrichment can supply that marker. Inherited behaviours do not select children.

```yaml
collections:
  featured:
    label: { en: [Collections] }
    summary: { en: [Explore our collections.] }
    thumbnail:
      - id: https://example.org/images/collections.jpg
        type: Image
  index:
    items: [featured, manifests]
```

Automatic selection sorts by label, then slug. Optional `collections.featured.items`
replaces it with collection slugs in your chosen order; unmarked collections can
be included. An empty list produces an empty collection. Unknown, duplicate,
Manifest and self-referencing (`featured`) selections fail the build. Omit the
whole `featured` configuration to disable this output. The slug `featured` is
reserved while it is enabled.

```yaml
collections:
  featured:
    items:
      - collections/academic-heritage
      - collections/printed-works
```

Sections embed their immediate members as rich cards, including label, summary,
thumbnail, custom behaviours, metadata and direct collection counts. Cards do not
embed further descendants or Manifest canvases. Update card/section descriptions
on the source collection or through enrichment, not in page configuration. Custom
behaviours can drive frontend styles; HSS only interprets `hss:featured` for selection.
Generated topic/store aggregate collections are selected after construction and
can carry behaviours via their existing configuration; they do not run through
ordinary collection enrichment.

### Hydrating other collections

Use `collections.hydrate` to give selected collection documents the same extra
level of member embedding as featured output:

```yaml
collections:
  hydrate:
    - collections/archive
    - topics/subject/science
    # - "" # The root index, if needed.
```

Each selected document embeds its child collections' immediate members. Deeper
collections remain references, and manifest canvases are never embedded. Existing
member order is preserved. Selecting both a parent and a child hydrates each
output independently; it does not recursively expand the parent's output.

Hydration runs after collection finalizers, so it uses their final labels,
backgrounds, thumbnails, breadcrumbs and membership. It does not require a `run`
entry or create new collections. `meta/resources.json` remains a snippet registry.
Featured output keeps its existing automatic embedding without appearing in this
list. Remove a slug to restore normal references on the next build.

Entries are exact output slugs. Unknown slugs, manifests, duplicate entries and
remote collections without a local output document fail clearly. Existing
external member references remain references; hydration makes no network requests.
Like finalization, hydration runs only on full emitting builds, not partial builds.

### Late collection finalizers

Collection finalizers run after all output collections (including folders, topics,
stores, the root index and featured collections) exist, before files are saved and
hashed. Enable them in the project-level `run` list, in execution order. They run
on every full emitting build, including cached/dev builds; partial (`exact` or
store-filtered) builds and builds without emission skip this phase. Store-level
`run`/`skip` do not select finalizers because they operate on the site-wide graph.
Remote collections without a local output document are not finalized or fetched.

The default run list includes `collection-item-order` and `collection-thumbnail`.
Projects with an explicit `run` list select them explicitly, in this order:

```yaml
run:
  # Keep your existing extraction/enrichment and membership-editing steps.
  - collection-item-order
  - collection-thumbnail
  - featured-part-of
config:
  collection-item-order:
    language: en
    byCollection:
      collections/archive: label
      stores/local: source
      collections/curated: preserve
```

`collection-item-order` preserves authored member order and explicit root/featured
lists by default. Generated aggregates retain their source-order, label-order or
mixed root-index policy. Exact-slug `byCollection` rules override those defaults;
use `""` for the root index. Modes are `label`, `source` and `preserve`. Unknown
collections or modes fail the build. Label ordering uses `Intl.Collator`, defaults
to English, prefers the requested language, and breaks ties by slug/ID. Source
ordering uses the original build resource order, with slug/ID fallback for members
without an ordinal. Topic-key and registry-key construction order is unchanged.

`collection-thumbnail` preserves explicit thumbnails and otherwise chooses the
first available member image in finalized order, following nested local collections
without a depth limit. Manifest/external references contribute existing thumbnails;
this step makes no network requests. Cycles are guarded, image-free collections
remain without a thumbnail, and featured/root/topic/store aggregates can now
inherit thumbnails too. The fallback uses one image, preserving its properties;
explicit thumbnail arrays are retained in full.

When this step runs, earlier collection-item thumbnail fallback is disabled and
legacy cached metadata marked `hss:thumbnail.source: collection-item` is ignored
for output thumbnail selection. `extract-collection-thumbnail` remains available
(and in the default extraction list) for its existing metadata consumers, including
search and debug tools; it no longer determines final collection thumbnails in
these builds. Its metadata/search results still describe the earlier extraction
phase, not later membership edits. Explicit metadata overrides with other thumbnail
sources and authored topic YAML remain authoritative.

Builds omitting the new steps retain legacy behavior. Partial and non-emitting
builds retain their earlier extraction/emission behavior. `builtInScripts: false`
disables the built-ins. No finalizers are silently appended to an explicit run
list. Put membership edits and renames before ordering, and ordering before
thumbnail fallback and breadcrumbs. To change a derived thumbnail, edit the
membership before selection; to force an image, set `thumbnail` explicitly.

`featured-part-of` is separately opt-in:

```yaml
run:
  - folder-collections
  - featured-part-of
collections:
  featured:
    items: [collections/archive]
```

It follows the complete collection graph starting at `featured`, beyond featured
output's two embedded levels. For a path Featured → A → B → C, C receives:

```json
{
  "partOf": [
    { "id": "https://example.org/iiif/featured/collection.json", "type": "Collection", "label": { "en": ["Featured"] }, "hss:slug": "featured" },
    { "id": "https://example.org/iiif/collections/a/collection.json", "type": "Collection", "label": { "en": ["A"] }, "hss:slug": "collections/a" },
    { "id": "https://example.org/iiif/collections/b/collection.json", "type": "Collection", "label": { "en": ["B"] }, "hss:slug": "collections/b" }
  ]
}
```

Ancestors are ordered root-first, excluding the current collection. Each ancestor
also includes its `background` value when present; later finalizers can add, change
or remove that colour and the breadcrumb references are updated. The step
replaces authored `partOf` on reachable descendants with one breadcrumb path.
Shared descendants use the first depth-first path encountered; cycles are skipped.
Unreachable collections, the featured root and manifests retain their existing
metadata. No featured output means no breadcrumb changes. This is a site-navigation
convention on `partOf`, rather than a list of only immediate IIIF parents.

To also add these breadcrumbs to existing collection and manifest search records,
enable `searchRecords` (off by default):

```yaml
run:
  - extract-search-record
  - featured-part-of
search:
  indexNames: [manifests]
config:
  featured-part-of:
    searchRecords: true
    searchRecordMode: full # default; top-level keeps only the featured section
```

When enabled, the script adds three search fields:

- `partOf`: the full ordered ancestor objects, including `featured` and, for
  manifests, their containing collection. Use the last entry's label for a result's
  collection badge. `searchRecordMode: top-level` keeps only the collection directly
  under `featured` in this field; it does not change the other two fields.
- `background`: the colour of the collection directly under `featured`, regardless
  of colours on deeper collections or the resource itself. Omitted when that section
  has no string `background`, or the manifest is directly under `featured`.
- `collectionSlugs`: the full collection path as slugs, excluding `featured`.
  Collection records also include their own slug. This is a `string[]` facet for
  filtering and counting at any level, independent of `searchRecordMode`.

For Featured → Heritage (yellow) → Astronomy (purple) → Object, the object keeps
Astronomy's label in `partOf`, has a yellow `background`, and has
`collectionSlugs: ["collections/heritage", "collections/heritage/astronomy"]`.
The last breadcrumb's own background remains purple; use the record's `background`
for the result badge to match the featured section.

The `manifests` schema declares these fields automatically. `partOf` and `background`
are stored display fields (`index: false`); `collectionSlugs` is indexed with
`facet: true`. Custom index schemas need equivalent declarations.
For an object-only results screen, use `filter_by: "type:=Manifest"` and
`facet_by: "collectionSlugs"`. To select Heritage, add
`collectionSlugs:=collections/heritage` to the filter with `&&`. Join facet slugs to
`featured/collection.json` for sidebar ordering, labels and colours. Use search
facet counts for the numbers, not IIIF immediate-member counts. The client chooses
whether facet counts include or exclude the currently selected collection filter.

Collection-document breadcrumbs keep their full paths in both modes; manifest
and canvas documents are unchanged. Shared resources receive one path. Missing
search records are skipped. Cached rebuilds recalculate the fields when membership,
colour or settings change. Turning `searchRecords` off restores extraction output.
Place steps that edit membership or breadcrumb metadata before `featured-part-of`
so the search records reflect those edits.

Register your own finalizer from a JS/TS file in the configured scripts directory:

```js
import { finalizeCollection } from "iiif-hss";

finalizeCollection(
  { id: "collection-style", name: "Collection style" },
  (collection, { slug, collections }, config) => {
    if (slug === "collections/archive") collection.background = config.background;
  }
);
```

Select `collection-style` in `run` and put its options under
`config.collection-style` (for example `background: "#f00"`). The handler receives
mutable output JSON, an API with `slug`, `collections` (keyed by slug; root index
uses `""`) and the project `config`, plus the step's options as its third argument.
The API also exposes read-only `sourceOrder` and `orderPolicies` maps for display
policies; they contain no source filesystem paths and are not emitted into IIIF.
Optional `configure(api, options)` runs once and supplies the handler's third
argument; optional `close(options)` runs after the step, including handler failures.
Programmatic builds can supply `BuildBuiltIns.collectionFinalizers`.

Edit the collection document once. The phase propagates metadata additions,
changes and deletions to collection references in aggregate output and
`meta/resources.json`. Membership edits refresh counts and the immediate members
of embedded featured sections, without embedding their descendants. Identity
(`id`, `type`, `hss:slug`) must remain unchanged; routing and resource creation
belong to earlier phases. This phase does not rerun extraction or modify manifest documents. Put membership-editing steps before `featured-part-of`
so breadcrumbs reflect the final hierarchy.

### Search records during finalization

Finalizers receive `searchRecords`, a map keyed by resource slug containing mutable
search records for both collections and manifests. Edit fields on an existing
record with `searchRecords.get(slug)`; missing records are not synthesized. The
map's membership and each record's `id` and `slug` must stay unchanged.

Individual `search-record.json` files and standard combined `meta/search/*.jsonl`
indexes are published after finalization. Declare additional indexed fields in the
finalizer's `search` schema, just as for extraction/enrichment scripts. Collection
metadata edits do not automatically change search fields; edit the record explicitly.

For example, this marks every descendant of the featured collection, including
manifests below the embedded depth:

```js
import { finalizeCollection } from "iiif-hss";

finalizeCollection(
  {
    id: "featured-search",
    name: "Featured search",
    search: {
      manifests: {
        schema: {
          fields: [{ name: "featured", type: "bool", optional: true, facet: true }],
        },
      },
    },
  },
  (collection, { slug, collections, searchRecords }) => {
    if (slug !== "featured") return;
    const pending = [...(collection.items || [])];
    const visited = new Set();
    while (pending.length) {
      const item = pending.pop();
      const memberSlug = item["hss:slug"];
      if (visited.has(memberSlug)) continue;
      visited.add(memberSlug);
      const record = searchRecords.get(memberSlug);
      if (record) record.featured = true;
      pending.push(...(collections[memberSlug]?.items || []));
    }
  }
);
```

Enable `extract-search-record` and `featured-search` in `run`, with
`search.indexNames: ["manifests"]`. Place membership-editing finalizers before
`featured-search`. Records are detached from extraction caches, so cached rebuilds
start clean when membership changes or the finalizer is disabled. Existing search
emission options still apply. Canvas records, extraction topic indexes and files
published independently by custom exporters are unaffected.

### Folder collection authoring

Folder declarations may be named `collection.json`, `collection.yml`,
`collection.yaml`, `_collection.json`, `_collection.yml` or `_collection.yaml`.
They are discovered independently of a JSON-only store pattern, including when
`subFiles: true`. Only one declaration may define a folder. Declarations support
arbitrary properties, including custom fields such as `background`, alongside
IIIF `label`, `summary`, `thumbnail`, `behavior`, `metadata` and `items`; strings in
labels/summaries/metadata become language maps. IDs are generated when omitted;
existing IDs are preserved internally and rewritten to public output URLs.
Presentation 2 declarations are upgraded to Presentation 3. Custom properties
are preserved in emitted resources and collection/index snippets, including
properties in ordinary manifest JSON. Snippets omit resource bodies (`items`,
`annotations`, `structures`) and the JSON-LD context; generated public IDs and
`hss:slug` still follow the configured output routing.

```yaml
label: Scientific instruments
background: "#f00" # Quote colours: an unquoted # starts a YAML comment.
summary: Instruments used in teaching and research.
behavior:
  - hss:featured
  - https://example.org/behaviors/theme-yellow
metadata:
  - label: Objects in collection
    value: '56'
thumbnail:
  - id: https://example.org/images/instruments.jpg
    type: Image
items:
  - manifests/telescope
  - collections/teaching
  - id: https://example.org/external/collection.json
    type: Collection
    label: { en: [External collection] }
```

Folder collections materialise before extraction/enrichment. Both explicit and
implicit folders use configured store `base`/`destination` slug rules, or
`collections/<relative-folder>` when neither is configured. A store-root
declaration defaults to `collections/<store-id>` to avoid the generated collection
index. Existing collection rewrites apply afterwards. `customMap` labels take
precedence over sidecar labels; absent authored labels fall back to the folder
name. Automatic generation respects the folder extraction's enable, depth and
ignore settings; explicit sidecars are authored resources even if automatic
folder grouping is disabled.

Folder collections merge authored `items`, direct resources and immediate child
folder collections, in that order. Discovery is sorted by source path; duplicate
IIIF IDs keep their first entry. Slug strings resolve after all stores and rewrites,
so they can reference local, remote or in-memory resources in any store order.
Unknown slugs, invalid entries and self-references fail clearly. External IIIF
reference objects do not import or fetch content. Slugs must identify parsed source
resources; later-generated aggregates such as topics/featured are not available here.

An authored folder discovers implicit descendant collections even without enabling
`folder-collections`; configured ignore/depth limits still apply. Empty collections
are supported with an explicit declaration. Ordinary collection enrichment can
populate or sort their items without changing the source files. Sidecars and source resource changes are
picked up by normal builds and watch mode. If an automatic folder shares its final
slug with an authored collection inside that folder (or an adjacent JSON file with
the same name), the authored collection supplies the membership and metadata.
Generated parents link to that collection without appending unlisted folder items.
Explicit sidecar conflicts and unrelated generated slug collisions still fail.

See [the composable stores example](examples/vite-collections/README.md) for both
client folder layouts, eight separately configured recipes and build verification.

See [the Vite featured homepage example](examples/vite-featured/README.md) for a
working page, authoring examples and one runnable build verification script.

### Built-in extraction options

Select steps in `run` or `stores.<store>.run`. Set their options in `config` or
override them for one store under `stores.<store>.config`.

```yaml
config:
  extract-thumbnail:
    width: 1080
    dereference: true
    fallbackSizes: [{ width: 256 }]
  extract-label-string:
    language: nl
    includeCollections: true
    includeInternational: true
  extract-topics:
    language: nl
    translate: false
    commaSeparated: [material]
    topicTypes:
      material: [Materiaal, Material]
```

- `extract-thumbnail` defaults to requesting a 256 × 256 thumbnail for a Manifest.
  When set, `width` also sets the default `height`. `fallbackSizes` tries the primary
  size and the listed sizes in order, accepting candidates that fit within each
  size. If none fit, ordinary thumbnail selection applies at the primary size.
  `dereference: true` lets the step load Image API details through the build's
  configured fetch and network cache.
- `extract-label-string` defaults to writing a Manifest's first label as
  `meta.label`. Set `language` to select a specific language.
  `includeCollections` extends extraction to Collections, and
  `includeInternational` publishes the source language maps as `meta.intlLabel`
  and `meta.intlSummary` when present.
- `extract-topics` groups metadata labels defined in `topicTypes`. Each topic can
  name one label or an array of labels. Repeated fields contribute all values in
  the preferred language, with language-neutral or available values as fallbacks.
  `commaSeparated` splits values for the specified topic types. Terms retain
  their first occurrence. The default language is English, with label translation
  enabled. Set `translate: false` for offline builds or when metadata labels
  already match the configured names.

### Build performance controls

`output.includeResourceDescriptors` defaults to `false`. Enable it when debugging
per-resource artifact ownership or using caller `inputKey` correlation:

```yaml
output:
  includeResourceDescriptors: true
concurrency:
  load: 4
```

Enabling descriptors emits a warning about additional processing and output size.
The dev server and standard HSS clients do not need them; output validation checks
them when present. Disabling the flag removes stale descriptors in dev/partial
output too. `concurrency.load` bounds simultaneous resource loads and local JSON
reads (default at most four, respecting a lower `concurrency.io`). Source order is
preserved; set it to `1` for a custom store requiring serial loads.

The programmatic `build()` return value includes `timings` in milliseconds, with
phase durations and separate `copy-preflight`, `writes`, `copies`, `inventory` and
`descriptors` timings. The output contract in `meta/build.json` stays focused on
published files. Run `node benchmarks/build.mjs --cwd <fixture> --report <report.json>`
after building HSS to record a benchmark. `--no-cache` disables resource-cache
reuse; it does not clear OS caches or delete the fixture cache.

Folder collections retain their cache-file timestamps when final membership and
metadata are unchanged. Aggregate collections and featured cards still rebuild,
so changes to referenced objects are reflected without a dependency graph.
Delft-owned steps that always invalidate still run. This is not a full incremental
pipeline: production builds still recreate output to remove deleted resources.

To disable a project-owned SQLite step, remove `manifest-sqlite` from its `run`
lists. It is already absent from HSS's default steps. The benchmark's
`--no-sqlite` option applies this change only to its in-memory config. Remove a
previously generated `files/meta/manifests.db` from the project cache once (or use
a clean cache), because arbitrary project-script files are otherwise copied again.

### Cacheable extraction results

Manifest and Collection extractions can opt into result caching. Existing scripts
keep their `invalidate()` behaviour unless they declare `cache`:

```js
extract(
  {
    id: "image-summary",
    name: "Image summary",
    types: ["Manifest"],
    cache: { version: "1" },
    async collect(temp, api) {
      // Includes every current resource, even when its handler was cached.
      await api.fileHandler.saveJson(`${api.build.filesDir}/meta/image-summary.json`, temp);
    },
  },
  async (_, api) => ({ temp: { canvases: api.resource.items.length } })
);
```

The key includes normalized Vault state, source/slug, build configuration,
effective step configuration, handler code and the explicit version. Bump `version`
when imported helpers or closed-over behaviour changes. Declare other inputs with
`cache.key(resource, api, config)`; its returned value becomes part of the key. For
example, a step reading generated schema data can return
`api.resourceFiles.loadJson("schema.json")`. Include upstream metadata read by the
handler too. Returning `undefined` bypasses reuse for that invocation.

For an opted-in step, this key replaces `invalidate()`. `build({cache: false})`
bypasses reuse and records fresh results. Use `extractionCache: false` (CLI:
`iiif-hss build --no-extraction-cache`) to recompute opted-in handlers while keeping
source and network caches. Fresh results remain reusable on the next build. `result.extractions.cacheStats` reports
per-step `hits`, `misses` and `bypassed` counts; the benchmark includes these counts.

**Eligibility:** the handler must return JSON data, must not mutate the resource
or Vault, and must not write files or perform other side effects. Its output fields
must be exclusively owned by that step: metadata keys, index keys, cache keys,
search-record fields, remote-record groups and search-index membership it returns.
HSS detects overlapping fields returned by per-resource extraction handlers, but cannot detect direct
mutations or dependencies read through arbitrary user code. Leave such scripts on
manual invalidation. Canvas extraction and enrichment result caching are not yet
supported; opting a Canvas extraction into this cache produces an error.

On a hit HSS replays `temp`, `collections`, `meta`, `indices`, `caches` and `search`.
Collectors still run using all current resources in source order. Previous owned
fields are cleared before extraction, so removed outputs/steps do not retain old
values. Snapshots are isolated from collector mutations. Collectors remain
responsible for rewriting/removing their own generated files.

Missing or corrupt entries rebuild the source resource to discard stale derived
state. Entries are committed only after output has been saved successfully. A
partial build can invalidate untouched entries on the next build because the
commit marker is shared by the cache directory; this is a conservative fallback,
not a dependency graph. Builds with `emit: false` do not commit reusable entries.
Resource cache saves are now coalesced to once per resource after its extraction
steps; steps should use `api.meta`, `api.indices` and `api.caches` to read preceding
results, not inspect intermediate files as a synchronization mechanism.

This cache avoids handler work. It currently still loads the resource's Vault and
hashes normalized content to establish identity; it does not make Vault loading
lazy or skip collection/index rebuilding.

### Image-service discovery

`getManifestImageServices(vault, manifestId)` from `iiif-hss/library` returns ordered
`{ id, canvasId }` pairs by following the Vault's normalized entity references.
It covers all canvas item pages, multiple annotation bodies, Choices and
SpecificResources; recognizes ImageService2/3 (including `@type`) and the Image API
protocol; and respects context-specific entity frames. It excludes thumbnails and
unreferenced services. Repeated uses are retained. It neither mutates the Vault nor
loads external pages. Apply project-specific URL rewrites after discovery.

```js
import { getManifestImageServices } from "iiif-hss/library";

// Inside a Manifest extraction handler:
const services = getManifestImageServices(resource.vault, resource.id);
return services.length ? { temp: services } : {};
```

## Development serving and rebuilds

The dev server publishes a snapshot of generated output in memory after a
successful build. Requests keep using the previous successful snapshot while a
build runs or fails. Generated files still exist on disk for Node clients and
scripts; private cache metadata remains disk-backed. Memory use grows with public
output size (about 282 MB for the measured Delft fixture).

Within a server session, unchanged generated writes are skipped after checking
that the destination's file identity and timestamps still match. External edits
and deleted destinations are repaired. Full dev builds remove obsolete paths
from the previous output inventory; explicit partial builds retain unrelated
files. Editing a manifest through the server performs a full cached rebuild so
collections, featured cards and indexes stay current.

Watch events are debounced, with at most one follow-up for edits during a watch
build. The standalone server reloads its configuration before rebuilding and
refreshes watch roots as stores change. It watches root configuration sidecars,
including YAML read by a JavaScript config, and the configured scripts directory.
Arbitrary transitive JavaScript imports still follow Node's module cache; restart
the server after changing an imported helper if necessary.

## Opt-in remote publication checks

Existing remote stores keep native fetch, fallback slug rules and permissive page
failure handling. No discovery limits are imposed unless configured. `urls`, when
present (including an empty array), takes precedence over `url`.

For a publisher accepting untrusted IIIF input, a store can explicitly enable:

```json
{
  "type": "iiif-remote",
  "urls": ["https://example.org/collection.json"],
  "saveManifests": false,
  "validation": { "strict": true, "requireSlugTemplate": true },
  "discovery": {
    "maxResources": 10000,
    "maxCollectionPages": 1000,
    "maxChildren": 10000
  },
  "slugTemplate": {
    "type": "Collection",
    "domain": "example.org",
    "prefix": "/",
    "suffix": ".json"
  }
}
```

`validation.strict` rejects invalid roots/pages, unavailable collection pages,
unsafe final slugs and conflicting output slugs involving this store. Slug
rewrites run before final validation. `requireSlugTemplate` separately rejects a
fallback slug, so legacy stores can keep fallback rules while enabling strict
discovery. Every manifest and collection must match a template when this option
is enabled; add rules for child resources and their domains as needed. Neither
option reads project-specific `config` metadata.

Discovery limits are non-negative integers. `maxResources` counts distinct
root/child URLs per store, including alias URLs. `maxCollectionPages` counts
distinct linked page URLs across the store, excluding collection roots.
`maxChildren` counts distinct direct child reference URLs per collection across
all of its pages, before canonical alias deduplication. Limits apply during both
warming and parsing, including cached responses, and failures drain queued work.
They have no implicit defaults. Cycles and repeated resource identities are
handled without requiring limits.

These validation settings do not select a network transport. Astro and Vite
integrations accept an optional outgoing `fetch` function, used for builds,
rebuilds and debug UI remote requests:

```ts
import { iiifPlugin } from "iiif-hss/vite-plugin";
import { fetchPublicResource } from "iiif-hss/library";

const plugin = iiifPlugin({ fetch: fetchPublicResource });
// Astro: iiifAstro({ fetch: fetchPublicResource })
```

`fetchPublicResource` is an opt-in Node HTTP(S) GET adapter: public addresses only,
ports 80/443, no credentials in URLs, a 30-second total request deadline, at most
three followed redirects and 16 MiB limits on both transferred and decoded body
bytes. It decodes gzip, deflate and Brotli; supports `method: "GET"`, `headers`,
`signal` and `redirect`; and rejects other explicitly supplied RequestInit
options. It returns a buffered Response with final URL/redirect metadata.
Redirects revalidate their destination and remove authentication/cookie headers
when crossing origins. `validatePublicUrl` checks URL syntax and literal IPs;
hostname DNS validation occurs only when the adapter connects.

The separate Astro reader retains its `fetchFn` option. Configure it explicitly
when remote fallback also requires the guard:

```ts
import { createIiifAstroServer } from "iiif-hss/astro/server";
import { fetchPublicResource } from "iiif-hss/library";
const iiif = createIiifAstroServer({ fetchFn: fetchPublicResource });
```

Programmatic builds continue to accept `build(options, builtIns, { fetch })`.
An injected fetch takes precedence; omitted hooks use native fetch. A build
with a custom transport can still reuse its existing request cache: caches must
be owned and populated by trusted code. Switching fetch policies does not
retroactively validate cached network origins or partition caches by policy.

### Shared discovery and slug helpers

`iiif-hss/slugs` is browser-safe and exports `makeGetSlugHelper`,
`compileSlugConfig`, `compileReverseSlugConfig`, `SlugConfig` and
`assertSafeSlug`. Resolution preserves the existing named/inline/fallback order;
validation is explicit. Editors can call `assertSafeSlug` on their final preview
slug. ARK-style colons are supported; malformed escaping, encoded separators,
traversal segments and unsafe path characters are rejected. Actual filesystem
escape is rejected independently of opt-in publication checks.

`discoverCollectionChildren(startUrl, resource, fetchJson, onError?, options?)`
is exported from `iiif-hss/library`. Its optional fifth argument accepts `strict`,
`maxCollectionPages` and `maxChildren` (and a shared `budget` for callers walking
multiple collections, created with the exported `createDiscoveryBudget`). Caller error callbacks remain supported; omitted options
preserve permissive discovery. This helper discovers direct references and
pages, not the full recursive resource graph; `maxResources` is enforced by the
store's recursive traversal.

Integrations still support copying caller-supplied prebuilt output when a build
is skipped. They do not delete that source directory. Publishers restoring
caches must keep reusable cache data separate from public output and remove
only their own stale generated files before page generation or artifact copying.

### Managed build metadata

A build-wide collector can enqueue additional artifacts under public `meta/`.
Use a path relative to that directory. HSS includes the result in
`meta/build.json` and removes obsolete managed artifacts on a full rebuild.

```js
async function collect(resources, { build }) {
  await build.metaFiles.saveJson("object-list.json", Object.values(resources));
  await build.metaFiles.writeFile("notes/readme.txt", "Object inventory\n");
}
```

Core paths such as `build.json`, `sitemap.json`, and the `search/` directory
are reserved. When migrating an existing collector, delete its corresponding
legacy copy under the cache's `files/meta/` directory once. Enqueue each
artifact once in a collector. For databases, finalize and close the database
before passing its bytes to `writeFile`.

Store-only scripts declared in `stores.<id>.run` can contribute schemas for
configured search indexes. Collection finalizers can contribute to the
configured default index using `searchDefault`. A named schema takes priority
when both match.
