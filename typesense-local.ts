import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import Typesense from "typesense";

const client = new Typesense.Client({
  nodes: [
    {
      host: "localhost",
      port: 8108,
      protocol: "http",
    },
  ],
  apiKey: "xyz",
  connectionTimeoutSeconds: 2,
});

if (existsSync("./.iiif/build/meta/search/manifests.schema.json")) {
  const schema = JSON.parse(await readFile("./.iiif/build/meta/search/manifests.schema.json", "utf8"));
  const data = await readFile("./.iiif/build/meta/search/manifests.jsonl", "utf8");

  const jsonDocuments = data.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));

  const collections = await client.collections().retrieve();
  const manifestsCollection = collections.find((collection) => collection.name === "manifests");
  if (manifestsCollection) {
    await client.collections("manifests").delete();
  }

  await client.collections().create(schema);
  await client.collections("manifests").documents().import(jsonDocuments, { action: "upsert" });

  console.log(`Imported ${jsonDocuments.length} documents into the 'manifests' collection`);
}

if (existsSync("./.iiif/build/meta/search/manifest-plaintext.schema.json")) {
  const schema = JSON.parse(await readFile("./.iiif/build/meta/search/manifest-plaintext.schema.json", "utf8"));
  const data = await readFile("./.iiif/build/meta/search/manifest-plaintext.jsonl", "utf8");

  const jsonDocuments = data.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));

  const collections = await client.collections().retrieve();
  const manifestsCollection = collections.find((collection) => collection.name === "manifest-plaintext");
  if (manifestsCollection) {
    await client.collections("manifest-plaintext").delete();
  }

  await client.collections().create(schema);
  await client.collections("manifest-plaintext").documents().import(jsonDocuments, { action: "upsert" });

  console.log(`Imported ${jsonDocuments.length} documents into the 'manifest-plaintext' collection`);
}
