import { getClosestLanguage } from "@iiif/helpers/i18n";
import type { InternationalString } from "@iiif/presentation-3";
import type { Extraction } from "../util/extract.ts";
import { getSingleLabel } from "../util/get-single-label.ts";

interface ExtractTopicsConfig {
  language?: string;
  translate?: boolean;
  commaSeparated?: string[];
  topicTypes?: Record<string, string | string[]>;
}

export const extractTopics: Extraction<ExtractTopicsConfig> = {
  id: "extract-topics",
  name: "Extract Topics",
  types: ["Manifest"],

  invalidate: async () => {
    return true;
  },

  handler: async (resource, api, config) => {
    const { commaSeparated = [], translate = true, topicTypes = {}, language = "en" } = config;

    const latestResource = resource.vault?.get(api.resource);
    const metadata = latestResource?.metadata || [];
    const metadataLabels: string[] = await Promise.all(
      metadata.map((item: any) => getSingleLabel(item.label, { language, translate, fetch: api.build?.fetch }))
    );

    const valuesByLabel = new Map<string, string[]>();
    for (const [index, label] of metadataLabels.entries()) {
      const values: InternationalString = metadata[index].value || {};
      const languages = Object.keys(values).filter((key) => values[key]?.length);
      const preferred = getClosestLanguage(language, languages, ["none"]);
      if (!preferred) continue;
      const entries = valuesByLabel.get(label) || [];
      entries.push(...(values[preferred] ?? []));
      valuesByLabel.set(label, entries);
    }
    const indices = Object.fromEntries(
      Object.entries(topicTypes).flatMap(([topic, configuredLabels]) => {
        const labels = Array.isArray(configuredLabels) ? configuredLabels : [configuredLabels];
        const split = commaSeparated.includes(topic);
        const values = labels.flatMap((label) => valuesByLabel.get(label) || []);
        const terms = values
          .flatMap((value) => typeof value !== "string" ? [] : split ? value.split(",") : [value])
          .map((value) => value.trim())
          .filter(Boolean);
        return terms.length ? [[topic, [...new Set(terms)]]] : [];
      })
    );
    return { indices };
  },
};
