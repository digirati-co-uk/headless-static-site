import { createThumbnailHelper } from "@iiif/helpers";
import type { Enrichment } from "../util/enrich.ts";

export const canvasThumbnail: Enrichment = {
  id: "canvas-thumbnail",
  name: "Canvas thumbnail",
  types: ["Canvas"],
  async invalidate(_canvas, api) {
    return !(await api.resourceFiles.exists("thumb.jpg"));
  },
  async handler(canvas, api) {
    const helper = createThumbnailHelper(canvas.vault);
    const thumb = await helper.getBestThumbnailAtSize(api.resource, {});
    if (thumb.best?.id && /\.jpe?g(?:[?#]|$)/i.test(thumb.best.id)) {
      const response = await api.fetch(thumb.best.id);
      if (response.ok) {
        await api.resourceFiles.writeFile("thumb.jpg", Buffer.from(await response.arrayBuffer()));
      }
    }
    return {};
  },
};
