import { relative, resolve, isAbsolute, sep } from "node:path";
import { isRecord } from "../../shared/contracts";
import { unifiedDiffFromFileChanges, type FileChange } from "../../shared/file-changes";
import type { ReviewDiffStore } from "./review-state.ts";

function workspaceFileChangeDiff(cwd: string, changes: FileChange[]) {
  const normalized = [];
  for (const change of changes) {
    const path = change?.path || change?.filePath;
    if (typeof path !== "string" || !path) return "";
    const projectPath = relative(cwd, resolve(cwd, path));
    if (!projectPath || isAbsolute(projectPath) || projectPath === ".." || projectPath.startsWith(".." + sep)) {
      return "";
    }
    normalized.push({ ...change, path: projectPath.split(sep).join("/") });
  }
  return unifiedDiffFromFileChanges(normalized);
}

export function createDiffRecorder(reviewDiffs: ReviewDiffStore, directory: (id: string) => string | undefined) {
  function recordFileChangeDiff({ threadId, turnId, changes }: { threadId?: unknown; turnId?: unknown; changes?: unknown }) {
    if (typeof threadId !== "string" || typeof turnId !== "string") return;
    const cwd = directory(threadId);
    if (!cwd || !Array.isArray(changes)) return;
    const diff = workspaceFileChangeDiff(cwd, changes);
    if (diff) reviewDiffs.record({ threadId, turnId, diff });
  }

  function recordReviewDiffsFromRpc(method: string, params: unknown, result: unknown) {
    if (!["thread/read", "thread/resume", "thread/turns/list"].includes(method)) return;
    const response = isRecord(result) ? result : {};
    const thread = isRecord(response.thread) ? response.thread : {};
    const input = isRecord(params) ? params : {};
    const threadId = thread.id || input.threadId;
    const turns = thread.turns || response.data || [];
    if (typeof threadId !== "string" || !Array.isArray(turns)) return;
    const cwd = directory(threadId);
    if (!cwd) return;
    for (const turn of turns) {
      if (!isRecord(turn)) continue;
      const changes = (Array.isArray(turn.items) ? turn.items : []).flatMap(item =>
        isRecord(item) && item.type === "fileChange" && Array.isArray(item.changes) ? item.changes : [],
      );
      const diff = workspaceFileChangeDiff(cwd, changes);
      if (typeof turn?.id === "string" && diff) reviewDiffs.record({ threadId, turnId: turn.id, diff });
    }
  }

  return { recordFileChangeDiff, recordReviewDiffsFromRpc };
}
