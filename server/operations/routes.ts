import type { IncomingMessage, ServerResponse } from "node:http";
import { readJsonBody, sendError, sendJson } from "../web/http";
import type { History } from "./history";
import { logFailure } from "../diagnostics";

import type { createSchedules } from "../codex/schedules";
import { ScheduleError } from "./schedule-policy";
import type { createMonitor } from "./monitor";

export function operationsRoutes(
  history: History,
  monitor: ReturnType<typeof createMonitor>,
  schedules: ReturnType<typeof createSchedules>,
) {
  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const path = url.pathname;
    try {
      if (path === "/api/automation") {
        if (req.method === "GET") return sendJson(res, 200, schedules.snapshot());
        if (req.method !== "POST") return sendError(res, 405, "请求方式错误。");
        if (!req.headers["content-type"]?.startsWith("application/json"))
          return sendError(res, 415, "请提交 JSON。");
        const data = await readJsonBody(req).catch(() => null);
        if (!data || !["add", "edit", "remove", "set-enabled", "run", "resolve"].includes(data.action))
          return sendError(res, 400, "操作无效。");
        schedules.manage("host/schedule/" + data.action, data);
        return sendJson(res, 200, { ok: true });
      }
      if (path === "/api/monitoring" && req.method === "GET")
        return sendJson(res, 200, await monitor.read(Number(url.searchParams.get("hours"))));
      if (path === "/api/tasks" && req.method === "GET") return sendJson(res, 200, history.list(url.searchParams));
      const match = /^\/api\/tasks\/([\w-]+)(\/(?:cancel|resolve))?$/.exec(path);
      if (!match) return sendError(res, 404, "找不到该请求。");
      const row = history.detail(match[1]);
      if (!row) return sendError(res, 404, "任务不可用。");
      if (!match[2] && req.method === "GET") return sendJson(res, 200, row);
      if (match[2] && req.method === "POST") {
        try {
          if (match[2] === "/resolve") history.resolve(row.id);
          else await history.cancel(row.id);
        } catch {
          return sendError(res, 409, "任务状态已变化或暂时无法停止，请刷新后核对。");
        }
        return sendJson(res, 200, history.detail(row.id));
      }
      sendError(res, 405, "请求方式错误。");
    } catch (error) {
      if (error instanceof ScheduleError) return sendError(res, 400, error.message);
      logFailure("operations", error);
      sendError(res, 500, "暂时无法读取运行记录。");
    }
  };
}
