# Astro example with an editable IIIF admin

This example uses `iiif-hss/astro` with zero inline options. The integration
loads the store and its topic extraction configuration from `iiif-config`.
Five bundled sample manifests demonstrate location topics for Nannerch and
Mold. Astro builds a page for each manifest, and HSS publishes the manifest
JSON alongside the site.

## Run

```sh
pnpm install
pnpm dev
```

Open [the collection](http://localhost:4321/collection) or [the IIIF admin](http://localhost:4321/iiif/_debug/).
