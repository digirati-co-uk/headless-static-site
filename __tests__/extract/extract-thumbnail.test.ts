import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { build, defaultBuiltIns } from "../../src/commands/build.ts";

test("emits the first available thumbnail size using the build's Image API loader", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "hss-thumbnail-sizes-"));
  const id = "https://catalogue.example/item";
  const canvas = `${id}/canvas`;
  const service = "https://images.example/page";
  const manifest = {
    id,
    type: "Manifest",
    label: { en: ["Digitised page"] },
    items: [
      {
        id: canvas,
        type: "Canvas",
        width: 2048,
        height: 2048,
        items: [
          {
            id: `${canvas}/page`,
            type: "AnnotationPage",
            items: [
              {
                id: `${canvas}/painting`,
                type: "Annotation",
                motivation: "painting",
                target: canvas,
                body: {
                  id: `${service}/full/max/0/default.jpg`,
                  type: "Image",
                  service: [{ id: service, type: "ImageService3", profile: "level0" }],
                },
              },
            ],
          },
        ],
      },
    ],
  };
  const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
    expect(url).toBe(`${service}/info.json`);
    return Response.json({
      "@context": "http://iiif.io/api/image/3/context.json",
      id: service,
      type: "ImageService3",
      protocol: "http://iiif.io/api/image",
      profile: "level0",
      width: 2048,
      height: 2048,
      sizes: [{ width: 256, height: 256 }, { width: 512, height: 512 }],
    });
  });
  const buildAtSize = async (width: number, cache: boolean) => {
    await build({ cwd, cache, emit: true, ui: false }, defaultBuiltIns, {
      fetch,
      customConfig: {
        server: { url: "https://published.example/iiif" },
        run: ["extract-thumbnail"],
        config: {
          "extract-thumbnail": {
            width,
            dereference: true,
            fallbackSizes: [{ width: 512 }, { width: 256 }],
          },
        },
        stores: {
          memory: { type: "iiif-memory", inputs: [{ resource: manifest }] },
        },
      },
    });
    return JSON.parse(await readFile(join(cwd, ".iiif/build/item/meta.json"), "utf8"));
  };

  try {
    expect(await buildAtSize(128, false)).toMatchObject({
      "hss:thumbnail": { image: { id: `${service}/full/512,/0/default.jpg`, width: 512, height: 512 } },
    });
    expect(await buildAtSize(256, true)).toMatchObject({
      "hss:thumbnail": { image: { id: `${service}/full/256,/0/default.jpg`, width: 256, height: 256 } },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
