import type { IncomingMessage, ServerResponse } from "node:http";
import type { StoredPassword } from "./password-store";

type Header = string | string[] | null;
type AccessCheck = {
  remoteAddress?: string;
  hostHeader?: string;
  authorization?: string | null;
  accessToken: string | null;
  cookie?: string | null;
  origin?: string | null;
  fetchSite?: Header;
  forwardedFor?: Header;
  forwarded?: Header;
  realIp?: Header;
  allowLoopback?: boolean;
  passwordRevoked?: (key: string) => boolean;
  now?: number;
};

import { lstatSync, realpathSync, statSync } from "node:fs";
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { resolve, sep } from "node:path";

const BROWSER_RPC_METHODS = new Set([
  "model/list",
  "permissionProfile/list",
  "account/logout",
  "account/rateLimits/read",
  "thread/list",
  "thread/read",
  "thread/delete",
  "thread/name/set",
  "thread/archive",
  "thread/unarchive",
  "thread/fork",
  "thread/compact/start",
  "skills/list",
  "skills/config/write",
  "hooks/list",
  "host/project-hooks/read",
  "host/project-hooks/write",
  "host/project-hooks/update",
  "host/git/status",
  "host/git/refs",
  "host/git/review-target",
  "host/git/action",
  "host/git/worktrees",
  "host/git/worktree/add",
  "host/git/worktree/remove",
  "host/schedule/list",
  "host/schedule/add",
  "host/schedule/set-enabled",
  "host/schedule/remove",
  "host/project/list",
  "host/project/chat-counts",
  "host/project/add",
  "host/project/update",
  "host/project/remove",
  "host/project/archive-threads",
  "review/start",
  "plugin/list",
  "plugin/install",
  "plugin/uninstall",
  "mcpServerStatus/list",
  "host/mcp/config/list",
  "host/mcp/config/save",
  "host/mcp/config/remove",
  "host/web-search/read",
  "host/web-search/save",
  "mcpServer/oauth/login",
  "config/mcpServer/reload",
  "thread/resume",
  "thread/goal/get",
  "thread/goal/set",
  "thread/goal/clear",
  "thread/turns/list",
  "thread/queue/add",
  "thread/queue/list",
  "thread/queue/delete",
  "thread/queue/update",
  "thread/queue/reorder",
  "thread/queue/start",
  "host/thread/live",
  "host/thread/snapshot",
  "host/submission/status",
  "host/runtime/cancel",
  "host/runtime/reconnect",
  "host/runtime/settings/read",
  "host/runtime/settings/save",
  "thread/start",
  "turn/start",
  "turn/steer",
  "turn/interrupt",
]);

const inside = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

function safeEqual(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

const PASSWORD_SESSION_COOKIE = "codex_webui_session";
const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STORED_PASSWORD_VERSION = 1;

function sessionSignature(payload: string, password: string) {
  return createHmac("sha256", password).update(payload).digest("base64url");
}

export function parseCookieHeader(header?: string | null) {
  const values: Record<string, string> = Object.create(null);
  for (const part of String(header || "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const name = part.slice(0, separator).trim();
    if (!name) continue;
    try { values[name] = decodeURIComponent(part.slice(separator + 1).trim()); }
    catch { values[name] = part.slice(separator + 1).trim(); }
  }
  return values;
}

export function createPasswordSession(password: string, { now = Date.now(), ttlMs = DEFAULT_SESSION_TTL_MS } = {}) {
  const expiresAt = now + ttlMs;
  const payload = `${expiresAt}.${randomBytes(24).toString("base64url")}`;
  return { token: `${payload}.${sessionSignature(payload, password)}`, expiresAt };
}

export function verifyPasswordSession(token: string | undefined, password: string | null, { now = Date.now() } = {}) {
  if (!token || !password) return false;
  const pieces = String(token).split(".");
  if (pieces.length !== 3) return false;
  const [expiresText, nonce, signature] = pieces;
  const expiresAt = Number(expiresText);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || !nonce || !signature) return false;
  return safeEqual(signature, sessionSignature(`${expiresText}.${nonce}`, password));
}

export function passwordSessionCookie(token: string, { secure = false, maxAgeSeconds = Math.floor(DEFAULT_SESSION_TTL_MS / 1000) } = {}) {
  return `${PASSWORD_SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
}

export function createStoredPassword(password: string, { salt = randomBytes(16).toString("base64url") } = {}) {
  if (typeof password !== "string" || !password || typeof salt !== "string" || !salt) throw new Error("Password and salt are required");
  const hash = scryptSync(password, salt, 32).toString("base64url");
  return { version: STORED_PASSWORD_VERSION, algorithm: "scrypt", salt, hash } as const;
}

export function isStoredPassword(input: unknown): input is StoredPassword {
  if (typeof input !== "object" || !input) return false;
  const value = input as Partial<StoredPassword>;
  return value?.version === STORED_PASSWORD_VERSION
    && value?.algorithm === "scrypt"
    && typeof value?.salt === "string"
    && value.salt.length >= 16
    && typeof value?.hash === "string"
    && value.hash.length >= 32;
}

export function verifyStoredPassword(password: string, credential: unknown) {
  if (typeof password !== "string" || !isStoredPassword(credential)) return false;
  try { return safeEqual(scryptSync(password, credential.salt, 32).toString("base64url"), credential.hash); }
  catch { return false; }
}

export function storedPasswordSessionSecret(credential: StoredPassword): string;
export function storedPasswordSessionSecret(credential: unknown): string | null;
export function storedPasswordSessionSecret(credential: unknown) {
  if (!isStoredPassword(credential)) return null;
  return createHash("sha256").update(`codex-webui-session:${credential.salt}:${credential.hash}`).digest("base64url");
}

function hostnameOf(hostHeader?: string) {
  if (!hostHeader) return null;
  try { return new URL(`http://${hostHeader}`).hostname.replace(/^\[|\]$/g, "").toLowerCase(); }
  catch { return null; }
}

function isLoopbackAddress(address?: string) {
  const value = (address || "").replace(/^::ffff:/, "").toLowerCase();
  return value === "127.0.0.1" || value === "::1";
}

function isLoopbackHost(hostHeader?: string) {
  const host = hostnameOf(hostHeader);
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

export function isSameOrigin(origin?: string | null, hostHeader?: string) {
  if (!origin) return true;
  try { return new URL(origin).host.toLowerCase() === String(hostHeader || "").toLowerCase(); }
  catch { return false; }
}

export function readPasswordSession(cookie: string | null | undefined, secret: string | null, options?: {now?: number}) {
  const token = parseCookieHeader(cookie)[PASSWORD_SESSION_COOKIE];
  if (!verifyPasswordSession(token, secret, options)) return null;
  return { key: createHash("sha256").update(token).digest("hex"), expires: Number(token.split(".", 1)[0]) };
}

export function hasPasswordSession(cookie: string | null | undefined, secret: string | null, options?: Pick<AccessCheck, "now" | "passwordRevoked">) {
  const session = readPasswordSession(cookie, secret, options);
  return session !== null && !options?.passwordRevoked?.(session.key);
}

function suppliedToken(authorization?: string | null) {
  if (!authorization) return null;
  if (authorization.startsWith("Bearer ")) return authorization.slice(7);
  if (!authorization.startsWith("Basic ")) return null;
  try {
    const decoded = Buffer.from(authorization.slice(6), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    if (separator < 0 || decoded.slice(0, separator) !== "codex") return null;
    return decoded.slice(separator + 1);
  } catch { return null; }
}

export function isAllowedBrowserRpcMethod(method: unknown) {
  return typeof method === "string" && BROWSER_RPC_METHODS.has(method);
}

export function isRequestAuthorized({ remoteAddress, hostHeader, authorization, accessToken, cookie = null, origin = null, fetchSite = null, forwardedFor = null, forwarded = null, realIp = null, allowLoopback = true, passwordRevoked, now = Date.now() }: AccessCheck) {
  if (fetchSite === "cross-site" || !isSameOrigin(origin, hostHeader)) return false;
  const proxied = Boolean(forwardedFor || forwarded || realIp);
  if (allowLoopback && !proxied && isLoopbackAddress(remoteAddress) && isLoopbackHost(hostHeader)) return true;
  if (accessToken) {
    const candidate = suppliedToken(authorization);
    if (candidate != null && safeEqual(candidate, accessToken)) return true;
    return hasPasswordSession(cookie, accessToken, { now, passwordRevoked });
  }
  return false;
}

export function resolveSafeRegularFile(root: string, relativePath: string) {
  try {
    const canonicalRoot = realpathSync(root);
    const candidate = resolve(root, relativePath);
    if (!inside(candidate, resolve(root))) return null;
    const metadata = lstatSync(candidate);
    if (metadata.isSymbolicLink() || !metadata.isFile()) return null;
    const canonicalFile = realpathSync(candidate);
    if (!inside(canonicalFile, canonicalRoot) || !statSync(canonicalFile).isFile()) return null;
    return canonicalFile;
  } catch { return null; }
}

export function unauthorizedResponse(res: ServerResponse) {
  res.writeHead(401, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "www-authenticate": 'Basic realm="AI Workbench", charset="UTF-8"',
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify({ error: "Authentication required" }));
}

export function isAuthorizedHttpRequest(req: IncomingMessage, accessToken: string | null, allowLoopback = true, passwordRevoked?: AccessCheck["passwordRevoked"]) {
  return isRequestAuthorized({
    remoteAddress: req.socket.remoteAddress,
    hostHeader: req.headers.host,
    authorization: req.headers.authorization,
    cookie: req.headers.cookie,
    accessToken,
    origin: req.headers.origin,
    fetchSite: req.headers["sec-fetch-site"],
    forwardedFor: req.headers["x-forwarded-for"],
    forwarded: req.headers.forwarded,
    realIp: req.headers["x-real-ip"],
    allowLoopback,
    passwordRevoked,
  });
}
