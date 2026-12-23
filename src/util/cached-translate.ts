import { buildTranslations } from "../remote-cache/translations.ts";
const cache: Record<string, string> = {};
export async function cachedTranslate(
  _text: string,
  from: string,
  to: string,
  request: typeof globalThis.fetch = globalThis.fetch
) {
  const text = _text.trim();
  const remote = buildTranslations.getStore();
  if (remote) {
    const result = await remote(
      {
        provider: "google",
        model: "translate_a/single",
        revision: "gtx-dt-t-v1",
        sourceLanguage: from,
        targetLanguage: to,
        sourceText: text,
      },
      () => translate(text, from, to, request)
    );
    if (!result) throw Error("Translation not found");
    return result;
  }
  const key = JSON.stringify([from, to, text]);
  if (cache[key]) {
    return cache[key];
  }
  const result = await translate(text, from, to, request);
  cache[key] = result;
  return result;
}

async function translate(text: string, from: string, to: string, request: typeof globalThis.fetch): Promise<string> {
  const url = new URL("https://translate.googleapis.com/translate_a/single");
  url.search = new URLSearchParams({ client: "gtx", sl: from, tl: to, dt: "t", q: text }).toString();
  const response = await request(url);
  if (!response.ok) {
    throw new Error(`Translation request failed (${response.status})`);
  }
  const json = await response.json();
  const result = json?.[0]
    ?.map((part: any[]) => part?.[0])
    .filter(Boolean)
    .join("");
  if (!result) {
    throw new Error("Translation not found");
  }
  return result;
}
