import { createThumbnailHelper, type ImageCandidate } from "@iiif/helpers";
import type { Extraction } from "../util/extract.ts";

type ThumbnailSize = {
  width: number;
  height?: number;
};

interface ExtractThumbnailConfig {
  width?: number;
  height?: number;
  dereference?: boolean;
  fallbackSizes?: ThumbnailSize[];
}

function thumbnailOptions(config: ExtractThumbnailConfig) {
  const primary = config.width
    ? { width: config.width, height: config.height || config.width }
    : { width: 256, height: 256 };
  return {
    primary,
    fallbacks: (config.fallbackSizes || []).map(({ width, height }) => ({ width, height: height || width })),
    dereference: config.dereference ?? false,
  };
}

export const extractThumbnail: Extraction<ExtractThumbnailConfig> = {
  id: "extract-thumbnail",
  name: "Extract Thumbnail",
  types: ["Manifest"],
  invalidate: async (_resource, api, config = {}) => {
    const cache = await api.caches.value;
    return cache.extractThumbnailOptions !== JSON.stringify(thumbnailOptions(config));
  },
  handler: async (resource, api, config = {}) => {
    const options = thumbnailOptions(config);
    const helper = createThumbnailHelper(resource.vault, { imageServiceLoader: api.build?.imageServiceLoader });
    const { primary, fallbacks, dereference } = options;
    let image: ImageCandidate | null | undefined;
    if (fallbacks.length) {
      for (const { width, height } of [primary, ...fallbacks]) {
        const request = { width, height, maxWidth: width, maxHeight: height, atAnyCost: false };
        image = (await helper.getBestThumbnailAtSize(api.resource, request, dereference))?.best;
        if (image) break;
      }
    }
    image ||= (await helper.getBestThumbnailAtSize(api.resource, primary, dereference))?.best;

    const caches = {
      extractThumbnail: Boolean(image),
      extractThumbnailOptions: JSON.stringify(options),
    };
    if (image) {
      return {
        meta: {
          thumbnail: image,
          "hss:thumbnail": {
            source: "iiif",
            image: {
              id: image.id,
              type: "Image",
              width: "width" in image ? image.width : undefined,
              height: "height" in image ? image.height : undefined,
            },
          },
        },
        caches,
      };
    }

    const previous = await api.caches.value;
    return { caches, ...(previous.extractThumbnail ? { meta: { thumbnail: undefined, "hss:thumbnail": undefined } } : {}) };
  },
};
