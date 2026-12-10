import { sha1 } from "object-hash";
import type { InternationalString } from "@iiif/presentation-3";
import type { Extraction } from "../util/extract.ts";

interface ExtractLabelStringConfig {
  language?: string;
  includeInternational?: boolean;
  includeCollections?: boolean;
}

function labelCacheKey(resource: { type: string; label?: InternationalString; summary?: InternationalString }, config: ExtractLabelStringConfig) {
  if (resource.type === "Collection" && !config.includeCollections) return;
  if (!Object.keys(resource.label || {}).length && !config.includeInternational) return;
  return sha1({
    label: resource.label,
    language: config.language,
    includeInternational: Boolean(config.includeInternational),
    summary: config.includeInternational ? resource.summary : undefined,
  });
}

export const extractLabelString: Extraction<ExtractLabelStringConfig> = {
  id: "extract-label-string",
  name: "Extract label as string",
  types: ["Manifest", "Collection"],
  async invalidate(_resource, api, config = {}) {
    const caches = await api.caches.value;
    return labelCacheKey(api.resource, config) !== caches.extractLabelString;
  },
  async handler(_resource, api, config = {}) {
    const resource = api.resource;
    const key = labelCacheKey(resource, config);
    const previous = await api.caches.value;
    if (!key && !previous.extractLabelString) return {};
    const labels = resource.label || {};
    const firstLanguage = Object.keys(labels)[0];
    const international = Boolean(key && config.includeInternational);
    return {
      caches: {
        extractLabelString: key,
        extractLabelStringInternational: international || undefined,
      },
      meta: {
        label: key && firstLanguage ? (labels[config.language || firstLanguage] || [])[0] || "" : undefined,
        ...(international || previous.extractLabelStringInternational
          ? {
              intlLabel: international ? resource.label : undefined,
              intlSummary: international ? resource.summary : undefined,
            }
          : {}),
      },
    };
  },
};

export function getValue(value: any) {
  const label = value || {};
  const keys = Object.keys(label);
  if (keys.length === 0) {
    return "";
  }
  return (label[keys[0]] || [])[0] || "";
}
