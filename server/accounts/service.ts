import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isSameOrigin, parseCookieHeader } from "../auth/server-security.ts";
import { loginPageUrl, safeAccountDestination } from "../../public/common/account-navigation.js";
import { mockCloud } from "./providers/cloud";
import { dingtalk } from "./providers/dingtalk";
import { feishu } from "./providers/feishu";
import type { Application } from "./providers/oauth";
import { AccountStore, randomToken, type Provider } from "./store";

const providers = { feishu, dingtalk, cloud: mockCloud };
const loginProviders: Provider[] = ["cloud", "feishu", "dingtalk"];
const flowSeconds = 600;
const sessionSeconds = 7 * 24 * 60 * 60;
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const validToken = (value: unknown): value is string => typeof value === "string" && /^[\w-]{43}$/.test(value);

export class AccountError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export function readPublicOrigin(value: string | undefined) {
  if (!value) return null;
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.href !== url.origin + "/") {
    throw new Error("AI_WORKBENCH_PUBLIC_ORIGIN must be an HTTPS origin");
  }
  return url.origin;
}

export function readMockLanOrigin(value: string | undefined) {
  if (!value) return null;
  const url = URL.parse(value);
  const privateAddress = url && /^(?:10\.\d+\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)\d+\.\d+$/.test(url.hostname);
  if (!url || !privateAddress || url.protocol !== "http:" || url.username || url.password || url.href !== url.origin + "/") {
    throw new Error("AI_WORKBENCH_MOCK_CLOUD_LAN_ORIGIN must be a private IPv4 HTTP origin");
  }
  return url.origin;
}

export function createAccounts({ directory, origin, mockOrigin, mockLanOrigin = null, request = fetch, now = Date.now }: {
  directory: string; origin: string | null; mockOrigin: string | null; mockLanOrigin?: string | null; request?: typeof fetch; now?: () => number;
}) {
  const activeOrigin = origin ?? mockOrigin;
  const availableProviders: Provider[] = origin ? ["feishu", "dingtalk"] : mockOrigin ? ["cloud"] : [];
  let store = activeOrigin ? new AccountStore(directory) : null;
  // Password-only instances do not need an OAuth origin.
  const sessionStore = () => store ??= new AccountStore(directory);
  const secure = Boolean(origin);
  // Browsers share cookies across ports. Keep simultaneous local demos independent.
  const suffix = mockOrigin ? "_" + new URL(mockOrigin).port : "";
  const sessionName = secure ? "__Host-workbench_account" : "workbench_account" + suffix;
  const flowName = secure ? "__Host-workbench_oauth" : "workbench_oauth" + suffix;
  const host = activeOrigin ? new URL(activeOrigin).host : null;
  const mockLanHost = mockOrigin && mockLanOrigin ? new URL(mockLanOrigin).host : null;

  if (mockOrigin) store!.seedLocalCloud();

  function usesMockLanOrigin(req: IncomingMessage) {
    return Boolean(mockLanHost && req.headers.host?.toLowerCase() === mockLanHost &&
      req.socket.remoteAddress === "127.0.0.1" && req.headers["x-forwarded-for"]);
  }

  function requestOrigin(req: IncomingMessage) {
    if (usesMockLanOrigin(req)) return mockLanOrigin;
    if (!host || req.headers.host?.toLowerCase() !== host) return null;
    if (!mockOrigin) return activeOrigin;
    const direct = req.socket.remoteAddress === "127.0.0.1"
      && !req.headers.forwarded && !req.headers["x-forwarded-for"] && !req.headers["x-real-ip"];
    return direct ? activeOrigin : null;
  }

  function acceptsSession(req: IncomingMessage) {
    const matchedOrigin = requestOrigin(req);
    return Boolean(matchedOrigin && req.headers["sec-fetch-site"] !== "cross-site"
      && (!req.headers.origin || req.headers.origin === matchedOrigin));
  }

  function requireSameOrigin(req: IncomingMessage) {
    if (!acceptsSession(req) || req.headers.origin !== requestOrigin(req)) throw new AccountError("请求来源与工作台地址不匹配。", 403);
  }

  function callbackUrl(req: IncomingMessage, provider: Provider) {
    return `${requestOrigin(req)}/api/auth/${provider}/callback`;
  }

  function cookie(name: string, value: string, maxAge: number) {
    return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
  }

  function integrationState(req: IncomingMessage, provider: Provider) {
    if (!availableProviders.includes(provider) || !acceptsSession(req)) return "unavailable";
    const app = store?.getApplication(provider);
    return app?.subject ? "ready" : app ? "unbound" : "unconfigured";
  }

  function publicStatus(req: IncomingMessage) {
    const methods = loginProviders.map(provider => ({ provider, state: integrationState(req, provider) }));
    return {
      loginPage: Boolean(activeOrigin),
      methods,
      providers: methods.filter(method => method.state === "ready").map(method => method.provider),
    };
  }

  function settings(req: IncomingMessage) {
    const enabled = acceptsSession(req);
    return {
      enabled,
      publicOrigin: requestOrigin(req) ?? activeOrigin,
      providers: (["feishu", "dingtalk", "cloud"] as const).map(provider => {
        const state = integrationState(req, provider);
        const editable = provider !== "cloud" && enabled;
        const app = editable || state === "ready" ? store?.getApplication(provider) : null;
        return {
          provider, state, editable, callback: editable && origin ? callbackUrl(req, provider) : null,
          clientId: provider === "cloud" ? null : app?.clientId ?? null,
          configured: Boolean(app), bound: Boolean(app?.subject), name: app?.name ?? "",
        };
      }),
    };
  }

  function applicationInput(input: Partial<Application> | undefined): Application {
    const clientId = typeof input?.clientId === "string" ? input.clientId.trim() : "";
    const clientSecret = typeof input?.clientSecret === "string" ? input.clientSecret.trim() : "";
    if (!/^[\w.-]{1,256}$/.test(clientId) || !clientSecret || clientSecret.length > 512) {
      throw new AccountError("请填写有效的应用标识和密钥。", 400);
    }
    return { clientId, clientSecret };
  }

  function configure(req: IncomingMessage, provider: Provider, input?: Partial<Application>) {
    requireSameOrigin(req);
    if (provider === "cloud") throw new AccountError("此实例未启用该应用配置。", 404);
    if (req.method === "DELETE") store!.removeApplication(provider);
    else store!.saveApplication(provider, applicationInput(input));
    return settings(req);
  }

  function unlink(req: IncomingMessage, provider: Provider) {
    requireSameOrigin(req);
    if (provider === "cloud") throw new AccountError("此实例未启用该账号绑定。", 404);
    store!.unlink(provider);
    return settings(req);
  }

  function start(req: IncomingMessage, provider: Provider, input: {
    bind?: boolean; returnTo?: string; username?: string; password?: string;
  } | null, owner: boolean) {
    requireSameOrigin(req);
    const bind = input?.bind === true;
    if (bind && provider === "cloud") throw new AccountError("本地虚拟云账号已可直接登录。", 409);
    if (bind && !owner) throw new AccountError("请先使用实例密码或已绑定的账号登录。", 401);
    const app = availableProviders.includes(provider) ? store?.getApplication(provider) : null;
    if (!app || (!bind && !app.subject)) throw new AccountError("请先配置并绑定此账号。", 404);
    if (provider === "cloud" && (input?.username !== "demo" || input.password !== "workbench-demo")) {
      throw new AccountError("云账号或密码有误。", 401);
    }
    if (bind && app.subject) throw new AccountError("此应用已绑定所有者。", 409);
    const state = randomToken();
    const verifier = randomToken();
    const returnTo = typeof input?.returnTo === "string" ? input.returnTo : "";
    const previous = parseCookieHeader(req.headers.cookie)[flowName];
    if (validToken(previous)) store!.cancel(hash(previous));
    const started = now();
    store!.begin(hash(state), hash(verifier), {
      provider, revision: app.revision, purpose: bind ? "bind" : "login",
      destination: bind ? `/accounts?provider=${provider}` : safeAccountDestination(returnTo), expires: started + flowSeconds * 1000,
    }, started);
    return {
      url: providers[provider].authorizationUrl(app, callbackUrl(req, provider), state),
      cookie: cookie(flowName, verifier, flowSeconds),
    };
  }

  async function complete(req: IncomingMessage, provider: Provider, params: URLSearchParams) {
    if (!requestOrigin(req) || !availableProviders.includes(provider)) throw new AccountError("此实例未启用该账号。", 404);
    const state = params.get("state");
    const verifier = parseCookieHeader(req.headers.cookie)[flowName];
    const flow = validToken(state) && validToken(verifier) && store!.consume(hash(state), hash(verifier), provider, now());
    if (!flow) throw new AccountError("授权请求已过期。请返回工作台重试。", 400);
    const cookies = [cookie(flowName, "", 0)];
    const redirect = (result?: string) => {
      if (!result) return { cookies, destination: flow.destination };
      const destination = flow.purpose === "bind" ? flow.destination : loginPageUrl(flow.destination);
      const separator = destination.includes("?") ? "&" : "?";
      return { cookies, destination: `${destination}${separator}accountResult=${result}` };
    };
    const adapter = providers[provider];
    const code = params.get(adapter.codeParameter);
    if (!code || code.length > 2048 || params.has("error")) return redirect("cancelled");
    const app = store!.getApplication(provider);
    if (!app || app.revision !== flow.revision) return redirect("changed");
    let identity;
    try { identity = await adapter.identity(app, callbackUrl(req, provider), code, request); }
    catch { return redirect("failed"); }
    if (flow.purpose === "bind") return redirect(store!.bind(flow, identity) ? "bound" : "changed");
    const token = randomToken();
    const issued = now();
    if (!store!.issue(flow, identity.subject, hash(token), issued, issued + sessionSeconds * 1000)) return redirect("owner");
    cookies.push(cookie(sessionName, token, sessionSeconds));
    return redirect();
  }

  function session(req: IncomingMessage) {
    if (!acceptsSession(req)) return null;
    const token = parseCookieHeader(req.headers.cookie)[sessionName];
    if (!validToken(token)) return null;
    const key = hash(token);
    const record = store!.session(key, now());
    return record ? { key, ...record } : null;
  }

  function logout(req: IncomingMessage) {
    if (!acceptsSession(req)) {
      if (!req.headers.origin || req.headers["sec-fetch-site"] === "cross-site" || !isSameOrigin(req.headers.origin, req.headers.host)) {
        throw new AccountError("请求来源与工作台地址不匹配。", 403);
      }
      return [];
    }
    requireSameOrigin(req);
    const values = parseCookieHeader(req.headers.cookie);
    if (validToken(values[sessionName])) store!.revoke(hash(values[sessionName]));
    if (validToken(values[flowName])) store!.cancel(hash(values[flowName]));
    return [cookie(sessionName, "", 0), cookie(flowName, "", 0)];
  }

  return {
    enabled: Boolean(activeOrigin), secureHost: (req: IncomingMessage) => secure && Boolean(requestOrigin(req)),
    usesMockLanOrigin,
    publicStatus, settings, configure, unlink, start, complete, logout, session,
    sessionActive: (key: string) => Boolean(store?.session(key, now())),
    passwordRevoked: (key: string) => sessionStore().passwordRevoked(key, now()),
    revokePassword: (key: string, expires: number) => sessionStore().revokePassword(key, expires, now()),
    close: () => store?.close(),
  };
}
