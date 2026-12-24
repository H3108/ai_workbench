import type { Database } from "bun:sqlite";
import type { Params } from "../../shared/contracts";
import { isExecuting, type TaskStatus } from "../../shared/task-lifecycle";
import type { Execution } from "../../shared/operations";
import { createCodexTaskRunner } from "../codex/task-runner";
import { logFailure } from "../diagnostics";
import { activeRunStatuses as active } from "./history-schema";

type RecoveryDependencies = {
  execute(method: string, params: Params): Promise<unknown>;
  cancelIm(id: number): void;
  connected(): boolean;
  resolveIm?: (id: number) => void;
};

export function createHistoryRecovery({
  db, deps, now, allowed, detail, set, awaitingApproval, isClosed,
}: {
  db: Database;
  deps: RecoveryDependencies;
  now: () => number;
  allowed: (cwd: string) => boolean;
  detail: (id: string) => Execution | null;
  set: (id: string, status: TaskStatus, result?: string) => void;
  awaitingApproval: (row: Execution) => boolean;
  isClosed: () => boolean;
}) {
  function recordCheck(row: Execution, found: boolean) {
    if (!isExecuting(row.status) || detail(row.id)?.status !== row.status) return;
    if (awaitingApproval(row)) {
      if (found && row.status === "cancelling") set(row.id, "approval");
      return;
    }
    db.run(
      `INSERT INTO recovery VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET
      failures=CASE WHEN excluded.failures=0 THEN 0 ELSE recovery.failures+1 END,checkedAt=excluded.checkedAt`,
      [row.id, found ? 0 : 1, now()],
    );
    if (found && row.status === "cancelling") {
      set(row.id, "running");
    }
  }
  function resolve(id: string) {
    const row = detail(id);
    if (!row || row.source === "schedule" || awaitingApproval(row) || !isExecuting(row.status) || (row.failures ?? 0) < 3)
      throw new Error("状态已变化");
    if (row.id.startsWith("im-")) {
      if (!deps.resolveIm) throw Error("IM不可用");
      return deps.resolveIm(Number(row.id.slice(3)));
    }
    set(id, "interrupted", "所有者已核对原对话并确认执行结束。");
  }
  async function cancel(id: string) {
    const row = detail(id);
    if (!row) throw new Error("任务不可用。");
    if (row.id.startsWith("im-")) return deps.cancelIm(Number(row.id.slice(3)));
    if (!isExecuting(row.status) || !row.threadId || !row.turnId)
      throw new Error("任务未运行或仍在启动，请刷新后重试。");
    if (row.status === "cancelling" && !row.failures) return;
    set(id, "cancelling");
    db.run("DELETE FROM recovery WHERE id=?", [id]);
    try {
      await deps.execute("turn/interrupt", { threadId: row.threadId, turnId: row.turnId });
    } catch {
      // Approval requests can arrive or be answered while the interrupt is in flight.
      const current = !isClosed() && detail(id);
      if (current && current.status === "cancelling")
        set(id, awaitingApproval(current) ? "approval" : "running");
      throw new Error("暂时无法停止任务，请在原对话核对状态。");
    }
  }
  let checking = false;
  const checkingThreads = new Set<string>();
  const inspecting = new Set<string>();
  async function reconcile(threadId?: string) {
    if (isClosed() || !deps.connected() || (threadId ? checkingThreads.has(threadId) : checking)) return;
    if (threadId) checkingThreads.add(threadId);
    else checking = true;
    try {
      const rows = db
        .query<Execution, [string | null, string | null]>(
          `SELECT runs.*,recovery.failures,recovery.checkedAt FROM runs LEFT JOIN recovery USING(id)
           WHERE source='web' AND status IN ${active} AND (? IS NULL OR threadId=?)`,
        )
        .all(threadId ?? null, threadId ?? null);
      for (const row of rows) {
        if (isClosed() || !deps.connected()) return;
        if (!row.threadId || !allowed(row.cwd)) continue;
        if (!threadId && row.checkedAt && now() - row.checkedAt < Math.min(300000, 15000 * 2 ** Math.min(5, row.failures ?? 0)))
          continue;
        // A thread-idle event can race the periodic sweep.
        if (inspecting.has(row.id)) continue;
        inspecting.add(row.id);
        const runner = createCodexTaskRunner(deps.execute, row.cwd, deps.connected);
        const outcome = await runner.inspect(row.threadId, row.turnId).catch(() => null)
          .finally(() => inspecting.delete(row.id));
        if (isClosed()) return;
        if (outcome && outcome.status !== "unknown" && outcome.status !== "running") {
          const status = outcome.status === "cancelled" && row.status !== "cancelling" ? "interrupted" : outcome.status;
          set(row.id, status, status === "interrupted"
            ? "执行连接已中断，未重复提交，请核对任务状态。" : outcome.text);
        } else recordCheck(row, outcome?.status === "running");
      }
    } finally {
      if (threadId) checkingThreads.delete(threadId);
      else checking = false;
    }
  }
  const timer = setInterval(() => void reconcile().catch((e) => logFailure("history", e)), 30000);
  timer.unref();
  return { recordCheck, resolve, cancel, reconcile, close: () => clearInterval(timer) };
}
