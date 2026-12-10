import type { Enrichment } from "../util/enrich";

export const homepagePropertyId = "homepage-property";
export const homepageCacheKey = "generatedHomepage";

export const homepageProperty: Enrichment = {
  id: homepagePropertyId,
  name: "Homepage property",
  types: ["Manifest"],
  async invalidate(resource, api) {
    const homepage = api.build.configUrl && `${api.build.configUrl}/${resource.slug}`;
    if (!homepage) return false;
    const caches = await api.caches.value;
    return caches[homepageCacheKey] !== homepage ||
      !api.resource?.homepage?.some((entry: { id: string }) => entry.id === homepage);
  },
  async handler(resource, api) {
    if (!api.build.configUrl) return {};
    const homepage = `${api.build.configUrl}/${resource.slug}`;
    const manifest = api.builder.vault.get(resource.id);
    if (!manifest || manifest.type !== "Manifest") return {};

    const didChange = !manifest.homepage?.some((entry: { id: string }) => entry.id === homepage);
    if (didChange) {
      api.builder.editManifest(resource.id, (builder) => builder.setHomepage({ id: homepage, type: "Text", format: "text/html" }));
    }
    return { didChange, caches: { [homepageCacheKey]: homepage } };
  },
};
