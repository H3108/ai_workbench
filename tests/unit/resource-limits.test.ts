import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { ImStore } from "../../server/im/store";
import { sendTerminalOutput } from "../../server/web/realtime";
import { createHistory } from "../../public/codex/conversation/history";
import type { Rpc } from "../../public/codex/types";

test("existing IM databases gain a status index without losing queued work", () => {
  const dir = mkdtempSync(join(tmpdir(), "workbench-migration-"));
  try {
    new ImStore(dir).close();
    const db = new Database(join(dir, "im.sqlite"));
    db.exec(
      "DROP INDEX tasks_status_id; INSERT INTO tasks(platform,generation,chatId,kind,senderId,prompt,status,createdAt,cwd) VALUES('feishu','1','x','group','u','hi','queued',1000,'project')",
    );
    db.close();
    const store = new ImStore(dir,"project");
    try {
      expect(store.queueMetrics(4000)).toEqual({ queuedTasks: 1, oldestQueuedMs: 3000 });
      expect(store.claimTask()?.prompt).toBe("hi");
      expect(store.claimTask()).toBeNull();
    } finally {
      store.close();
    }
    const verify = new Database(join(dir, "im.sqlite"));
    expect(verify.query("SELECT name FROM sqlite_master WHERE name='tasks_status_id'").get()).toBeTruthy();
    verify.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("PTY output bounds count UTF-8 bytes and stop sending to slow clients", () => {
  const sent: string[] = [];
  const closed: number[] = [];
  const client = {
    readyState: 1 as const,
    bufferedAmount: 8 * 1024 * 1024 - 2,
    send: (data: unknown) => {
      sent.push(String(data));
    },
    close: (code?: number) => {
      closed.push(code!);
    },
  };
  sendTerminalOutput(client, "ok");
  sendTerminalOutput(client, "汉");
  expect(sent).toEqual(["ok"]);
  expect(closed).toEqual([1013]);
});
test("history fetches one page and only falls back on unsupported commands", async () => {
  const calls: unknown[] = [];
  let error = "";
  const history = createHistory((async (method: string, params: Record<string, unknown>) => {
    if (method === "thread/read") {
      calls.push(params.includeTurns);
      return { thread: { id: "a", cwd: "/repo", turns: [] } };
    }
    if (error) throw new Error(error);
    calls.push(params.limit);
    return { data: [{ id: "2" }, { id: "1" }], nextCursor: "older" };
  }) as Rpc);
  const result = await history.open("a");
  expect(result.thread.turns?.map((t) => t.id)).toEqual(["1", "2"]);
  expect(result.cursor).toBe("older");
  error = "timeout";
  await expect(history.open("a")).rejects.toThrow("timeout");
  error = "method not found";
  await history.open("a");
  await history.open("a");
  expect(calls).toEqual([false, 20, false, false, true, true]);
});
