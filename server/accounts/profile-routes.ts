import {logFailure} from "../diagnostics";
import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJson } from "../web/http";
import {
  type createAccountIdentityLoader, type AccountIdentity,
  fetchProfileAvatar,
  isLocalAccountRequest,
  resolveAccountIdentity,
  toPublicAccountIdentity,
} from "./profile-service";

export function profileRoutes(accountLoader: ReturnType<typeof createAccountIdentityLoader<AccountIdentity>>) {
  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const proxied = Boolean(req.headers["x-forwarded-for"] || req.headers.forwarded || req.headers["x-real-ip"]);
    if (proxied || !isLocalAccountRequest(req.socket.remoteAddress, req.headers.host, req.headers["sec-fetch-site"] as string | undefined)) {
      sendJson(res, 403, { error: "Account identity is available only on localhost" });
      return;
    }
    try {
      const account = await accountLoader.get(url.searchParams.get("refresh") === "1");
      if (url.pathname === "/api/account") {
        sendJson(res, 200, toPublicAccountIdentity(account));
        return;
      }
      if (!account.imageUrl) {
        sendJson(res, 404, { error: "No profile avatar" });
        return;
      }
      const avatar = await fetchProfileAvatar(account.imageUrl);
      res.writeHead(200, {
        "content-type": avatar.contentType,
        "content-length": String(avatar.body.byteLength),
        "cache-control": "private, max-age=300",
        "x-content-type-options": "nosniff",
      });
      res.end(avatar.body);
    } catch (error) {
      logFailure("account.request",error);
      if (url.pathname === "/api/account/avatar") {
        sendJson(res, 502, { error: "Profile avatar unavailable" });
        return;
      }
      sendJson(res, 200, toPublicAccountIdentity(await resolveAccountIdentity({ account: null, requiresOpenaiAuth: true })));
    }
  };
}
