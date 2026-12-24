import { randomUUID } from "node:crypto";
import { createCodexTaskRunner } from "./task-runner";
import type { Params } from "../../shared/contracts";
import type { AutomationPage, Schedule, Execution, ScheduleModelState } from "../../shared/operations";
import { isExecuting } from "../../shared/task-lifecycle";
import { logFailure } from "../diagnostics";
import type { History } from "../operations/history";
import {
  ScheduleError,
  migrateSchedules,
  dayStart,
  addSchedule,
  editSchedule,
  nextOccurrence,
} from "../operations/schedule-policy";

const active = "('starting','running','unconfirmed')";
export function createSchedules(
  history: History,
  directory: (cwd: unknown) => string,
  execute: (method: string, params: Params) => Promise<unknown>,
  connected: () => boolean,
  model: { state: () => ScheduleModelState; verify: () => void },
  now = Date.now,
  notify?: (record: Execution, job: Schedule) => void,
) {
  const { db } = history;
  migrateSchedules(db, now());
  let busy = false,
    closed = false;
  const checks = new Map<string, number>();
  const byId = (id: string) => db.query<Schedule, [string]>("SELECT * FROM schedules WHERE id=?").get(id);
  const run = (id: string) => db.query<Execution, [string]>("SELECT * FROM runs WHERE id=?").get(id);
  const activeJobs = () => db.query<Schedule, []>(`SELECT * FROM schedules WHERE status IN ${active}`).all();
  const ready = () => model.state() === "ready";
  function snapshot(): AutomationPage {
    const schedules = db
      .query<Schedule, []>("SELECT * FROM schedules ORDER BY nextAt IS NULL,nextAt")
      .all()
      .filter((s) => history.allowed(s.cwd));
    return {
      schedules: schedules.map((job) => {
        if ((job.status === "running" || job.status === "unconfirmed") && job.runId) {
          const current = run(job.runId);
          if (current && isExecuting(current.status)) {
            if (history.awaitingApproval(current)) return { ...job, status: "approval" };
            if (job.status === "running") return { ...job, status: current.status };
          }
        }
        return job;
      }),
      projects: [...new Set([...history.projects(), ...schedules.map((s) => s.cwd)])],
      ready: ready(),
      modelState: model.state(),
    };
  }
  function manage(method: string, params: Params) {
    let cwd: string;
    try {
      cwd = directory(params.cwd);
    } catch {
      throw new ScheduleError("项目不可用，请检查工作区路径。");
    }
    const action = method.slice("host/schedule/".length);
    if (action === "add") addSchedule(db, cwd, params, now());
    else if (action !== "list") {
      const job = typeof params.id === "string" ? byId(params.id) : null;
      if (!job || job.cwd !== cwd) throw new ScheduleError("计划不可用。");
      const inFlight = ["starting", "running", "unconfirmed"].includes(job.status);
      if (action === "remove") {
        if (inFlight) throw new ScheduleError("请先在任务记录中确认执行结束。");
        db.run("DELETE FROM schedules WHERE id=?", [job.id]);
      } else if (action === "edit") {
        if (inFlight) throw new ScheduleError("计划正在执行或等待核对，请在任务结束后编辑。");
        let newCwd: string;
        try {
          newCwd = directory(params.newCwd);
        } catch {
          throw new ScheduleError("项目不可用，请检查工作区路径。");
        }
        editSchedule(db, job, newCwd, params, now());
      } else if (action === "set-enabled") {
        if (typeof params.enabled !== "boolean" || job.nextAt === null)
          throw new ScheduleError("该计划无法切换状态。");
        db.run("UPDATE schedules SET enabled=?,revision=revision+1 WHERE id=?", [Number(params.enabled), job.id]);
      } else if (action === "run") {
        if (params.runId !== job.runId) throw new ScheduleError("执行记录已更新，请刷新后重试。");
        if (busy || !ready()) throw new ScheduleError("请先验证模型连接，或等待当前操作完成。");
        const id = claim(job, true);
        busy = true;
        void start(job, id)
          .catch((e) => logFailure("schedule", e))
          .finally(() => {
            busy = false;
          });
      } else if (action === "resolve" && job.status === "unconfirmed" && job.runId && job.runId === params.runId) {
        const current = run(job.runId);
        if (busy || !current || history.awaitingApproval(current) || !isExecuting(current.status))
          throw new ScheduleError("正在更新任务状态，请稍后核对。");
        history.set(job.runId, "interrupted", "所有者已核对原对话并确认任务已结束。");
        db.run(
          "UPDATE schedules SET enabled=0,status='interrupted',note='已人工确认结束，计划已暂停。' WHERE id=?",
          [job.id],
        );
        checks.delete(job.id);
        const record = run(job.runId);
        if (record) notify?.(record, job);
      } else throw new ScheduleError("操作不可用。");
    }
    return {
      schedules: db
        .query<Schedule, [string]>("SELECT * FROM schedules WHERE cwd=? ORDER BY nextAt IS NULL,nextAt")
        .all(cwd),
    };
  }

  function ensureEligible(job: Schedule, at: number) {
    if (!history.allowed(job.cwd)) throw new ScheduleError("项目路径已变更。");
    if (activeJobs().some((row) => history.allowed(row.cwd)))
      throw new ScheduleError("已有自动化在运行或等待核对。");
    if (
      db
        .query("SELECT 1 FROM history WHERE cwd=? AND status IN ('running','approval','cancelling') LIMIT 1")
        .get(job.cwd)
    )
      throw new ScheduleError("该项目有任务正在执行。");
    const total = db
      .query<{ n: number }, [string, number]>("SELECT count(*) n FROM runs WHERE scheduleId=? AND createdAt>=?")
      .get(job.id, dayStart(at, job.zone))!;
    if (total.n >= job.dailyLimit) throw new ScheduleError("已达到此计划的每日上限。");
  }
  // Moving the cursor and inserting the execution record must commit together before the first RPC.
  const claim = (job: Schedule, manual: boolean) =>
    db
      .transaction(() => {
        const at = now();
        ensureEligible(job, at);
        const id = randomUUID();
        const next =
          manual && (!job.enabled || job.nextAt === null || job.nextAt > at)
            ? job.nextAt
            : nextOccurrence(job, at);
        const result = db.run(
          `UPDATE schedules SET runId=?,nextAt=?,status='starting',threadId=NULL,turnId=NULL,note=''
      WHERE id=? AND runId IS ? AND nextAt IS ? AND enabled=?`,
          [id, next, job.id, job.runId, job.nextAt, job.enabled],
        );
        if (!result.changes) throw new ScheduleError("计划已更新。");
        db.run(
          `INSERT INTO runs(id,source,cwd,prompt,model,scheduleId,status,createdAt) VALUES(?,'schedule',?,?,?,?,'running',?)`,
          [id, job.cwd, job.prompt.slice(0, 1500), job.model, job.id, at],
        );
        return id;
      })
      .immediate();
  const runner = (job: Schedule) => createCodexTaskRunner(execute, job.cwd, connected, job);
  function settle(job: Schedule, record: Execution) {
    if (isExecuting(record.status)) return false;
    checks.delete(job.id);
    db.run(
      "UPDATE schedules SET status=?,turnId=?,note=CASE WHEN note LIKE '超时%' THEN note ELSE '' END WHERE id=? AND runId=?",
      [record.status, record.turnId, job.id, record.id],
    );
    notify?.(record, job);
    return true;
  }
  async function start(job: Schedule, id: string) {
    try {
      const agent = runner(job);
      const threadId = await agent.createThread();
      if (closed) return;
      if (!ready() || !history.allowed(job.cwd)) throw new ScheduleError("执行前模型或项目已变更。");
      db.transaction(() => {
        db.run("UPDATE runs SET threadId=? WHERE id=?", [threadId, id]);
        db.run("UPDATE schedules SET threadId=? WHERE id=?", [threadId, job.id]);
      }).immediate();
      const turn = await agent.start(threadId, job.prompt);
      if (closed) return;
      history.bindRun(id, threadId, turn);
      if (!settle(job, run(id)!)) {
        db.run("UPDATE schedules SET status='running',turnId=? WHERE id=?", [turn.id, job.id]);
        checks.set(job.id, now() + 30000);
      }
    } catch {
      if (closed) return;
      if (!run(id)?.threadId) {
        history.set(id, "failed", "启动失败，请检查模型连接和项目路径。");
        settle(job, run(id)!);
      } else {
        db.run("UPDATE schedules SET status='unconfirmed',note='未收到启动结果，正在核对原对话。' WHERE id=?", [
          job.id,
        ]);
      }
    }
  }
  async function reconcile(job: Schedule) {
    const record = job.runId ? run(job.runId) : null;
    if (!record || settle(job, record) || !record.threadId) return;
    if (!connected() || !history.allowed(job.cwd)) return;
    const expired = now() >= record.createdAt + job.timeoutMinutes * 60000;
    if (
      expired &&
      record.turnId &&
      job.status !== "unconfirmed" &&
      record.status !== "cancelling" &&
      (!job.note.startsWith("超时") || (checks.get(job.id) ?? 0) <= now())
    ) {
      db.run("UPDATE schedules SET note='超时，已请求停止。' WHERE id=?", [job.id]);
      checks.set(job.id, now() + 15000);
      try {
        await history.cancel(record.id);
        return;
      } catch {
        // The turn may already be finished. Inspect it before retrying an interrupt.
        if (closed || settle(job, run(record.id)!)) return;
        db.run("UPDATE schedules SET note='超时，停止失败，稍后重试。' WHERE id=?", [job.id]);
      }
    } else if ((checks.get(job.id) ?? 0) > now()) {
      return;
    }
    checks.set(job.id, now() + 30000);
    const result = await runner(job)
      .inspect(record.threadId, record.turnId)
      .catch(() => null);
    if (closed || byId(job.id)?.runId !== record.id || settle(job, run(record.id)!)) return;
    if (!result || result.status === "unknown") {
      if (history.awaitingApproval(run(record.id)!)) return;
      history.recordCheck(record, false);
      db.run("UPDATE schedules SET status='unconfirmed',note='执行状态待核对，已阻止重复提交。' WHERE id=?", [
        job.id,
      ]);
    } else if (result.status === "running") {
      history.recordCheck(record, true);
      db.run(
        "UPDATE schedules SET status='running',turnId=?,note=CASE WHEN note LIKE '超时%' THEN note ELSE '' END WHERE id=?",
        [result.turnId, job.id],
      );
    } else {
      history.set(record.id, result.status, result.text);
      settle(job, run(record.id)!);
    }
  }
  async function poll() {
    if (closed || busy) return;
    busy = true;
    try {
      for (const job of activeJobs()) {
        await reconcile(job);
        if (closed) return;
      }
      if (activeJobs().some((row) => history.allowed(row.cwd))) return;
      const due = db
        .query<Schedule, [number]>("SELECT * FROM schedules WHERE enabled=1 AND nextAt<=? ORDER BY nextAt")
        .all(now());

      for (const job of due) {
        try {
          if (!ready()) {
            ensureEligible(job, now());
            model.verify();
            return;
          }
          const id = claim(job, false);
          await start(job, id);
          break;
        } catch (error) {
          if (!(error instanceof ScheduleError)) throw error;
          if (job.note !== error.message)
            db.run("UPDATE schedules SET note=? WHERE id=?", [error.message, job.id]);
        }
      }
    } finally {
      busy = false;
    }
  }
  const timer = setInterval(() => void poll().catch((e) => logFailure("schedule", e)), 2000);
  timer.unref();
  return {
    snapshot,
    manage,
    poll,
    close() {
      closed = true;
      clearInterval(timer);
    },
  };
}
