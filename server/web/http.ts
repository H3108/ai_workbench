import type { IncomingMessage, ServerResponse } from "node:http";
import { gzip } from "node:zlib";

export async function readJsonBody(req: IncomingMessage, maxBytes = 256_000) {
  let body = "";
  let bytes = 0;
  req.setEncoding("utf8");
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > maxBytes) {
      req.resume();
      throw new Error("Bridge payload too large");
    }
    body += chunk;
  }
  try { return JSON.parse(body || "{}"); }
  catch { throw new Error("Invalid JSON payload"); }
}

export function sendJson(res: ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}) {
  const json = JSON.stringify(data);
  const compress = json.length >= 4096 && res.req?.url?.split("?")[0] === "/api/rpc" &&
    /(?:^|,)\s*gzip\s*(?:;\s*q=(?:1(?:\.0*)?|0\.\d*[1-9]\d*))?\s*(?:,|$)/i.test(res.req.headers["accept-encoding"] || "");
  const respond = (body: Buffer | string, compressed: boolean) => {
    if (res.destroyed) return;
    res.setHeader("content-length", Buffer.byteLength(body));
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(compressed ? { "content-encoding": "gzip", vary: "Accept-Encoding" } : {}),
      ...headers,
    });
    res.end(body);
  };
  if (compress) gzip(json, { level: 1 }, (error, body) => respond(error ? json : body, !error));
  else respond(json, false);
}

export function sendError(res: ServerResponse, status: number, error: string, headers?: Record<string, string>) {
  sendJson(res, status, { error }, headers);
}
