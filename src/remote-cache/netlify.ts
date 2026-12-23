import { createHash } from "node:crypto";
import { readFile, realpath, lstat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { validateBuildManifest, validatePortableRuntimeHints } from "../output-validation.ts";
import { concurrent, hash } from "./client.ts";

const endpoint = "https://api.netlify.com/api/v1";
const sha1 = (data: Buffer) => createHash("sha1").update(data).digest("hex");

// Submit only the tracked IIIF inventory and explicitly supplied front page.
// SHA-1 is the provider's upload identifier. Always verify HSS SHA-256 before use.
export async function deployNetlifyDraft(directory: string, options: { site: string; token: string; index?: Buffer }) {
  const { site, token, index } = options;
  if (!/^[a-z0-9][a-z0-9.-]*$/i.test(site) || !token) throw Error("Missing Netlify credentials or site");
  const root = await realpath(directory);
  const load = async (name: string) => {
    const path = join(root, name);
    if ((await realpath(path)) !== path || !(await lstat(path)).isFile()) throw Error("Unsafe draft file");
    return readFile(path);
  };
  const marker = await load("meta/build.json");
  const manifest = validateBuildManifest(JSON.parse(marker.toString("utf8")));
  if (manifest.mode !== "full" || manifest.canonicalBaseUrl.includes("hss-portable.invalid"))
    throw Error("Expected a materialized full build");
  const files: Record<string, string> = Object.create(null);
  const upload = new Map<string, { name: string; sha256: string; bytes?: Buffer }>();
  function add(name: string, data: Buffer, sha256: string, keep = false) {
    if (data.includes(token) || data.includes("hss-portable.invalid")) throw Error("Private or unresolved draft data");
    const id = sha1(data);
    if (Object.hasOwn(files, "/" + name) || (upload.has(id) && upload.get(id)!.sha256 !== sha256))
      throw Error("Ambiguous draft inventory");
    files["/" + name] = id;
    upload.set(id, { name, sha256, bytes: keep ? data : undefined });
  }
  add("meta/build.json", marker, hash(marker), true);
  if (index) add("index.html", index, hash(index), true);
  await concurrent(
    manifest.files,
    async (f) => {
      if (/[#?%]|(^|\/)(\.|_hss(?:\/|$))/i.test(f.path)) throw Error("Unsafe draft path");
      const bytes = await load(f.path);
      if (hash(bytes) !== f.sha256 || bytes.length !== f.bytes) throw Error("Draft output changed");
      if (f.path.endsWith("/meta.json")) validatePortableRuntimeHints(JSON.parse(bytes.toString("utf8")), f.path);
      add(f.path, bytes, f.sha256);
    },
    16
  );
  async function request(path: string, body: Buffer | string) {
    const json = typeof body === "string";
    const response = await fetch(endpoint + path, {
      redirect: "error",
      method: json ? "POST" : "PUT",
      signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": json ? "application/json" : "application/octet-stream",
      },
      body: json ? body : new Uint8Array(body),
    });
    if (!response.ok) throw Error("Netlify draft HTTP " + response.status);
    return response;
  }
  const response = await request("/sites/" + site + "/deploys", JSON.stringify({ draft: true, files }));
  const { id, required } = z
    .object({ id: z.string().regex(/^[A-Za-z0-9_-]+$/), required: z.array(z.string().regex(/^[a-f0-9]{40}$/)) })
    .parse(await response.json());
  const needed = [...new Set(required)];
  if (needed.some((key) => !upload.has(key))) throw Error("Unknown draft upload requested");
  await concurrent(needed, async (key) => {
    const item = upload.get(key)!;
    const bytes = item.bytes ?? (await load(item.name));
    if (hash(bytes) !== item.sha256) throw Error("Draft output changed during upload");
    const path = item.name.split("/").map(encodeURIComponent).join("/");
    const result = await request("/deploys/" + id + "/files/" + path, bytes);
    await result.body?.cancel();
  });
  return { id, files: Object.keys(files).length, uploaded: needed.length };
}
