import {logFailure} from "../diagnostics";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readJsonBody, sendError, sendJson } from "../web/http";
import { WorkbenchError, type createWorkbench } from "./service";

async function readCustomApiPayload(req: IncomingMessage) {
  try {
    return await readJsonBody(req, 24_576);
  } catch {
    throw new WorkbenchError("请检查 Base URL、模型 ID 和 API Key。", 400);
  }
}

export function workbenchRoutes(workbench: ReturnType<typeof createWorkbench>) {
  const workbenchActions = new Map<string, (req: IncomingMessage) => Promise<unknown>>([
    ["/api/workbench/login", workbench.startLogin],
    ["/api/workbench/login/cancel", workbench.cancelLogin],
    ["/api/workbench/login/api-key", async (req) => {
      let payload: { apiKey?: unknown };
      try {
        payload = await readJsonBody(req, 4096);
      } catch {
        throw new WorkbenchError("请输入有效的 OpenAI API Key。", 400);
      }
      await workbench.loginWithApiKey(payload?.apiKey);
    }],
    ["/api/workbench/login/custom-api/models", async (req) => workbench.listCustomApiModels(await readCustomApiPayload(req))],
    ["/api/workbench/login/custom-api", async (req) => workbench.saveCustomApi(await readCustomApiPayload(req))],
    ["/api/workbench/verify", workbench.verifyModel],
  ]);

  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const statusRoute = url.pathname === "/api/workbench/status";
    const action = workbenchActions.get(url.pathname);
    if (!statusRoute && !action) {
      sendError(res, 404, "页面不存在。");
      return;
    }
    const method = statusRoute ? "GET" : "POST";
    if (req.method !== method) {
      sendError(res, 405, "此操作不支持当前请求方式。", { allow: method });
      return;
    }
    try {
      const actionResult = action ? await action(req) : undefined;
      const result = actionResult ?? await workbench.status();
      sendJson(res, 200, result);
    } catch (error) {
      if (!(error instanceof WorkbenchError)) logFailure("workbench.request",error);
      sendError(res, error instanceof WorkbenchError ? error.status : 500,
        error instanceof WorkbenchError ? error.message : "工作台暂时无法完成操作。请稍后重试。");
    }
  };
}
