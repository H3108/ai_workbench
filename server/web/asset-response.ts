import { createHash } from "node:crypto";
import { brotliCompress, constants, gzip } from "node:zlib";
import { promisify } from "node:util";
import type { IncomingMessage, ServerResponse } from "node:http";

type Encoding = "br" | "gzip" | "identity";
type Variant = { body: Buffer; etag: string };
type CompressedAssets = Map<Buffer, Partial<Record<"br" | "gzip", Buffer>>>;
const compressBrotli = promisify(brotliCompress);
const compressGzip = promisify(gzip);

function encodingPreferences(header: string | undefined): Encoding[] {
  if (!header) return ["identity"];
  const weights = new Map<string, number>();
  for (const part of header.toLowerCase().split(",")) {
    const [name, ...params] = part.trim().split(";");
    const quality = params.find(param => param.trim().startsWith("q="));
    const value = quality === undefined ? 1 : Number(quality.trim().slice(2));
    weights.set(name, Number.isFinite(value) && value >= 0 && value <= 1 ? value : 0);
  }
  const quality = (encoding: Encoding) => weights.get(encoding) ??
    (encoding === "identity" ? (weights.get("*") === 0 ? 0 : 1) : weights.get("*") ?? 0);
  return (["br", "gzip", "identity"] as Encoding[])
    .filter(encoding => quality(encoding) > 0)
    .sort((a, b) => quality(b) - quality(a));
}

export function createAssetResponder(version: string | null, precompressed: CompressedAssets = new Map()) {
  const variants = new WeakMap<Buffer, Map<Encoding, Promise<Variant>>>();
  return async function sendAsset(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    body: Buffer,
    headers: Record<string, string>,
  ) {
    const document = path.endsWith(".html");
    const compressible = body.length >= 1024 &&
      /(?:^text\/|application\/(?:json|javascript)|image\/svg\+xml)/i.test(headers["content-type"] ?? "");
    const preferences = encodingPreferences(req.headers["accept-encoding"]);
    const encoding = preferences.find(value => value === "identity" || compressible);
    if (!encoding) {
      res.writeHead(406, { "cache-control": "no-store", vary: "Accept-Encoding" });
      res.end();
      return;
    }
    let cached = variants.get(body);
    if (!cached) variants.set(body, cached = new Map());
    let pending = cached.get(encoding);
    if (!pending) {
      const data = encoding === "identity" ? body : precompressed.get(body)?.[encoding] ?? (
        encoding === "br" ? compressBrotli(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })
          : compressGzip(body, { level: 5 }));
      pending = Promise.resolve(data).then(data => ({ body: data, etag: '"' + createHash("sha256").update(data).digest("base64url") + '"' }));
      cached.set(encoding, pending);
    }
    let variant: Variant;
    try { variant = await pending; }
    catch {
      cached.delete(encoding);
      if (!res.destroyed) { res.writeHead(503, { "cache-control": "no-store" }); res.end(); }
      return;
    }
    if (res.destroyed) return;
    const requestedVersion = new URL(req.url || "/", "http://localhost").searchParams.get("v");
    const immutable = version && (requestedVersion === version || /^\/codex-chunk-[\w-]+\.js$/.test(path));
    const cacheControl = document || !version ? "no-store"
      : immutable ? "private, max-age=31536000, immutable" : "private, no-cache";
    const responseHeaders: Record<string, string> = {
      ...headers,
      "cache-control": cacheControl,
      "x-content-type-options": "nosniff",
      vary: "Accept-Encoding",
      ...(encoding !== "identity" ? { "content-encoding": encoding } : {}),
    };
    if (cacheControl !== "no-store") {
      responseHeaders.etag = variant.etag;
      const tags = req.headers["if-none-match"]?.split(",").map(value => value.trim().replace(/^W\//, ""));
      if (tags?.includes("*") || tags?.includes(variant.etag)) {
        res.writeHead(304, responseHeaders);
        res.end();
        return;
      }
    }
    res.setHeader("content-length", String(variant.body.length));
    res.writeHead(200, responseHeaders);
    res.end(req.method === "HEAD" ? undefined : variant.body);
  };
}
