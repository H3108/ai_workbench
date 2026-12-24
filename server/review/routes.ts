import type { IncomingMessage, ServerResponse } from "node:http";
import { readJsonBody, sendError, sendJson } from "../web/http";
import { applyReviewPatch } from "./review-service.ts";
import { parseReviewPatchRequest, type ReviewDiffStore } from "./review-state.ts";

export function reviewRoutes(diffs: ReviewDiffStore, directoryForThread: (id: string) => Promise<string>) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST") return sendError(res, 405, "Method not allowed", { allow: "POST" });
    try {
      const { threadId, turnId, action } = parseReviewPatchRequest(await readJsonBody(req, 2_000_000));
      const { diff } = diffs.begin(threadId, turnId, action);
      let success = false;
      try {
        const cwd = await directoryForThread(threadId);
        const result = await applyReviewPatch({ cwd, diff, action }, [cwd]);
        success = true;
        sendJson(res, 200, result);
      } finally {
        diffs.finish(threadId, turnId, action, success);
      }
    } catch (error) {
      sendError(res, 400, error instanceof Error ? error.message : String(error));
    }
  };
}
