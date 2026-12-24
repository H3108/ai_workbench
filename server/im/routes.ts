import type { IncomingMessage, ServerResponse } from "node:http";
import { isSameOrigin } from "../auth/server-security.ts";
import { ImError, type createIm } from "./service";
import type { Platform } from "./types";
import { sendJson } from "../web/http";
import { isRecord } from "../../shared/contracts";

const botRoute = /^\/api\/im\/(feishu|dingtalk)(?:\/(pairing|group))?$/;

export function imRoutes(im: ReturnType<typeof createIm>, readBody: (req: IncomingMessage, limit: number) => Promise<unknown>) {
  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const send = (status: number, payload: object, allow?: string) =>
      sendJson(res, status, payload, allow ? { allow } : undefined);
    const match = botRoute.exec(url.pathname);
    const overview = url.pathname === "/api/im";
    const approvals = url.pathname === "/api/im/approvals";
    if (!overview && !approvals && !match) return send(404, { error: "未找到机器人配置。" });
    const action = match?.[2];
    const allowed = overview || approvals ? ["GET"] : action === "pairing" ? ["POST"] : ["PUT", "DELETE"];
    if (!allowed.includes(req.method || "")) return send(405, { error: "不支持此请求方式。" }, allowed.join(", "));
    try {
      if (overview) return send(200, im.snapshot());
      if (approvals) return send(200, { approvals: im.approvalsFor(url.searchParams.get("threadId") || "") });
      if (!req.headers.origin || !isSameOrigin(req.headers.origin, req.headers.host) || req.headers["sec-fetch-site"] === "cross-site") {
        throw new ImError("请求来源与工作台地址不匹配。", 403);
      }
      const platform = match![1] as Platform;
      if (action === "pairing") return send(200, im.pairing(platform));
      if (action === "group" || req.method === "PUT") {
        let input;
        try { input = await readBody(req, 4096); }
        catch { throw new ImError("无法读取机器人设置。"); }
        if (action === "group") {
          const data = isRecord(input) ? input : {};
          if (typeof data.chatId !== "string" || !data.chatId || data.chatId.length > 512) throw new ImError("请选择群聊。");
          const label = typeof data.label === "string" ? data.label.trim() : undefined;
          if (label && label.length > 80) throw new ImError("群名称最多 80 个字符。");
          const cwd = typeof data.cwd === "string" ? data.cwd : undefined;
          if (cwd && cwd.length > 2048) throw new ImError("请选择工作台已有项目。");
          return send(200, im.group(platform, data.chatId, req.method === "DELETE", label, cwd));
        }
        return send(200, im.configure(platform, isRecord(input) ? input : {}));
      }
      return send(200, im.remove(platform));
    } catch (error) {
      if (error instanceof ImError) send(error.status, { error: error.message });
      else {
        console.error("[im] settings request failed");
        send(500, { error: "工作台暂时无法处理机器人设置。" });
      }
    }
  };
}
