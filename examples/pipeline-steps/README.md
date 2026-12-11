# Canvas thumbnails and extraction-only search

This example builds one manifest with two canvases. The front canvas has a JPEG thumbnail and the back canvas has no image. The verifier supplies local response bytes for the thumbnail URL so the example runs offline.

From the repository root, run `pnpm build:tsup` then `node examples/pipeline-steps/verify.mjs`. The verifier checks the emitted JPEG bytes and canvas index, confirms a cached rebuild reuses the thumbnail, and confirms search JSONL is still emitted with enrichment disabled.
