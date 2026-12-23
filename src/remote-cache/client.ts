import { createHash, createPublicKey, randomUUID, verify, type JsonWebKey } from "node:crypto";
import { z } from "zod";

export const hash = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
const scope = z.enum(["read", "write"]);
const project = z.object({ project: z.string().uuid(), epoch: z.number().int().positive() });
const envelope = project
  .extend({
    version: z.literal(1),
    action: digest,
    manifest: digest,
    generation: z.number().int().positive(),
    stored: z.number().int().positive(),
    expanded: z.number().int().positive(),
    expires: z.number().int(),
    keyId: z.string().min(1),
  })
  .strict();

export type Pack = { hash: string; size: number; expanded: number };
export type Context = z.infer<typeof project>;
export type Snapshot = { envelope: z.infer<typeof envelope>; lease: string };
type Transport = { origin: string; keys: Map<string, JsonWebKey> };
const service = "https://cache.iiifcdn.org/v1";
// Never take a host or a verification key from a site, environment or HTTP response.
const production: Transport = {
  origin: service,
  keys: new Map([
    [
      "hss-production-20261223",
      {
        kty: "OKP",
        crv: "Ed25519",
        x: "ztE2WKZxgYuDnoWsbq-g3Yw24DdvCZ3Ny6cJv0bLLv4",
      },
    ],
  ]),
};
const transport = globalThis.fetch;
const decode = (s: string) => Buffer.from(s, "base64url").toString("utf8");

export function verifyRef(data: unknown, action: string, keys: Transport["keys"]): Snapshot {
  const {
    lease,
    envelope: ref,
    signature,
  } = z.object({ lease: z.string().uuid(), envelope, signature: z.string() }).parse(data);
  const [header, payload, signatureBytes, ...tail] = signature.split(".");
  const key = keys.get(ref.keyId);
  if (!key || tail.length || !signatureBytes || ref.action !== action || ref.expires <= Date.now() / 1000)
    throw Error("Invalid cache reference");
  z.object({ alg: z.literal("EdDSA"), kid: z.literal(ref.keyId) })
    .strict()
    .parse(JSON.parse(decode(header)));
  const publicKey = createPublicKey({ format: "jwk", key });
  if (
    publicKey.asymmetricKeyType !== "ed25519" ||
    !verify(null, Buffer.from(header + "." + payload), publicKey, Buffer.from(signatureBytes, "base64url")) ||
    JSON.stringify(envelope.parse(JSON.parse(decode(payload)))) !== JSON.stringify(ref)
  )
    throw Error("Invalid cache signature");
  return { lease, envelope: ref };
}

export class CacheClient {
  #key: string;
  #server: Transport;
  constructor(key: string, local?: Transport) {
    if (local && !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(local.origin)) throw Error("Expected local cache harness");
    if (!/^hss_live_[\w-]{16}_[\w-]{43}$/.test(key)) throw Error("Invalid cache credential");
    this.#key = key;
    this.#server = local ? { origin: local.origin, keys: new Map(local.keys) } : production;
  }
  get enabled() {
    return this.#server.keys.size > 0;
  }
  checkPublic(data: Buffer) {
    if (data.includes(this.#key)) throw Error("Private data in public output");
  }
  async #request(
    path: string,
    {
      method = "GET",
      body,
      headers = {},
      max = 65536,
      timeout = 15000,
      allow = [],
    }: {
      method?: string;
      body?: string | Buffer;
      headers?: Record<string, string>;
      max?: number;
      timeout?: number;
      allow?: number[];
    } = {}
  ) {
    const response = await transport(this.#server.origin + path, {
      method,
      headers: {
        ...headers,
        Authorization: "Bearer " + this.#key,
        "Content-Type": typeof body === "string" ? "application/json" : "application/octet-stream",
        "Accept-Encoding": "identity",
      },
      body: typeof body === "string" ? body : body && new Uint8Array(body),
      redirect: "error",
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok && !allow.includes(response.status)) {
      await response.body?.cancel();
      throw Error("Cache HTTP " + response.status);
    }
    const parts: Buffer[] = [];
    let length = 0;
    if (response.body) {
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > max) {
          await reader.cancel();
          throw Error("Oversized cache response");
        }
        parts.push(Buffer.from(value));
      }
    }
    const bytes = Buffer.concat(parts, length);
    return { status: response.status, bytes, json: (): unknown => JSON.parse(bytes.toString("utf8")) };
  }
  async status() {
    const r = await this.#request("/status");
    return project
      .extend({
        name: z.string(),
        scope,
        previews: z.boolean().optional(),
        previewLimits: z
          .object({ json: z.number().int().positive(), expanded: z.number().int().positive() })
          .optional(),
        mode: z.string(),
        version: z.literal(1),
      })
      .parse(r.json());
  }
  async lookup(action: string) {
    const r = await this.#request("/refs/" + digest.parse(action), { timeout: 750, allow: [404] });
    if (r.status === 404) return project.extend({ code: z.literal("miss"), scope }).parse(r.json());
    return verifyRef(r.json(), action, this.#server.keys);
  }
  async download(kind: "objects" | "manifests", id: string, lease: string, max: number) {
    const { bytes } = await this.#request("/" + kind + "/" + digest.parse(id), {
      headers: { "X-Cache-Lease": lease },
      max,
      timeout: 30000,
    });
    if (hash(bytes) !== id) throw Error("Cache checksum mismatch");
    return bytes;
  }
  async publish(ctx: Context, action: string, packs: Pack[], manifest: Buffer, read: (id: string) => Promise<Buffer>) {
    const nonce = randomUUID();
    const reserve = await this.#request("/missing", {
      method: "POST",
      headers: { "Idempotency-Key": nonce },
      body: JSON.stringify({ action, packs }),
    });
    const { lease, missing } = z.object({ lease: digest, missing: z.array(digest).max(512) }).parse(reserve.json());
    const headers = { "X-Cache-Lease": lease };
    const wanted = new Set(missing);
    const pending = packs.filter((p) => wanted.has(p.hash));
    if (pending.length !== missing.length) throw Error("Invalid reservation");
    await concurrent(pending, async (pack) => {
      const body = await read(pack.hash);
      if (hash(body) !== pack.hash) throw Error("Changed staging file");
      await this.#request("/objects/" + pack.hash, { method: "PUT", headers, body, timeout: 30000 });
    });
    const id = hash(manifest);
    await this.#request("/manifests/" + id, { method: "PUT", headers, body: manifest });
    const result = await this.#request("/refs/" + action, {
      method: "PUT",
      headers: { ...headers, "If-None-Match": "*" },
      allow: [412],
    });
    if (result.status === 412) {
      const winner = await this.lookup(action);
      if (!("envelope" in winner) || winner.envelope.project !== ctx.project || winner.envelope.epoch !== ctx.epoch)
        throw Error("Lost cache race");
      return "already published";
    }
    return "published";
  }
  async preview(base: Snapshot["envelope"], deltaAction: string, deltaManifest: string) {
    const r = await this.#request("/previews", {
      method: "POST",
      body: JSON.stringify({
        baseAction: base.action,
        baseManifest: base.manifest,
        deltaAction,
        deltaManifest,
      }),
    });
    const { url } = z.object({ url: z.string() }).parse(r.json());
    const origin = new URL(url).origin;
    const allowed =
      this.#server === production
        ? /^https:\/\/[a-z0-9-]+\.iiifcdn\.org$/.test(origin) && origin !== new URL(service).origin
        : origin === new URL(this.#server.origin).origin;
    if (!allowed) throw Error("Unexpected preview host");
    if (!url.startsWith(origin + "/preview/") || !/^[A-Za-z0-9_-]+$/.test(url.slice(origin.length + 9)))
      throw Error("Invalid preview URL");
    return url;
  }
  async translation(key: string, text?: string) {
    const write = text !== undefined;
    const body = write ? JSON.stringify({ text }) : undefined;
    if (body) this.checkPublic(Buffer.from(body));
    const r = await this.#request("/translations/" + digest.parse(key), {
      method: write ? "PUT" : "GET",
      body,
      headers: write ? { "If-None-Match": "*" } : {},
      timeout: 1500,
      allow: write ? [412] : [404],
    });
    if (r.status === 404 || r.status === 412) return;
    const entry = z.object({ text: z.string().min(1), expiresAt: z.number().int() }).parse(r.json());
    if (
      entry.expiresAt > Date.now() / 1000 &&
      entry.text.trim() &&
      !entry.text.includes("\0") &&
      Buffer.byteLength(entry.text) <= 16384
    )
      return entry.text;
    throw Error("Invalid translation");
  }
}

// Wait for active streams before removing temporary files after a failure.
export async function concurrent<T>(items: T[], fn: (item: T) => Promise<void>, limit = 4) {
  let i = 0;
  const jobs = Array.from({ length: Math.min(items.length, limit) }, async () => {
    try {
      while (i < items.length) await fn(items[i++]);
    } catch (e) {
      i = items.length;
      throw e;
    }
  });
  const error = (await Promise.allSettled(jobs)).find((r) => r.status === "rejected");
  if (error) throw error.reason;
}
