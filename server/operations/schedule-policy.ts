import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import type { Schedule } from "../../shared/operations";
import type { Params } from "../../shared/contracts";

type Zoned = { epochMilliseconds: number; add(delta: { days: number }): Zoned; startOfDay(): Zoned };
// Bun 1.4 provides Temporal at runtime, ahead of the ES2023 TypeScript library.
declare const Temporal: {
  Instant: { fromEpochMilliseconds(ms: number): { toZonedDateTimeISO(zone: string): Zoned } };
};
const local = (at: number, zone: string) => Temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(zone);
export const dayStart = (at: number, zone: string) => local(at, zone).startOfDay().epochMilliseconds;

export function nextOccurrence(
  row: Pick<Schedule, "cadence" | "anchor" | "zone" | "intervalMinutes">,
  now: number,
) {
  if (row.cadence === "once") return null;
  const period = row.intervalMinutes * 60000;
  const steps = Math.max(1, Math.floor((now - row.anchor) / period));
  if (row.cadence === "daily" || row.cadence === "weekly") {
    const days = row.cadence === "daily" ? 1 : 7;
    const base = local(row.anchor, row.zone);
    // Always derive from the original wall time, including the day after a DST gap.
    for (let i = Math.max(1, steps - 1); ; i++) {
      const at = base.add({ days: i * days }).epochMilliseconds;
      if (at > now) return at;
    }
  }
  return row.anchor + (Math.floor((now - row.anchor) / period) + 1) * period;
}

export class ScheduleError extends Error {}
function integer(value: unknown, min: number, max: number) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new ScheduleError(`请输入 ${min} 至 ${max} 的整数。`);
  return n;
}
export function addSchedule(db: Database, cwd: string, p: Params, now: number) {
  const key = p.requestId;
  if (key === undefined) return insertSchedule(db, cwd, p, now);
  if (typeof key !== "string" || !/^(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.test(key))
    throw new ScheduleError("创建请求编号无效。");
  // Keep the original input digest separate from mutable fields such as nextAt and enabled.
  const digest = createHash("sha256").update(JSON.stringify([
    cwd, p.name, p.prompt, p.nextAt, p.zone, p.cadence, p.intervalMinutes,
    p.permission, p.model, p.timeoutMinutes, p.dailyLimit, p.enabled,
  ])).digest("hex");
  db.transaction(() => {
    const prior = db.query<{ digest: string; scheduleId: string }, [string]>(
      "SELECT digest,scheduleId FROM schedule_requests WHERE requestId=?",
    ).get(key);
    if (prior) {
      if (prior.digest !== digest) throw new ScheduleError("创建请求内容已变更，请核对计划。");
      if (!db.query("SELECT 1 FROM schedules WHERE id=?").get(prior.scheduleId))
        throw new ScheduleError("原计划已删除，请重新新建计划。");
      return;
    }
    const id = insertSchedule(db, cwd, p, now);
    db.run("INSERT INTO schedule_requests(requestId,digest,scheduleId) VALUES(?,?,?)", [key, digest, id]);
  }).immediate();
}

function scheduleFields(p: Params, now: number, existing?: Schedule) {
  const prompt = typeof p.prompt === "string" ? p.prompt.trim() : "";
  if (!prompt || prompt.length > 10000) throw new ScheduleError("请输入 1 至 10000 字的任务描述。");
  const cadence = String(p.cadence ?? (integer(p.intervalMinutes ?? 0, 0, 525600) ? "interval" : "once"));
  const interval =
    cadence === "interval"
      ? integer(p.intervalMinutes, 1, 525600)
      : new Map([
          ["once", 0],
          ["hourly", 60],
          ["daily", 1440],
          ["weekly", 10080],
        ]).get(cadence);
  if (interval === undefined) throw new ScheduleError("请选择重复周期。");
  const keepTiming = existing && p.nextAt === undefined && cadence === existing.cadence && interval === existing.intervalMinutes;
  const at = keepTiming ? existing.nextAt : Number(p.nextAt);
  const zone = keepTiming ? existing.zone : String(p.zone ?? "UTC");
  const anchor = keepTiming ? existing.anchor : at!;
  if (!keepTiming) {
    if (at === null || !Number.isSafeInteger(at) || at <= now || at > 253402300799999)
      throw new ScheduleError("请选择未来的开始时间。");
    try {
      dayStart(at, zone);
    } catch {
      throw new ScheduleError("时区无效，请使用 Asia/Shanghai 等时区名称。");
    }
  }
  if (p.enabled !== undefined && typeof p.enabled !== "boolean") throw new ScheduleError("启用状态无效。");
  const permission = p.permission ?? "read-only";
  if (permission !== "workspace-write" && permission !== "read-only") throw new ScheduleError("执行权限无效。");
  const model = String(p.model ?? "").trim();
  if (model && !/^[a-zA-Z0-9._:/-]{1,160}$/.test(model)) throw new ScheduleError("模型 ID 无效。");
  const name = String(p.name ?? "")
    .trim()
    .slice(0, 80);
  return [prompt, at, interval, p.enabled === false ? 0 : 1, name, cadence, zone, anchor,
    permission, model, integer(p.timeoutMinutes ?? 30, 1, 1440), integer(p.dailyLimit ?? 24, 1, 1440)] as const;
}

function insertSchedule(db: Database, cwd: string, p: Params, now: number) {
  const fields = scheduleFields(p, now);
  const id = randomUUID();
  db.run(
    `INSERT INTO schedules(id,cwd,prompt,nextAt,intervalMinutes,enabled,name,cadence,zone,anchor,permission,model,timeoutMinutes,dailyLimit)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [id, cwd, ...fields],
  );
  return id;
}

export function editSchedule(db: Database, job: Schedule, cwd: string, p: Params, now: number) {
  if (p.revision !== job.revision || p.runId !== job.runId)
    throw new ScheduleError("计划已更新，请重新打开编辑后重试。");
  const fields = scheduleFields(p, now, job);
  const result = db.run(
    `UPDATE schedules SET cwd=?,prompt=?,nextAt=?,intervalMinutes=?,enabled=?,name=?,cadence=?,zone=?,anchor=?,
    permission=?,model=?,timeoutMinutes=?,dailyLimit=?,note='',revision=revision+1
    WHERE id=? AND revision=? AND runId IS ? AND status NOT IN ('starting','running','unconfirmed')`,
    [cwd, ...fields, job.id, job.revision, job.runId],
  );
  if (!result.changes) throw new ScheduleError("计划状态已变化，请刷新后重试。");
}
export function migrateSchedules(db: Database, now: number) {
  db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY, cwd TEXT NOT NULL, prompt TEXT NOT NULL, nextAt INTEGER,
      intervalMinutes INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending', threadId TEXT, turnId TEXT
    );
    CREATE INDEX IF NOT EXISTS schedule_due ON schedules(enabled,nextAt);
    CREATE TABLE IF NOT EXISTS schedule_requests(
      requestId TEXT PRIMARY KEY, digest TEXT NOT NULL, scheduleId TEXT NOT NULL
    );`);
    const cols = db.query<{ name: string }, []>("PRAGMA table_info(schedules)").all();
    if (!cols.some((col) => col.name === "runId")) {
      // Preserve existing projects' permissions, interval semantics and the last known thread.
      db.exec(`ALTER TABLE schedules ADD COLUMN runId TEXT;
      ALTER TABLE schedules ADD COLUMN name TEXT NOT NULL DEFAULT '';
      ALTER TABLE schedules ADD COLUMN cadence TEXT NOT NULL DEFAULT 'once';
      ALTER TABLE schedules ADD COLUMN anchor INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE schedules ADD COLUMN zone TEXT NOT NULL DEFAULT 'UTC';
      ALTER TABLE schedules ADD COLUMN permission TEXT NOT NULL DEFAULT 'workspace-write';
      ALTER TABLE schedules ADD COLUMN model TEXT NOT NULL DEFAULT '';
      ALTER TABLE schedules ADD COLUMN timeoutMinutes INTEGER NOT NULL DEFAULT 1440;
      ALTER TABLE schedules ADD COLUMN dailyLimit INTEGER NOT NULL DEFAULT 1440;
      ALTER TABLE schedules ADD COLUMN note TEXT NOT NULL DEFAULT '';
      UPDATE schedules SET cadence=CASE WHEN intervalMinutes>0 THEN 'interval' ELSE 'once' END,anchor=coalesce(nextAt,0);
      UPDATE schedules SET runId='legacy-'||id WHERE status IN ('running','starting','unconfirmed');`);
      db.run(
        `INSERT OR IGNORE INTO runs(id,source,cwd,prompt,scheduleId,threadId,turnId,status,createdAt)
      SELECT runId,'schedule',cwd,prompt,id,threadId,turnId,'running',? FROM schedules WHERE runId IS NOT NULL`,
        [now],
      );
    }
    if (!cols.some((col) => col.name === "revision"))
      db.exec("ALTER TABLE schedules ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
    // The thread ID is committed before starting a turn. With no ID, no model request was sent.
    db.run(
      `UPDATE runs SET status='interrupted',finishedAt=?,result='服务在提交前重启，未重复提交。'
    WHERE source='schedule' AND threadId IS NULL AND status='running'`,
      [now],
    );
  }).immediate();
}
