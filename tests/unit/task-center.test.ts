import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImStore } from "../../server/im/store";
import { createHistory } from "../../server/operations/history";

import { createSchedules } from "../../server/codex/schedules";
import { nextOccurrence } from "../../server/operations/schedule-policy";
import { backup, restore } from "../../scripts/backup";
import { Database } from "bun:sqlite";
import type { Params } from "../../shared/contracts";

function fixture(inspect?: (method: string, params: Params) => Promise<unknown>, now = Date.now, accessible = () => true) {
  const root = mkdtempSync(join(tmpdir(), "history-"));
  const im = new ImStore(join(root, "im"));
  const cancelled: (number | string)[] = [];
  const history = createHistory(root, {
    now,
    defaultCwd: "project",
    directory(cwd) {
      if (cwd !== "project" || !accessible()) throw Error();
      return cwd;
    },
    execute: async (method, params) => {
      cancelled.push(method);
      return inspect ? inspect(method, params) : {};
    },
    cancelIm: (id) => cancelled.push(id),
    connected: () => true,
  });
  const close = () => {
    history.close();
    im.close();
    rmSync(root, { recursive: true, force: true });
  };
  clean.push(close);
  return { history, im, root, cancelled };
}
const clean: (() => void)[] = [];
afterEach(() => {
  while (clean.length) clean.pop()?.();
});
test("conversation grouping survives text edits and tracks structural writes on either connection", () => {
  const { history, root } = fixture();
  const db = history.db;
  const other = new Database(join(root, "im", "im.sqlite"));
  const list = (q = "") => history.list(new URLSearchParams({ view: "conversations", q }));
  const revision = () => db.query("SELECT m.revision web,i.revision robot FROM main.conversation_revision m CROSS JOIN im.conversation_revision i").get();
  try {
    db.run("INSERT INTO runs(id,source,cwd,prompt,threadId,status,createdAt) VALUES('r','web','project','initial','chat','running',1)");
    expect(list().total).toBe(1);
    other.run(`INSERT INTO tasks(platform,generation,chatId,kind,senderId,cwd,prompt,threadId,status,createdAt)
      VALUES('feishu','g','chat','direct','u','project','prompt','other','running',2)`);
    expect(list().total).toBe(2);
    const before = revision();
    expect(list("新内容").total).toBe(0);
    db.run("UPDATE runs SET result='新内容', status='running'");
    other.run("UPDATE tasks SET prompt='新内容'");
    expect(list("新内容").total).toBe(2);
    expect(revision()).toEqual(before);
    other.run("UPDATE tasks SET prompt='changed'");
    expect(list("新内容").total).toBe(1);
    other.run("UPDATE tasks SET threadId='chat', status='failed'");
    expect(list().total).toBe(1);
    expect(list().facets?.failed).toBe(1);
    db.run("UPDATE runs SET createdAt=3");
    expect(list().tasks[0].id).toBe("r");
    db.run("UPDATE runs SET cwd='unavailable'");
    expect(list().tasks[0].conversation?.count).toBe(1);
    other.run("DELETE FROM tasks");
    expect(list().total).toBe(0);
  } finally {
    other.close();
  }
});
test("scope and counts follow directory access changes without database writes", () => {
  let accessible = true;
  const { history } = fixture(undefined, Date.now, () => accessible);
  history.notification("project", "abc", "turn/started", { turn: { id: "t" } });
  const list = () => history.list(new URLSearchParams("view=conversations"));
  expect(list().total).toBe(1);
  expect(history.counts().active).toBe(1);
  accessible = false;
  expect(list()).toMatchObject({ tasks: [], projects: [], total: 0 });
  expect(history.counts().active).toBe(0);
  accessible = true;
  expect(list().total).toBe(1);
  expect(history.counts().active).toBe(1);
});
test("history list metrics keep a bounded P95 sample", () => {
  const { history } = fixture();
  expect(history.metrics()).toEqual({ historyListRequests: 0, historyListP95Ms: null });
  history.list(new URLSearchParams());
  expect(history.metrics().historyListRequests).toBe(1);
  for (let i = 0; i < 130; i++) history.list(new URLSearchParams("view=conversations"));
  expect(history.metrics().historyListRequests).toBe(128);
  expect(history.metrics().historyListP95Ms).toBeGreaterThanOrEqual(0);
});
test("final event before start reply stays terminal and gains request metadata", () => {
  const { history } = fixture();
  history.notification("project", "abc", "turn/completed", { turn: { id: "t", status: "completed" } });
  history.submitted(
    "project",
    { threadId: "abc", input: [{ type: "text", text: "read code" }], model: "demo" },
    { id: "t", status: "inProgress" },
  );
  history.approval("abc", "t", true);
  const rows = history.list(new URLSearchParams("q=Code&source=web")).tasks;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ model: "demo", status: "completed" });
  expect(history.counts().completed).toBe(1);
});
test("checking an idle thread resolves its interrupted review turn without touching other chats", async () => {
  const { history, cancelled } = fixture(async () => ({
    data: [
      { id: "review", status: "completed" },
      { id: "review-worker", status: "interrupted" },
    ],
  }));
  history.notification("project", "abc", "turn/started", { turn: { id: "review-worker", status: "inProgress" } });
  history.notification("project", "other", "turn/started", { turn: { id: "other-turn", status: "inProgress" } });
  await history.reconcile("abc");
  const runs = history.list(new URLSearchParams()).tasks;
  expect(runs.find(run => run.threadId === "abc")?.status).toBe("interrupted");
  expect(runs.find(run => run.threadId === "other")?.status).toBe("running");
  expect(cancelled).toEqual(["thread/turns/list"]);
});
test("approvals and cancellation wait for agent confirmation and respect project scope", async () => {
  const { history, cancelled } = fixture();
  history.notification("project", "abc", "turn/started", { turn: { id: "t" } });
  history.notification("hidden", "xyz", "turn/started", { turn: { id: "t" } });
  history.approval("abc", "t", true);
  const [row] = history.list(new URLSearchParams("status=approval")).tasks;
  expect(history.counts().active).toBe(1);
  await history.cancel(row.id);
  expect(history.detail(row.id)?.status).toBe("cancelling");
  history.notification("project", "abc", "turn/completed", { turn: { id: "t", status: "interrupted" } });
  expect(history.detail(row.id)?.status).toBe("cancelled");
  expect(cancelled).toEqual(["turn/interrupt"]);
});
test("an interrupted agent is distinct from an acknowledged user cancellation", async () => {
  const { history } = fixture();
  history.notification("project", "lost", "turn/started", { turn: { id: "lost-turn", status: "inProgress" } });
  history.notification("project", "lost", "turn/completed", { turn: { id: "lost-turn", status: "interrupted" } });
  expect(history.list(new URLSearchParams()).tasks[0]).toMatchObject({
    status: "interrupted", result: "执行连接已中断，未重复提交，请核对任务状态。",
  });
  history.notification("project", "cancelled", "turn/started", { turn: { id: "cancel-turn", status: "inProgress" } });
  const row = history.list(new URLSearchParams()).tasks.find(task => task.threadId === "cancelled")!;
  await history.cancel(row.id);
  history.notification("project", "cancelled", "turn/completed", { turn: { id: "cancel-turn", status: "interrupted" } });
  expect(history.detail(row.id)?.status).toBe("cancelled");
});
test("a failed interrupt uses current approval state and never revives a completed task", async () => {
  for (const scenario of ["requested", "answered", "finished"]) {
    const interrupt = Promise.withResolvers<unknown>();
    const { history } = fixture(() => interrupt.promise);
    history.notification("project", "abc", "turn/started", { turn: { id: "t" } });
    if (scenario === "answered") history.approval("abc", "t", true);
    const [row] = history.list(new URLSearchParams()).tasks;
    const stopped = history.cancel(row.id);
    if (scenario === "finished")
      history.notification("project", "abc", "turn/completed", { turn: { id: "t", status: "completed" } });
    else history.approval("abc", "t", scenario === "requested");
    interrupt.reject(Error("not acknowledged"));
    await expect(stopped).rejects.toThrow("核对状态");
    expect(history.detail(row.id)?.status).toBe(
      scenario === "finished" ? "completed" : scenario === "requested" ? "approval" : "running",
    );
  }
});
test("late schedule and IM responses cannot rewrite the outcome of finished work", () => {
  const { history, im } = fixture();
  history.db.exec(`
    INSERT INTO runs(id,source,cwd,status,threadId,createdAt) VALUES('s','schedule','project','interrupted','abc',1);
    INSERT INTO im.tasks(platform,generation,chatId,kind,senderId,prompt,status,createdAt,cwd,result)
      VALUES('dingtalk','g','c','direct','u','test','completed',2,'project','original');
  `);
  history.notification("project", "abc", "turn/started", { turn: { id: "t" } });
  expect(() => history.bindRun("s", "abc", { id: "t", status: "inProgress" })).toThrow("no longer pending");
  expect(history.detail("s")?.status).toBe("interrupted");
  expect(history.list(new URLSearchParams("source=web")).tasks).toHaveLength(1);
  expect(im.setStatus(1, "completed", "completed", "stale")).toBe(false);
  expect(history.detail("im-1")?.result).toBe("original");
});
test("robot runs are queried once and cancelled through the bot service", async () => {
  const { history, cancelled } = fixture();
  history.db.run(
    "INSERT INTO im.tasks(platform,generation,chatId,kind,senderId,prompt,status,threadId,turnId,createdAt,cwd) VALUES('feishu','g','c','direct','u','hi','running','abc','t',1,'project')",
  );
  history.notification("project", "abc", "turn/started", { turn: { id: "t" } });
  const rows = history.list(new URLSearchParams()).tasks;
  expect(rows).toHaveLength(1);
  expect(rows[0].source).toBe("feishu");
  expect(rows[0]).not.toHaveProperty("senderId");
  await history.cancel(rows[0].id);
  expect(cancelled).toEqual([1]);
});

function scheduled(verify = (): void => {}, interrupt?: () => Promise<unknown>) {
  const f = fixture(interrupt);
  let now = Date.now(),
    ready = true,
    fail = false;
  const requests: { method: string; params: Params }[] = [];
  const open = (inspect?: () => Promise<unknown>) => {
    const instance = createSchedules(
      f.history,
      () => "project",
      async (method, params) => {
        requests.push({ method, params });
        if (method === "thread/start") return { thread: { id: "sched-thread" } };
        if (method === "thread/turns/list" && inspect) return inspect();
        if (method === "turn/start" && !fail) return { turn: { id: "sched-turn", status: "inProgress" } };
        throw Error("timeout");
      },
      () => true,
      { state: () => (ready ? "ready" : "unchecked"), verify },
      () => now,
    );
    clean.push(instance.close);
    return instance;
  };
  return {
    ...f,
    open,
    requests,
    advance: (ms: number) => (now += ms),
    ready: (r: boolean) => (ready = r),
    fail: () => (fail = true),
    options: {
      cwd: "project",
      prompt: "test",
      nextAt: now + 100,
      intervalMinutes: 1,
      timeoutMinutes: 1,
      dailyLimit: 1,
    },
  };
}
test("a missed completion and rejected timeout interrupt do not block the scheduler forever", async () => {
  const f = scheduled(undefined, async () => { throw Error("already finished"); });
  const s = f.open(async () => ({ data: [{ id: "sched-turn", status: "completed" }] }));
  s.manage("host/schedule/add", { ...f.options, cadence: "once" });
  f.advance(200);
  await s.poll();
  f.advance(61000);
  await s.poll();
  f.advance(31000);
  await s.poll();
  expect(s.snapshot().schedules[0].status).toBe("completed");
  expect(f.history.counts().active).toBe(0);
  expect(f.cancelled).toEqual(["turn/interrupt"]);
});

test("an unreachable expired turn waits for a successful check before interrupting again", async () => {
  const f = scheduled(undefined, async () => { throw Error("unreachable"); });
  const s = f.open();
  s.manage("host/schedule/add", { ...f.options, cadence: "once" });
  f.advance(200);
  await s.poll();
  f.advance(61000);
  await s.poll();
  f.advance(2000);
  await s.poll();
  expect(s.snapshot().schedules[0].status).toBe("unconfirmed");
  expect(f.cancelled).toEqual(["turn/interrupt"]);
});

test("periodic and idle checks count one failed read of the same turn only once", async () => {
  const { history, cancelled } = fixture(async () => { throw Error("offline"); });
  history.notification("project", "abc", "turn/started", { turn: { id: "t" } });
  await Promise.all([history.reconcile(), history.reconcile("abc")]);
  expect(cancelled).toEqual(["thread/turns/list"]);
  expect(history.list(new URLSearchParams()).tasks[0].failures).toBe(1);
});

test("a new approval invalidates previous failures and a late failed read", async () => {
  const { history } = fixture(async () => { throw Error("offline"); });
  history.notification("project", "abc", "turn/started", { turn: { id: "t" } });
  const [row] = history.list(new URLSearchParams()).tasks;
  for (let i = 0; i < 3; i++) history.recordCheck(row, false);
  const pending = history.reconcile("abc");
  history.approval("abc", "t", true);
  await pending;
  expect(history.detail(row.id)).toMatchObject({ status: "approval", failures: 0 });
  expect(() => history.resolve(row.id)).toThrow();
});

test("a resolved unbound IM run cannot hide later web work from the scheduler", async () => {
  const f = scheduled();
  const s = f.open();
  f.history.db.run(
    "INSERT INTO im.tasks(platform,generation,chatId,kind,senderId,prompt,status,threadId,createdAt,cwd) VALUES('feishu','g','c','direct','u','hi','running','chat',1,'project')",
  );
  const start = (id: string) =>
    f.history.notification("project", "chat", "turn/started", { turn: { id, status: "inProgress" } });
  start("before-bind");
  expect(f.history.list(new URLSearchParams()).tasks).toHaveLength(1);
  f.history.db.run("UPDATE im.tasks SET status='interrupted' WHERE threadId='chat'");
  start("next");
  f.history.submitted("project", { threadId: "chat" }, { id: "next", status: "inProgress" });
  expect(f.history.counts().active).toBe(1);
  s.manage("host/schedule/add", f.options);
  f.advance(200);
  await s.poll();
  expect(f.requests).toHaveLength(0);
  f.history.notification("project", "chat", "turn/completed", { turn: { id: "next", status: "completed" } });
  await s.poll();
  expect(f.requests.filter(r => r.method === "turn/start")).toHaveLength(1);
});

test("approval arriving before the turn stays scoped and blocks manual release until resolved", async () => {
  const { history } = fixture(async () => { throw Error("offline"); });
  history.approval("a", "x", true);
  for (const id of ["x", "other"])
    history.notification("project", "a", "turn/started", { turn: { id, status: "inProgress" } });
  const rows = history.list(new URLSearchParams()).tasks;
  const row = rows.find(r => r.turnId === "x")!;
  expect(row.status).toBe("approval");
  expect(rows.find(r => r.turnId === "other")?.status).toBe("running");
  for (let i = 0; i < 3; i++) await history.reconcile("a");
  expect(() => history.resolve(row.id)).toThrow();
  history.approval("a", "x", false);
  expect(history.detail(row.id)).toMatchObject({ status: "running", failures: 0 });
});

test("pending approval cannot be force-released after three failed checks", async () => {
  const { history } = fixture(async () => { throw Error("offline"); });
  history.submitted("project", { threadId: "a" }, { id: "x", status: "inProgress" });
  history.approval("a", "x", true);
  const row = history.list(new URLSearchParams()).tasks[0];
  for (let i = 0; i < 3; i++) await history.reconcile("a");
  expect(() => history.resolve(row.id)).toThrow();
  expect(history.detail(row.id)?.status).toBe("approval");
});

test("schedule creation retries survive restart and do not conflate separate submissions", () => {
  const f = scheduled();
  const s = f.open();
  const add = "host/schedule/add";
  const payload = { ...f.options, requestId: "89ac6efd-819e-42df-83fd-d17d813576a6" };
  s.manage(add, payload);
  s.close();
  const reopened = f.open();
  f.advance(200);
  expect(reopened.manage(add, payload).schedules).toHaveLength(1);
  expect(() => reopened.manage(add, { ...payload, prompt: "other" })).toThrow();
  const next = { ...payload, nextAt: f.options.nextAt + 1000, requestId: "89ac6efd-819e-42df-83fd-d17d813576a7" };
  expect(reopened.manage(add, next).schedules).toHaveLength(2);
  expect(reopened.manage(add, { ...next, requestId: "89ac6efd-819e-42df-83fd-d17d813576a8" }).schedules).toHaveLength(3);
  expect(reopened.manage(add, { ...next, requestId: undefined }).schedules).toHaveLength(4);
});

test("scheduled work is gated, claimed once, read-only, and interrupted on timeout", async () => {
  const f = scheduled(),
    s = f.open();
  f.ready(false);
  s.manage("host/schedule/add", f.options);
  f.advance(200);
  await s.poll();
  expect(f.requests).toHaveLength(0);
  f.ready(true);
  await Promise.all([s.poll(), s.poll()]);
  expect(f.requests).toHaveLength(2);
  expect(f.requests[0].params.sandbox).toBe("read-only");
  expect(f.requests[1].params).toMatchObject({
    sandboxPolicy: { type: "readOnly", networkAccess: false },
    approvalPolicy: "never",
  });
  expect(f.history.list(new URLSearchParams("source=schedule")).tasks).toHaveLength(1);
  f.advance(61000);
  await s.poll();
  expect(f.cancelled).toEqual(["turn/interrupt"]);
  f.history.notification("project", "sched-thread", "turn/completed", {
    turn: { id: "sched-turn", status: "interrupted" },
  });
  await s.poll();
  expect(s.snapshot().schedules[0]).toMatchObject({ status: "cancelled", note: "已达到此计划的每日上限。" });
});
test("ambiguous submission survives restart, blocks retries and requires explicit resolution", async () => {
  const f = scheduled(),
    s = f.open();
  f.fail();
  s.manage("host/schedule/add", f.options);
  f.advance(200);
  await s.poll();
  s.close();
  const restored = f.open();
  f.advance(62000);
  await restored.poll();
  const job = restored.snapshot().schedules[0];
  expect(job.status).toBe("unconfirmed");
  expect(f.requests.filter((r) => r.method === "turn/start")).toHaveLength(1);
  expect(() => restored.manage("host/schedule/run", { ...job, runId: null })).toThrow();
  restored.manage("host/schedule/resolve", { ...job });
  expect(restored.snapshot().schedules[0]).toMatchObject({ enabled: 0, status: "interrupted" });
});
test("editing a schedule preserves its identity and timing and rejects stale edits", () => {
  const f = scheduled();
  const s = f.open();
  const job = s.manage("host/schedule/add", { ...f.options, name: "old", enabled: false }).schedules[0];
  const edit = { ...f.options, nextAt: undefined, cwd: job.cwd, newCwd: job.cwd, id: job.id, revision: job.revision,
    runId: job.runId, cadence: job.cadence, prompt: "updated", name: "new", enabled: false };
  s.manage("host/schedule/edit", edit);
  expect(s.snapshot().schedules[0]).toMatchObject({ id: job.id, prompt: "updated", name: "new", nextAt: job.nextAt, anchor: job.anchor, revision: job.revision + 1 });
  expect(() => s.manage("host/schedule/edit", edit)).toThrow("计划已更新");
  const updated = s.snapshot().schedules[0];
  f.history.db.run("UPDATE schedules SET status='running' WHERE id=?", [updated.id]);
  expect(() => s.manage("host/schedule/edit", { ...edit, revision: updated.revision })).toThrow("计划正在执行");
  s.close();
});

test("manual execution preserves a paused future slot and rejects stale requests", async () => {
  const f = scheduled(),
    s = f.open();
  const [job] = s.manage("host/schedule/add", {
    ...f.options,
    enabled: false,
    permission: "workspace-write",
  }).schedules;
  s.manage("host/schedule/run", { ...job });
  await Bun.sleep(1);
  expect(() => s.manage("host/schedule/run", { ...job })).toThrow();
  expect(f.requests[1].params).toMatchObject({
    sandboxPolicy: { type: "workspaceWrite", writableRoots: ["project"] },
  });
  expect(s.snapshot().schedules[0]).toMatchObject({ enabled: 0, nextAt: f.options.nextAt });
});
test("daily and weekly plans use calendar time, skip missed slots and retain DST anchor", () => {
  const anchor = Date.parse("2026-03-07T14:00:00Z");
  const plan = { anchor, zone: "America/New_York", cadence: "daily" as const, intervalMinutes: 1440 };
  expect(nextOccurrence(plan, anchor)).toBe(Date.parse("2026-03-08T13:00:00Z"));
  expect(nextOccurrence({ ...plan, cadence: "weekly", intervalMinutes: 10080 }, anchor + 86400000 * 10)).toBe(
    Date.parse("2026-03-21T13:00:00Z"),
  );
});
test("legacy schedules migrate and restore alongside execution history", () => {
  const f = scheduled();
  f.history.db
    .exec(`CREATE TABLE schedules(id TEXT PRIMARY KEY,cwd TEXT,prompt TEXT,nextAt INTEGER,intervalMinutes INTEGER,enabled INTEGER,status TEXT,threadId TEXT,turnId TEXT);
 INSERT INTO schedules VALUES ('old','project','example',1234,30,0,'pending',NULL,NULL);`);
  const s = f.open();
  expect(s.snapshot().schedules[0]).toMatchObject({
    enabled: 0,
    nextAt: 1234,
    permission: "workspace-write",
    cadence: "interval",
  });
  const snapshot = backup(f.root, join(f.root, "backup"));
  restore(snapshot, join(f.root, "restored"));
  const db = new Database(join(f.root, "restored", "schedules.sqlite"), { readonly: true });
  try {
    expect(db.query("SELECT id FROM schedules").get()).toEqual({ id: "old" });
    expect(db.query("SELECT count(*) AS n FROM runs").get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
});

test("lost approvals reset on disconnect, and out-of-scope tasks stay private", () => {
  const { history } = fixture();
  history.notification("project", "a", "turn/started", { turn: { id: "turn" } });
  history.approval("a", "turn", true);
  history.disconnected();
  expect(history.counts().approval).toBe(0);
  const row = history.list(new URLSearchParams()).tasks[0];
  history.db.run("UPDATE runs SET cwd='removed'");
  expect(history.detail(row.id)).toBeNull();
  expect(history.counts().active).toBe(0);
  expect(history.list(new URLSearchParams()).tasks).toEqual([]);
});
test("rejected schedule options never create enabled jobs", () => {
  const f = scheduled(),
    s = f.open();
  for (const invalid of [
    { enabled: "false" },
    { intervalMinutes: "bad" },
    { zone: "fake/zone" },
    { permission: "danger-full-access" },
    { dailyLimit: 0 },
    { timeoutMinutes: 0 },
  ]) {
    expect(() => s.manage("host/schedule/add", { ...f.options, ...invalid })).toThrow();
  }
  expect(s.snapshot().schedules).toEqual([]);
});

test("unconfirmed schedule never adopts or cancels a later web turn", async () => {
  const f = scheduled(),
    s = f.open();
  f.fail();
  s.manage("host/schedule/add", f.options);
  f.advance(200);
  await s.poll();
  f.history.notification("project", "sched-thread", "turn/started", {
    turn: { id: "unrelated", status: "inProgress" },
  });
  f.advance(65000);
  await s.poll();
  expect(f.history.list(new URLSearchParams("source=schedule")).tasks[0].turnId).toBeNull();
  expect(f.history.list(new URLSearchParams("source=web")).tasks[0].turnId).toBe("unrelated");
  expect(f.cancelled).toHaveLength(0);
  expect(f.requests.map((r) => r.method)).toEqual(["thread/start", "turn/start"]);
});
test("bound schedule merges only the matching early completion", () => {
  const { history } = fixture();
  history.db.run(
    "INSERT INTO runs(id,source,cwd,status,threadId,createdAt) VALUES('s','schedule','project','running','abc',1)",
  );
  history.notification("project", "abc", "turn/completed", { turn: { id: "t", status: "completed" } });
  history.bindRun("s", "abc", { id: "t", status: "inProgress" });
  expect(history.list(new URLSearchParams()).tasks).toHaveLength(1);
  expect(history.detail("s")).toMatchObject({ source: "schedule", status: "completed", turnId: "t" });
});
test("task conversations group IM and web by actual thread before pagination, preserving per-turn actions", async () => {
  const { history, cancelled } = fixture();
  history.db.exec(`
    INSERT INTO im.tasks(platform,generation,chatId,kind,senderId,prompt,status,createdAt,cwd,threadId,conversationId) VALUES
      ('feishu','g','c','direct','u','首次','completed',1,'project','a',null),
      ('feishu','g','c','direct','u','补充','completed',2,'project','a',1),
      ('feishu','g','c','direct','u','任务 #2 旧消息','completed',3,'project','b',null),
      ('feishu','g','c','direct','u','排队','queued',4,'project',null,3),
      ('feishu','g','c','direct','u','首次','queued',5,'project',null,null),
      ('feishu','g','c','direct','u','首次','queued',6,'project',null,null),
      ('feishu','g','c','direct','u','隐藏','completed',7,'other','a',null);
    INSERT INTO runs(id,source,cwd,prompt,threadId,status,createdAt)
      VALUES ('web-a','web','project','网页接续','a','completed',8);
  `);
  const list = (filters = "") => history.list(new URLSearchParams("view=conversations" + filters));
  expect(history.list(new URLSearchParams()).tasks).toHaveLength(7);
  expect(list().tasks.map(t => [t.id, t.conversation?.turns.map(turn => turn.id)])).toEqual([
    ["web-a", ["web-a", "im-2", "im-1"]], ["im-6", ["im-6"]], ["im-5", ["im-5"]], ["im-4", ["im-4","im-3"]],
  ]);
  expect(list("&source=im").tasks.at(-1)?.conversation).toMatchObject({ title: "首次", imId: 1, count: 2 });
  expect(list("&q=补充").tasks[0].conversation).toMatchObject({
    imId: 1, count: 3, title: "首次", match: { field: "prompt", id: "im-2", count: 1 },
  });
  expect(list("&q=%231").tasks.map(t => t.conversation?.imId)).toEqual([1]);
  expect(list("&q=%231.2").tasks[0].conversation?.match).toMatchObject({ id: "im-2", field: "task" });
  expect(list("&q=%231.0").tasks).toHaveLength(0);
  expect(list("&q=%231.9999999999999999999999").tasks).toHaveLength(0);
  expect(list("&q=任务%20%232").tasks[0].conversation?.match).toMatchObject({ id: "im-2", field: "task" });
  expect(list("&q=对话%20%233").tasks[0].conversation?.turns.map(t => t.id)).toEqual(["im-4", "im-3"]);
  expect(list("&q=首次").tasks).toHaveLength(3);
  expect(list("&q=隐藏").tasks).toHaveLength(0);
  expect(list("&q=补充&source=web").tasks).toHaveLength(0);
  expect(list("&q=补充&source=im").tasks[0].conversation?.count).toBe(2);
  expect(list("&status=queued").tasks.at(-1)).toMatchObject({ id: "im-4", threadId: "b" });
  await history.cancel("im-4");
  expect(cancelled).toEqual([4]);
});

test("long conversations page independently and never occupy two task pages", () => {
  const { history } = fixture();
  const insert = history.db.query("INSERT INTO runs(id,source,cwd,prompt,threadId,status,createdAt) VALUES(?,'web','project','test',?,'completed',?)");
  for (let n = 1; n <= 45; n++) insert.run("t" + n, n > 20 ? "long" : "thread-" + n, n);
  const list = (filters = "") => history.list(new URLSearchParams("view=conversations" + filters));
  expect(list().tasks).toHaveLength(20);
  expect(list().more).toBe(true);
  expect(list().tasks[0].conversation).toMatchObject({ id: "t21", count: 25 });
  expect(list("&turnOffset.t45=20").tasks[0].conversation?.turns.map(t => t.id)).toEqual(["t25", "t24", "t23", "t22", "t21"]);
  expect(list("&offset=20").tasks.map(t => t.id)).toEqual(["t1"]);
  expect(list("&offset=20").more).toBe(false);
  history.db.exec("UPDATE runs SET result='Output [OK] 100%' WHERE id IN ('t21','t22','t1')");
  const hits = list("&q=%5Bok%5D");
  expect(hits.tasks.map(t => t.id)).toEqual(["t45", "t1"]);
  expect(hits.tasks[0].conversation).toMatchObject({
    count: 25, offset: 20, match: { field: "result", id: "t22", count: 2, excerpt: "Output [OK] 100%" },
  });
  expect(list("&q=%5Bok%5D&turnOffset.t45=0").tasks[0].conversation?.turns[0].id).toBe("t45");
  expect(list("&q=%25").tasks).toHaveLength(2);
  expect(list("&q=test&offset=20").tasks.map(t => t.id)).toEqual(["t1"]);
  expect(list("&q=Output&status=failed").tasks).toHaveLength(0);
});

test("paged summaries, cursors, quick filters and indexed text follow task changes", () => {
  const { history } = fixture();
  const insert = history.db.query("INSERT INTO runs(id,source,cwd,prompt,threadId,status,createdAt) VALUES(?,'web','project','检查测试',?,?,?)");
  for (let n = 1; n <= 111; n++) insert.run("r" + n, "thread-" + n, n > 108 ? "running" : "completed", n);
  const page = (q: string) => history.list(new URLSearchParams("view=conversations&summary=1&" + q));
  const first = page("limit=50");
  expect(first.total).toBe(111);
  expect(first.facets?.running).toBe(3);
  expect(first.tasks).toHaveLength(50);
  expect(first.tasks[0].conversation?.turns).toHaveLength(0);
  expect(page("limit=100").tasks).toHaveLength(100);
  expect(page("quick=running&expand=r111").tasks[0].conversation?.turns[0].prompt).toBe("检查测试");
  expect(page("limit=50&after=r62").tasks[0].id).toBe("r61");
  expect(page("limit=50&before=r61").tasks[0].id).toBe("r111");
  expect(page("q=检查测试").total).toBe(111);
  history.db.exec("UPDATE runs SET result='新增回复',status='failed' WHERE id='r111'");
  expect(page("q=新增回复").total).toBe(1);
  expect(page("quick=failed").total).toBe(1);
  history.db.exec("DELETE FROM runs WHERE id='r111'");
  expect(page("q=新增回复").total).toBe(0);
  expect(page("q=检查测试").total).toBe(110);
  history.db.exec("UPDATE runs SET status='cancelling' WHERE id='r110'; UPDATE runs SET status='interrupted' WHERE id='r109'; UPDATE runs SET status='queued' WHERE id='r108'; UPDATE runs SET status='cancelled' WHERE id='r107'");
  expect(page("").facets).toEqual({ all: 110, running: 1, approval: 0, failed: 1, queued: 1, cancelled: 1 });
  expect(page("quick=running").tasks[0].status).toBe("cancelling");
  expect(page("quick=failed").tasks[0].status).toBe("interrupted");
  expect(page("quick=queued").tasks[0].status).toBe("queued");
  expect(page("quick=cancelled").tasks[0].status).toBe("cancelled");
});

test("changing default projects cannot move IM work or authorize unassigned legacy queue entries", () => {
  const { root, history } = fixture();
  history.db.exec(
    "INSERT INTO im.tasks(platform,generation,chatId,kind,senderId,prompt,status,createdAt,cwd) VALUES('feishu','g','c','direct','u','old','queued',1,NULL),('feishu','g','c','direct','u','a','queued',2,'project')",
  );
  const other = new ImStore(join(root, "im"), "other"),
    original = new ImStore(join(root, "im"), "project");
  try {
    expect(other.unassignedCount()).toBe(1);
    expect(other.claimTask()).toBeNull();
    expect(other.recentTasks()).toHaveLength(0);
    expect(original.claimTask()?.prompt).toBe("a");
    expect(history.list(new URLSearchParams()).tasks.map((t) => t.cwd)).toEqual(["project"]);
  } finally {
    original.close();
    other.close();
  }
});

test("web recovery only allows manual release after three failed checks", () => {
  const { history } = fixture();
  history.notification("project", "abc", "turn/started", { turn: { id: "x" } });
  const row = history.list(new URLSearchParams()).tasks[0];
  history.recordCheck(row, false);
  history.recordCheck(row, false);
  expect(() => history.resolve(row.id)).toThrow();
  history.recordCheck(row, false);
  history.resolve(row.id);
  expect(history.detail(row.id)?.status).toBe("interrupted");
  expect(() => history.resolve(row.id)).toThrow();
});
test("when an interrupt is acknowledged but the turn is still running, cancellation can be retried", async () => {
  const { history, cancelled } = fixture();
  history.notification("project", "abc", "turn/started", { turn: { id: "x" } });
  const row = history.list(new URLSearchParams()).tasks[0];
  await history.cancel(row.id);
  history.recordCheck(history.detail(row.id)!, true);
  expect(history.detail(row.id)?.status).toBe("running");
  await history.cancel(row.id);
  expect(cancelled).toHaveLength(2);
});
test("automatic model checks skip busy or exhausted projects", async () => {
  let probes = 0;
  const f = scheduled(() => {
      probes++;
    }),
    s = f.open();
  f.ready(false);
  const [job] = s.manage("host/schedule/add", f.options).schedules;
  f.advance(500);
  f.history.notification("project", "abc", "turn/started", { turn: { id: "x" } });
  await s.poll();
  expect(probes).toBe(0);
  f.history.notification("project", "abc", "turn/completed", { turn: { id: "x", status: "completed" } });
  await s.poll();
  expect(probes).toBe(1);
  f.history.db.run(
    "INSERT INTO runs(id,cwd,source,scheduleId,createdAt,status) VALUES('other','project','schedule',?,?,'completed')",
    [job.id, f.options.nextAt],
  );
  await s.poll();
  expect(probes).toBe(1);
});

test("mixed task pages preserve order, details, recovery metadata and workspace access", () => {
  const { history } = fixture();
  const db = history.db;
  db.run(`INSERT INTO runs(id,source,cwd,status,createdAt) VALUES
    ('a','web','project','completed',10),
    ('z','schedule','project','failed',10),
    ('private','web','other','completed',20)`);
  db.run("INSERT INTO recovery VALUES('z',3,42)");
  db.run(`INSERT INTO im.tasks(id,platform,generation,chatId,kind,senderId,prompt,status,createdAt,cwd) VALUES
    (11,'dingtalk','g','c','direct','u','message','completed',10,'project'),
    (12,'feishu','g','c','direct','u','hidden','queued',30,'other')`);
  const page = history.list(new URLSearchParams());
  expect(page.tasks.map(task => task.id)).toEqual(["z", "im-11", "a"]);
  for (const task of page.tasks) expect(history.detail(task.id)).toEqual(task);
  expect(page.tasks[0]).toMatchObject({ failures: 3, checkedAt: 42 });
  expect(page.projects).toEqual(["project"]);
  expect(page.more).toBe(false);
  expect(history.list(new URLSearchParams("offset=3")).tasks).toEqual([]);
  expect(history.list(new URLSearchParams("cwd=other")).tasks).toEqual([]);
});

test("conversation pages cross the archive boundary without a database write", () => {
  const boundary = 90 * 86400000 + 5000;
  let clock = boundary;
  const { history } = fixture(undefined, () => clock);
  history.db.exec(`
    INSERT INTO runs(id,source,cwd,prompt,status,createdAt) VALUES('r','web','project','a','completed',5000);
    INSERT INTO im.tasks(platform,generation,chatId,kind,senderId,prompt,status,createdAt,cwd)
    VALUES ('feishu','g','c','direct','u','b','completed',5001,'project'),
           ('feishu','g','c','direct','u','c','queued',1,'project');
  `);
  const total = (range: string) => history.list(new URLSearchParams("view=conversations&range=" + range)).total;
  expect(total("recent")).toBe(3);
  clock++;
  expect(total("recent")).toBe(2);
  expect(total("older")).toBe(1);
  clock++;
  expect(total("older")).toBe(2);
  expect(total("recent")).toBe(1);
  clock = boundary;
  expect(total("recent")).toBe(3);
});

test("the 24-hour task list and monitoring counts share the rolling execution window", () => {
  let clock = 86400000 + 5000;
  const { history } = fixture(undefined, () => clock);
  history.db.exec(`
    INSERT INTO runs(id,source,cwd,prompt,status,createdAt) VALUES
      ('completed','web','project','one','completed',5000),
      ('cancelled','web','project','two','cancelled',5001),
      ('old','web','project','old','running',1);
    INSERT INTO im.tasks(platform,generation,chatId,kind,senderId,prompt,status,createdAt,cwd)
    VALUES ('feishu','g','c','direct','u','three','interrupted',5002,'project');
  `);
  const day = new URLSearchParams("range=day&view=conversations");
  expect(history.list(day).total).toBe(3);
  expect(history.counts()).toMatchObject({ active: 1, completed: 1, cancelled: 1, failed: 1 });
  clock++;
  expect(history.list(day).total).toBe(2);
  expect(history.counts()).toMatchObject({ completed: 0, cancelled: 1, failed: 1 });
  clock++;
  expect(history.list(day).total).toBe(1);
  expect(history.counts()).toMatchObject({ completed: 0, cancelled: 0, failed: 1 });
});

test("archive keeps old active tasks visible, paginates both sources, and invalidates counts", () => {
  const { history } = fixture();
  const db = history.db;
  for (let i = 0; i < 30; i++)
    db.run(
      "INSERT INTO runs(id,source,cwd,prompt,status,createdAt) VALUES(?,'web','project','test','completed',1)",
      ["row" + i],
    );
  db.run(
    "INSERT INTO im.tasks(platform,generation,chatId,kind,senderId,prompt,status,createdAt,cwd) VALUES('feishu','g','c','direct','u','test','queued',1,'project')",
  );
  const first = history.list(new URLSearchParams()),
    second = history.list(new URLSearchParams("offset=20"));
  expect(new Set([...first.tasks, ...second.tasks].map((t) => t.id)).size).toBe(31);
  expect(history.list(new URLSearchParams("range=older")).more).toBe(true);
  expect(history.list(new URLSearchParams("range=recent")).tasks.map((t) => t.source)).toEqual(["feishu"]);
  expect(history.counts().queued).toBe(1);
  db.run("UPDATE im.tasks SET status='cancelled'");
  expect(history.counts().queued).toBe(0);
  expect(history.counts().completed).toBe(0);
  db.run(
    "INSERT INTO im.tasks(platform,generation,chatId,kind,senderId,prompt,status,createdAt,cwd) VALUES('dingtalk','g','c','direct','u','test','completed',2,'project')",
  );
  expect(history.list(new URLSearchParams("source=im&range=all")).tasks.map((task) => task.source))
    .toEqual(["dingtalk", "feishu"]);
  expect(history.list(new URLSearchParams("source=im&scheduleId=plan")).tasks).toEqual([]);
});
