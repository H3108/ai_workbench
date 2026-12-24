import {logFailure} from "../diagnostics";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { createAccounts, readMockLanOrigin, readPublicOrigin } from "../accounts/service";
import { accountRoutes } from "../accounts/routes";
import { readJsonBody, sendError } from "../web/http";
import {
  createPasswordSession,
  createStoredPassword,
  hasPasswordSession,
  isAuthorizedHttpRequest,
  isRequestAuthorized,
  passwordSessionCookie,
  readPasswordSession,
  storedPasswordSessionSecret,
  verifyStoredPassword,
} from "./server-security.ts";
import { loadStoredPassword, passwordStorePath, saveStoredPassword, type StoredPassword } from "./password-store";
import { workbenchEnv } from "../workbench/environment";
import { createLoginRateLimit } from "./login-rate-limit";
import { isRecord } from "../../shared/contracts";

export function createAuth(host: string, port: number, workbenchData: string, instanceCodexHome: string) {
  const accessToken = workbenchEnv("ACCESS_TOKEN") || null;
  const environmentPassword = workbenchEnv("PASSWORD") || null;
  const managedPasswordPath = passwordStorePath({ CODEX_HOME: instanceCodexHome });
  let managedPassword: StoredPassword | null = environmentPassword || accessToken ? null : loadStoredPassword(managedPasswordPath);
  let authSecret = environmentPassword || accessToken || storedPasswordSessionSecret(managedPassword);
  const loginRateLimit = createLoginRateLimit();
  let passwordSetupInProgress = false;
  const localhostOnly = host === "127.0.0.1" || host === "::1" || host === "localhost";
  if (!localhostOnly && !accessToken && (environmentPassword?.length ?? 0) < 12 && !managedPassword) {
    throw new Error("Set AI_WORKBENCH_PASSWORD to at least 12 characters before using a non-loopback HOST");
  }
  const publicOrigin = readPublicOrigin(process.env.AI_WORKBENCH_PUBLIC_ORIGIN);
  const healthToken = workbenchEnv("HEALTH_TOKEN") || null;
  // Replace automatic loopback access only in an otherwise unconfigured dev instance.
  // A configured password, token or public origin must never enable a demo account implicitly.
  const demoRequested = process.argv.includes("--demo-login");
  const unconfiguredLocal = host === "127.0.0.1" && !publicOrigin && !authSecret;
  if (demoRequested && !unconfiguredLocal) {
    throw new Error("Demo login requires 127.0.0.1 with no public origin or existing credentials");
  }
  const devCloud = demoRequested || (unconfiguredLocal && process.env.AI_WORKBENCH_WATCH_FRONTEND === "1" &&
    process.env.AI_WORKBENCH_MOCK_CLOUD === undefined);
  const mockCloudEnabled = devCloud || process.env.AI_WORKBENCH_MOCK_CLOUD === "1";
  if (mockCloudEnabled && (host !== "127.0.0.1" || publicOrigin)) {
    throw new Error("AI_WORKBENCH_MOCK_CLOUD requires HOST=127.0.0.1 and no public origin");
  }
  const mockLanOrigin = readMockLanOrigin(process.env.AI_WORKBENCH_MOCK_CLOUD_LAN_ORIGIN);
  if (mockLanOrigin && !mockCloudEnabled) {
    throw new Error("AI_WORKBENCH_MOCK_CLOUD_LAN_ORIGIN requires AI_WORKBENCH_MOCK_CLOUD=1");
  }
  if ((publicOrigin || (mockCloudEnabled && !devCloud)) && !accessToken && (environmentPassword?.length ?? 0) < 12 && !managedPassword) {
    throw new Error("Set AI_WORKBENCH_PASSWORD to at least 12 characters before enabling account integrations");
  }
  const accounts = createAccounts({
    directory: join(workbenchData, "accounts"),
    origin: publicOrigin,
    mockOrigin: mockCloudEnabled ? `http://127.0.0.1:${port}` : null,
    mockLanOrigin,
  });
  function authorized(req: IncomingMessage, accountSession = accounts.session(req)) {
    return Boolean(accountSession) || (!accounts.usesMockLanOrigin(req) && isAuthorizedHttpRequest(req, authSecret, !accounts.enabled, accounts.passwordRevoked));
  }
  function sessionOwner(req: IncomingMessage) {
    return accounts.session(req)?.key ?? readPasswordSession(req.headers.cookie, authSecret)?.key ?? "instance-owner";
  }
  const accountConnections = new Map<() => void, () => boolean>();
  function watchAccountSession(req: IncomingMessage, close: () => void) {
    const account = accounts.session(req);
    const session = account ?? readPasswordSession(req.headers.cookie, authSecret);
    if (!session) return () => {};
    accountConnections.set(close, account
      ? () => accounts.sessionActive(session.key)
      : () => !accounts.passwordRevoked(session.key));
    const timer = setTimeout(close, Math.max(0, session.expires - Date.now()));
    timer.unref();
    return () => {
      clearTimeout(timer);
      accountConnections.delete(close);
    };
  }
  const handleAccountRoute = accountRoutes(accounts, {
    authorized, readBody: readJsonBody,
    sessionsChanged(logout) {
      const session = logout && readPasswordSession(logout.headers.cookie, authSecret);
      if (session) accounts.revokePassword(session.key, session.expires);
      for (const [close, active] of accountConnections) if (!active()) close();
    },
  });

  function passwordSetupRequired() {
    return !localhostOnly && !authSecret;
  }

  function browserPasswordConfigured() {
    return Boolean(environmentPassword || managedPassword || accessToken);
  }

  function healthAuthorized(req: IncomingMessage) {
    if (authorized(req)) return true;
    return Boolean(healthToken && isAuthorizedHttpRequest(req, healthToken, false));
  }

  function requestMatchesSecret(req: IncomingMessage, submittedPassword: string, expectedSecret: string | null) {
    if (!submittedPassword || !expectedSecret) return false;
    return isRequestAuthorized({
      remoteAddress: req.socket.remoteAddress,
      hostHeader: req.headers.host,
      authorization: `Bearer ${submittedPassword}`,
      accessToken: expectedSecret,
      origin: req.headers.origin,
      fetchSite: req.headers["sec-fetch-site"],
      forwardedFor: req.headers["x-forwarded-for"],
      forwarded: req.headers.forwarded,
      realIp: req.headers["x-real-ip"],
      allowLoopback: false,
    });
  }

  function validBrowserPassword(req: IncomingMessage, submittedPassword: string) {
    if (environmentPassword) return requestMatchesSecret(req, submittedPassword, environmentPassword);
    if (managedPassword) {
      if (!requestMatchesSecret(req, submittedPassword, submittedPassword)) return false;
      return verifyStoredPassword(submittedPassword, managedPassword);
    }
    return requestMatchesSecret(req, submittedPassword, accessToken);
  }

  function issueBrowserSession(req: IncomingMessage, res: ServerResponse) {
    if (!authSecret) throw new Error("Authentication is not configured");
    const session = createPasswordSession(authSecret);
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "set-cookie": passwordSessionCookie(session.token, { secure: accounts.secureHost(req) || Boolean((req.socket as { encrypted?: boolean }).encrypted) }),
      "x-content-type-options": "nosniff",
    });
    res.end(JSON.stringify({ ok: true }));
  }

  async function handleAuth(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (url.pathname === "/api/auth/status") {
      const accountSession = accounts.session(req);
      const authenticated = authorized(req, accountSession);
      const automaticLocalAccess = !accounts.enabled && isAuthorizedHttpRequest(req, null);
      const passwordSession = authenticated && hasPasswordSession(req.headers.cookie, authSecret, {passwordRevoked: accounts.passwordRevoked});
      let identity = null;
      if (accountSession) identity = { kind: accountSession.provider, displayName: accountSession.name };
      else if (automaticLocalAccess) identity = { kind: "local" };
      else if (passwordSession) identity = { kind: "password" };
      else if (authenticated) identity = { kind: "access" };
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.end(JSON.stringify({
        setupRequired: passwordSetupRequired() && !authenticated,
        passwordRequired: !accounts.usesMockLanOrigin(req) && browserPasswordConfigured(),
        authenticated,
        canLogout: !automaticLocalAccess && (Boolean(accountSession) || passwordSession),
        ...(mockCloudEnabled && req.headers.host === `localhost:${port}` ? { localDemo: true } : {}),
        identity,
        ...accounts.publicStatus(req),
      }));
      return true;
    }
    if (url.pathname === "/api/auth/setup") {
      if (req.method !== "POST") {
        sendError(res, 405, "Method not allowed", { allow: "POST" });
        return true;
      }
      let payload: unknown;
      try { payload = await readJsonBody(req, 4096); }
      catch (error) {
        sendError(res, 400, error instanceof Error ? error.message : "Invalid setup request");
        return true;
      }
      const submittedPassword = isRecord(payload) && typeof payload.password === "string" ? payload.password : "";
      if (submittedPassword.length < 12 || submittedPassword.length > 256) {
        sendError(res, 400, "Password must be between 12 and 256 characters");
        return true;
      }
      if (!requestMatchesSecret(req, submittedPassword, submittedPassword)) {
        sendError(res, 403, "Password setup request was rejected");
        return true;
      }
      if (!passwordSetupRequired() || passwordSetupInProgress) {
        sendError(res, 409, "Password setup is no longer available");
        return true;
      }
      passwordSetupInProgress = true;
      try {
        const credential = createStoredPassword(submittedPassword) as StoredPassword;
        saveStoredPassword(managedPasswordPath, credential);
        managedPassword = credential;
        authSecret = storedPasswordSessionSecret(credential);
        issueBrowserSession(req, res);
      } catch (error: unknown) {
        if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
          try {
            managedPassword = loadStoredPassword(managedPasswordPath);
            authSecret = storedPasswordSessionSecret(managedPassword);
          } catch { /* Keep the original exclusive-create failure as the response. */ }
          sendError(res, 409, "Password setup is no longer available");
        } else {
          logFailure("auth.setup",error);
          sendError(res, 500, "Unable to save the password");
        }
      } finally {
        passwordSetupInProgress = false;
      }
      return true;
    }
    if (url.pathname === "/api/auth/login") {
      if (accounts.usesMockLanOrigin(req)) {
        sendError(res, 403, "请使用虚拟云账号登录。");
        return true;
      }
      if (req.method !== "POST") {
        sendError(res, 405, "Method not allowed", { allow: "POST" });
        return true;
      }
      const loginKey = `${req.socket.remoteAddress || "unknown"}|${req.headers.host || ""}`;
      const rate = loginRateLimit.check(loginKey);
      if (!rate.allowed) {
        sendError(res, 429, "登录尝试过于频繁，请稍后重试。", {
          "retry-after": String(Math.ceil(rate.retryAfterMs / 1000)),
        });
        return true;
      }
      let payload: unknown;
      try { payload = await readJsonBody(req, 4096); }
      catch {
        loginRateLimit.failure(loginKey);
        sendError(res, 401, "Incorrect password");
        return true;
      }
      const submittedPassword = isRecord(payload) && typeof payload.password === "string" ? payload.password : "";
      if (!validBrowserPassword(req, submittedPassword)) {
        loginRateLimit.failure(loginKey);
        sendError(res, 401, "Incorrect password");
        return true;
      }
      loginRateLimit.success(loginKey);
      issueBrowserSession(req, res);
      return true;
    }
    return handleAccountRoute(req, res, url);
  }

  return { authorized, healthAuthorized, handleAuth, watchAccountSession, sessionOwner, publicOrigin, localhostOnly, close: accounts.close };
}
