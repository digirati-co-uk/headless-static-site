# HSS review implementation and verification

Delft's emitted artifacts are the compatibility baseline. Changes are local
to HSS. Delft-specific adoption and validation are documented in
[DELFT-ADOPTION.md](DELFT-ADOPTION.md).

## Phases

| Phase | Parallel work | Verification |
| --- | --- | --- |
| 1. Restore a reliable baseline | Store discovery and YAML/sidecars, pipeline flags and type errors, isolated examples, Node CLI and packaging | TypeScript, Node unit tests under a hidden temporary directory, seven production examples |
| 2. Fix build and output behavior | Request-cache invalidation, ordered enrichment and lifecycle, featured facets, independent CLI and dev-server paths | Cold and warm fixtures, search lock reconciliation, emitted file checks, Delft's own verifier |
| 3. Close API gaps | Managed build metadata, scoped script registration, built-in extraction options, store-only search schemas and dev integration options | Example output assertions and targeted compatibility fixtures |
| 4. Measure Node performance | Copy preflight and bookkeeping, cache writes and pipeline lookups | Copy benchmark with output digest comparison and isolated Delft builds |

Example verification compiles the current package in a staging directory and
builds the sites with deterministic remote fixtures. It checks emitted payloads
and inventory hashes. This replaces snapshots that previously depended on a
separately installed copy of HSS. Where an example would require an external
service or miss a lifecycle edge, a focused test covers the behavior instead.

## Review items requiring separate validation or design

- A real Typesense reconciliation service was outside the local verification
  setup. The CLI lockfile checks cover local canvas records and deletion.
- Delft's project-side title placement, legacy artifact ownership, and cross-major
  Vault action coupling are tracked in the adoption notes.
- Forced recovery of an external cache lock after a killed owner still needs a
  design that avoids stealing a lock from a concurrent builder.
- Whole-corpus memory, dev snapshot reuse, watcher consolidation, and further
  parallel directory preflight are separate optimization opportunities. The
  performance results apply to the measured workloads below.

## Delft-scale measurement

The staged production build included all five stores and Delft's SQLite step.
Node 24.21.0, macOS arm64. Both builds passed `tests/verify-build.js`.

| Run | Wall | Save phase | Copy phase | Peak RSS | Source cache hits |
| --- | ---: | ---: | ---: | ---: | ---: |
| Empty staged cache | 19.52 s | 5.92 s | 1.21 s | 2.33 GiB | 0 / 2,607 |
| Immediate unchanged rebuild | 45.32 s | 18.47 s | 5.46 s | 1.69 GiB | 2,607 / 2,607 |

Both runs emitted 2,579 manifests, 724 collections, 67,222 canvases, and 12,558
files. The cached build still ran Delft's uncached extraction and collector
steps and rewrote production output. These single cold and warm observations
describe the fixture and should not be used as a before-and-after speedup.
See [DELFT-ADOPTION.md](DELFT-ADOPTION.md) for content differences across caches.

Run `benchmarks/stage-delft.mjs` as described in the adoption guide, then invoke
the following twice with different report filenames. The first invocation builds
from an empty resource cache when the stage has just been created.

```sh
node benchmarks/build.mjs --cwd "$stage" \
  --library "$stage/node_modules/iiif-hss/build/library.js" \
  --report /tmp/delft-cold.json
```

## Output-copy benchmark

Five independent copies of a 3,000-file workload per build on Node 24.21.0.
The harness checks the contents of every published JSON file and builds a
combined SHA-256 digest. All ten runs produced the same digest.

| Build | Median save time | Median copying | Median preflight |
| --- | ---: | ---: | ---: |
| Before indexing by copy target | 2,158 ms | 2,066 ms | 60 ms |
| With per-target copy indexing | 855 ms | 787 ms | 63 ms |

Median save time fell **60%** on this workload. Saving still performs copy
preflight and collision checks. Reproduce the comparison using frozen builds:

```sh
node benchmarks/copy-output.mjs --library /path/to/baseline/build/library.js --resources 3000 --runs 5
node benchmarks/copy-output.mjs --library ./build/library.js --resources 3000 --runs 5
```
