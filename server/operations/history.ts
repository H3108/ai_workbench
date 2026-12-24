import { randomUUID } from "node:crypto";
import { isRecord, isTaskTurn, type Params, type TaskTurn } from "../../shared/contracts";
import { isExecuting, transitionStatus, turnStatus, type TaskStatus } from "../../shared/task-lifecycle";
import { historyQueries } from "./queries";
import { openHistoryDatabase, activeRunStatuses as active } from "./history-schema";
import { createHistoryRecovery } from "./history-recovery";
import type { Execution, HistoryListMetrics } from "../../shared/operations";
import { turnReply } from "../codex/task-runner";
import { logFailure } from "../diagnostics";

type Dependencies = {
  defaultCwd: string;
  directory(cwd: unknown): string;
  execute(method: string, params: Params): Promise<unknown>;
  cancelIm(id: number): void;
  connected(): boolean;
  now?: () => number;
  imCheck?: (id: number) => number;
  resolveIm?: (id: number) => void;
};
function excerpt(items: unknown) {
  if (!Array.isArray(items)) return "";
  return items
    .filter((i) => i?.type === "text" && typeof i.text === "string")
    .map((i) => i.text)
    .join("\n")
    .trim()
    .slice(0, 1500);
}

export function createHistory(stateDir: string, deps: Dependencies) {
  const now = deps.now ?? Date.now;
  const db = openHistoryDatabase(stateDir);
  let closed = false;
  const listDurations: number[] = [];
  const allowed = (cwd: string) => {
    try {
      return deps.directory(cwd) === cwd;
    } catch {
      return false;
    }
  };
  const { projects, detail, counts, list: queryList } = historyQueries(db, deps.defaultCwd, allowed, now, enrich);
  function list(query: URLSearchParams) {
    const started = performance.now();
    try {
      return queryList(query);
    } finally {
      if (listDurations.length >= 128) listDurations.shift();
      listDurations.push(performance.now() - started);
    }
  }
  function metrics(): HistoryListMetrics {
    const sorted = [...listDurations].sort((a, b) => a - b);
    return {
      historyListRequests: sorted.length,
      historyListP95Ms: sorted.length ? Math.round(sorted[Math.ceil(sorted.length * .95) - 1] * 100) / 100 : null,
    };
  }
  // Approval requests can arrive before turn/started or the reply to turn/start.
  const pending = new Map<string, Set<string | undefined>>();
  function hasRequest(threadId: string, turnId: string | null) {
    const turns = pending.get(threadId);
    return !!(turns?.has(undefined) || (turnId && turns?.has(turnId)));
  }
  function awaitingApproval(row: Execution) {
    return row.status === "approval" || !!(row.threadId && hasRequest(row.threadId, row.turnId));
  }
  function disconnected() {
    pending.clear();
    if (!closed) db.run("UPDATE runs SET status='running' WHERE status='approval'");
  }
  function enrich(row: Execution) {
    if (row.id.startsWith("im-")) row.failures = deps.imCheck?.(Number(row.id.slice(3))) ?? 0;
    return row;
  }
  function set(id: string, status: TaskStatus, result = "") {
    const current = db.query<{ status: TaskStatus }, [string]>("SELECT status FROM runs WHERE id=?").get(id);
    if (!current || !transitionStatus(current.status, status)) return false;
    if (!isExecuting(status)) db.run("DELETE FROM recovery WHERE id=?", [id]);
    return db.run(
      `UPDATE runs SET status=?,finishedAt=?,result=coalesce(nullif(?,''),result)
      WHERE id=? AND status IN ${active}`,
      [status, isExecuting(status) ? null : now(), result.slice(0, 1500), id],
    ).changes > 0;
  }
  function finishTurn(id: string, status: TaskStatus, result = "") {
    const current = db.query<{ status: TaskStatus }, [string]>("SELECT status FROM runs WHERE id=?").get(id);
    if (status === "cancelled" && current?.status !== "cancelling")
      return set(id, "interrupted", "执行连接已中断，未重复提交，请核对任务状态。");
    return set(id, status, result);
  }
  function observe(cwd: string, threadId: string, turn: TaskTurn, input?: Params) {
    if (!allowed(cwd)) return;
    if (
      db.query(`SELECT 1 FROM im.tasks WHERE threadId=? AND
        (turnId=? OR (turnId IS NULL AND status IN ${active} AND ?=0))`).get(threadId, turn.id, Number(!!input))
    )
      return;
    const prompt = excerpt(input?.input) || excerpt(turn.items?.find((i) => i.type === "userMessage")?.content);
    const model = typeof input?.model === "string" ? input.model.slice(0, 160) : "";
    db.run(
      `INSERT INTO runs(id,source,cwd,prompt,model,threadId,turnId,status,createdAt) VALUES(?,'web',?,?,?,?,?,?,?)
      ON CONFLICT(threadId,turnId) DO UPDATE SET prompt=coalesce(nullif(runs.prompt,''),excluded.prompt),
      model=coalesce(nullif(runs.model,''),excluded.model)`,
      [randomUUID(), cwd, prompt, model, threadId, turn.id,
        hasRequest(threadId, turn.id) ? "approval" : "running", now()],
    );
    const status = turnStatus(turn.status);
    if (status === "running" || status === "interrupted") return;
    const row = db
      .query<{ id: string }, [string, string]>("SELECT id FROM runs WHERE threadId=? AND turnId=?")
      .get(threadId, turn.id);
    if (row) finishTurn(row.id, status, turnReply(turn).text);
  }
  function notification(cwd: string, threadId: string, method: string, params: Params) {
    if (closed) return;
    try {
      if ((method === "turn/started" || method === "turn/completed") && isTaskTurn(params.turn))
        observe(cwd, threadId, params.turn);
      if (method === "item/completed" && typeof params.turnId === "string" && isRecord(params.item)) {
        const item = params.item;
        if (item.type === "agentMessage" && item.phase !== "commentary" && typeof item.text === "string")
          db.run(`UPDATE runs SET result=? WHERE threadId=? AND turnId=? AND status IN ${active}`, [
            item.text.slice(0, 1500),
            threadId,
            params.turnId,
          ]);
        if (item.type === "userMessage")
          db.run("UPDATE runs SET prompt=? WHERE threadId=? AND turnId=? AND prompt='' ", [
            excerpt(item.content),
            threadId,
            params.turnId,
          ]);
      }
    } catch (error) {
      logFailure("history", error);
    }
  }
  function approval(threadId: string, turnId: string | undefined, open: boolean) {
    if (closed) return;
    try {
      const turns = pending.get(threadId) ?? new Set<string | undefined>();
      if (open) turns.add(turnId);
      else turns.delete(turnId);
      if (turns.size) pending.set(threadId, turns);
      else pending.delete(threadId);
      // A fresh request or reply proves that this turn has made progress.
      db.run(
        `DELETE FROM recovery WHERE id IN (
          SELECT id FROM runs WHERE threadId=? AND (? IS NULL OR turnId=?) AND status IN ('running','approval')
        )`,
        [threadId, turnId ?? null, turnId ?? null],
      );
      for (const row of db.query<{ id: string; turnId: string | null }, [string]>(
        "SELECT id,turnId FROM runs WHERE threadId=? AND status IN ('running','approval')",
      ).all(threadId)) {
        const waiting = hasRequest(threadId, row.turnId);
        set(row.id, waiting ? "approval" : "running");
      }
    } catch (error) {
      logFailure("history", error);
    }
  }
  const recovery = createHistoryRecovery({
    db, deps, now, allowed, detail, set, awaitingApproval, isClosed: () => closed,
  });
  const { recordCheck, resolve, cancel, reconcile } = recovery;
  return {
    db,
    list,
    counts,
    detail,
    set,
    notification,
    approval,
    disconnected,
    cancel,
    reconcile,
    recordCheck,
    awaitingApproval,
    resolve,
    projects,
    metrics,
    allowed,
    bindRun(id: string, threadId: string, turn: TaskTurn) {
      // Only a successful response to our own start request establishes ownership.
      // Notifications can precede it, so fold the matching provisional web row into this run.
      db.transaction(() => {
        const prior = db
          .query<Execution, [string, string]>("SELECT * FROM runs WHERE source='web' AND threadId=? AND turnId=?")
          .get(threadId, turn.id);
        if (prior) {
          db.run("DELETE FROM recovery WHERE id=?", [prior.id]);
          db.run("DELETE FROM runs WHERE id=?", [prior.id]);
        }
        const bound = db.run(
          `UPDATE runs SET turnId=?,status=?,finishedAt=?,result=? WHERE id=? AND source='schedule'
            AND threadId=? AND turnId IS NULL AND status IN ${active}`,
          [turn.id, prior?.status ?? (hasRequest(threadId, turn.id) ? "approval" : "running"),
            prior?.finishedAt ?? null, prior?.result ?? "", id, threadId],
        );
        if (!bound.changes) throw Error("Schedule start no longer pending");
        const status = turnStatus(turn.status);
        if (status !== "running" && status !== "interrupted") finishTurn(id, status, turnReply(turn).text);
      }).immediate();
    },
    submitted(cwd: string, params: Params, turn: unknown) {
      if (!closed && typeof params.threadId === "string" && isTaskTurn(turn)) {
        try {
          observe(cwd, params.threadId, turn, params);
        } catch (error) {
          logFailure("history", error);
        }
      }
    },
    close() {
      closed = true;
      recovery.close();
      db.close();
    },
  };
}
export type History = ReturnType<typeof createHistory>;
