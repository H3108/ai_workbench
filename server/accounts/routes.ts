import {logFailure} from "../diagnostics";
import type { IncomingMessage, ServerResponse } from "node:http";
import { passwordSessionCookie } from "../auth/server-security.ts";
import { AccountError, createAccounts } from "./service";
import type { Provider } from "./store";
import { isRecord } from "../../shared/contracts";

const providerRoute = /^\/api\/auth\/(feishu|dingtalk|cloud)\/(app|binding|start|callback)$/;
const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" };

export function accountRoutes(accounts: ReturnType<typeof createAccounts>, {
  authorized, readBody, sessionsChanged,
}: {
  authorized(req: IncomingMessage): boolean;
  readBody(req: IncomingMessage, limit: number): Promise<unknown>;
  sessionsChanged(logout?: IncomingMessage): void;
}) {
  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const match = providerRoute.exec(url.pathname);
    const settingsRoute = url.pathname === "/api/auth/accounts";
    const logoutRoute = url.pathname === "/api/auth/logout";
    if (!match && !settingsRoute && !logoutRoute) return false;

    const send = (status: number, payload: object, extra = {}) => {
      res.writeHead(status, { ...headers, "content-type": "application/json; charset=utf-8", ...extra });
      res.end(JSON.stringify(payload));
    };
    const body = async () => {
      try { return await readBody(req, 4096); }
      catch { throw new AccountError("无法读取请求。", 400); }
    };
    const provider = match?.[1] as Provider;
    const action = match?.[2];
    const allowed = settingsRoute || action === "callback" ? ["GET"]
      : action === "app" ? ["PUT", "DELETE"] : action === "binding" ? ["DELETE"] : ["POST"];
    if (!allowed.includes(req.method || "")) {
      send(405, { error: "此操作不支持当前请求方式。" }, { allow: allowed.join(", ") });
      return true;
    }

    try {
      if ((settingsRoute || action === "app" || action === "binding") && !authorized(req)) throw new AccountError("请先登录工作台。", 401);
      if (settingsRoute) send(200, accounts.settings(req));
      else if (logoutRoute) {
        const cookies = accounts.logout(req);
        cookies.push(passwordSessionCookie("", { secure: accounts.secureHost(req) || Boolean((req.socket as { encrypted?: boolean }).encrypted), maxAgeSeconds: 0 }));
        sessionsChanged(req);
        send(200, { ok: true }, { "set-cookie": cookies });
      } else if (action === "app") {
        const input = req.method === "PUT" ? await body() : undefined;
        if (!authorized(req)) throw new AccountError("请先登录工作台。", 401);
        const result = accounts.configure(req, provider, isRecord(input) ? input : undefined);
        sessionsChanged();
        send(200, result);
      } else if (action === "binding") {
        const result = accounts.unlink(req, provider);
        sessionsChanged();
        send(200, result);
      } else if (action === "start") {
        const input = await body();
        const { cookie, url } = accounts.start(req, provider, isRecord(input) ? input : null, authorized(req));
        send(200, { url }, { "set-cookie": cookie });
      } else {
        const { destination, cookies } = await accounts.complete(req, provider, url.searchParams);
        res.writeHead(303, { ...headers, location: destination, "set-cookie": cookies });
        res.end();
      }
    } catch (error) {
      if (error instanceof AccountError) send(error.status, { error: error.message });
      else {
        logFailure("account.route",error);
        send(500, { error: "工作台暂时无法处理账号请求。请稍后重试。" });
      }
    }
    return true;
  };
}
