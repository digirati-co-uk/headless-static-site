// Serve a small fixed set of upstream IIIF responses to the real example configurations.
const context = "http://iiif.io/api/presentation/3/context.json";
const cookbook = "https://theseusviewer.org/cookbook-collection.json";
const recipe = "https://iiif.io/api/cookbook/recipe/0001-mvm-image";

function manifest(id, label, canvasId = `${id}/canvas/1`) {
  return {
    "@context": context,
    id,
    type: "Manifest",
    label: { en: [label] },
    items: [
      {
        id: canvasId,
        type: "Canvas",
        width: 1200,
        height: 1800,
        items: [
          {
            id: `${canvasId}/page`,
            type: "AnnotationPage",
            items: [
              {
                id: `${canvasId}/annotation`,
                type: "Annotation",
                motivation: "painting",
                target: canvasId,
                body: {
                  id: "https://example.org/image.jpg",
                  type: "Image",
                  format: "image/jpeg",
                  width: 1200,
                  height: 1800,
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

const image = manifest(`${recipe}/manifest.json`, "Remote image example", `${recipe}/canvas/p1`);
const collection = {
  "@context": context,
  id: cookbook,
  type: "Collection",
  label: { en: ["Cookbook collection"] },
  items: [{ id: image.id, type: image.type, label: image.label }],
};

const sources = new Map([
  [cookbook, collection],
  [image.id, image],
]);
globalThis.fetch = async (resource) => {
  const url = resource instanceof Request ? resource.url : String(resource);
  const response = sources.get(url);
  if (!response) throw new Error(`No example fixture for ${url}`);
  return Response.json(response);
};
