import { expect, test } from "bun:test";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { createRpc } from "../../server/codex/rpc";
import { createThreadRegistry } from "../../server/codex/threads";
import { createEventRouter } from "../../server/codex/events";
import { createTaskService } from "../../server/codex/tasks";
import { createBridge } from "../../server/web/bridge";
import { createWorkspaces } from "../../server/workspace/workspaces";
import { ReviewDiffStore } from "../../server/review/review-state.ts";
import type { Params, BridgeEvent } from "../../shared/contracts";

test("RPC correlates responses out of order, expires late replies and rejects outstanding requests on exit", async () => {
  const sent: Params[] = [];
  const rpc = createRpc((message) => sent.push(message), 40);
  const first = rpc.request("first"),
    second = rpc.request("second");
  rpc.receive({ id: sent[1].id, result: 2 });
  rpc.receive({ id: sent[0].id, result: 1 });
  expect(await Promise.all([first, second])).toEqual([1, 2]);
  await expect(rpc.request("late")).rejects.toThrow("timed out");
  expect(rpc.receive({ id: sent[2].id, result: null })).toBe(true);
  const waiting = rpc.request("pending");
  rpc.close("stopped");
  await expect(waiting).rejects.toThrow("stopped");
  const broken = createRpc(() => {
    throw new Error("write failed");
  });
  await expect(broken.request("test")).rejects.toThrow("write failed");
});

test("RPC bounds the read queue and reserves capacity for stopping a turn", async () => {
  const sent: Params[] = [];
  const rpc = createRpc(message => sent.push(message), 1000, 1, 1);
  const first = rpc.request("thread/list");
  const queued = rpc.request("thread/read");
  await expect(rpc.request("model/list")).rejects.toThrow("queue is full");
  const stop = rpc.request("turn/interrupt");
  expect(sent.map(message => message.method)).toEqual(["thread/list", "turn/interrupt"]);
  expect(rpc.metrics()).toEqual({ rpcPending: 2, rpcQueued: 1, rpcOverloaded: 1, rpcTimeouts: 0 });
  rpc.receive({ id: sent[1].id, result: {} });
  await stop;
  rpc.receive({ id: sent[0].id, result: [] });
  await first;
  expect(sent[2].method).toBe("thread/read");
  rpc.receive({ id: sent[2].id, result: {} });
  await queued;
  expect(rpc.metrics().rpcPending).toBe(0);
});

test("a stop can still run when a submission occupies the interactive RPC slot", async () => {
  const sent: Params[] = [];
  const rpc = createRpc(message => sent.push(message), 1000, 1, 1);
  const read = rpc.request("thread/list");
  const write = rpc.request("turn/start");
  const stop = rpc.request("turn/interrupt");
  expect(sent.map(message => message.method)).toEqual(["thread/list", "turn/start", "turn/interrupt"]);
  for (const message of sent) rpc.receive({ id: message.id, result: {} });
  await Promise.all([read, write, stop]);
});

function fixture() {
  const cwd = realpathSync(import.meta.dir);
  const other = realpathSync(join(cwd, "../e2e"));
  const stateDir = join(cwd, "..", "state");
  const taskRoot = join(stateDir, "standalone");
  const workspaces = createWorkspaces({
    defaultPath: cwd,
    stateDir,
    taskRoot,
    home: cwd,
    configured: other,
    managedProjectsDir: join(stateDir, "projects"),
    fallbackRoots: [],
    privateDirectories: [],
  });
  const calls: string[] = [];
  const request = async <T>(method: string, params: Params = {}): Promise<T> => {
    calls.push(method);
    const thread = {
      id: params.threadId ?? "one",
      cwd: params.threadId === "foreign" ? join(cwd, "..") : cwd,
      modelProvider: "openai",
    };
    return { thread, data: [], turn: { id: "turn" } } as T;
  };
  const recorder = { recordFileChangeDiff() {}, recordReviewDiffsFromRpc() {} };
  const threads = createThreadRegistry(request, workspaces, 2);
  const tasks = createTaskService({
    request,
    threads,
    workspaces,
    recorder,
    codexHome: cwd,
    taskRoot,
    homeDir: cwd,
    attachmentRoot: cwd,
    workbench: {
      gatewayModel: () => null,
      gatewayModels: async () => null,
      gatewayOptions: () => null,
      isGatewayProvider: () => false,
    },
  });
  const sent: Params[] = [],
    events: BridgeEvent[] = [],
    approvals: number[] = [];
  const router = createEventRouter({
    threads,
    tasks,
    recorder,
    reviewDiffs: new ReviewDiffStore(),
    workbench: { onNotification: () => false },
    invalidateAccount() {},
    im: {
      notification() {},
      needsApproval(message) {
        approvals.push(message.id);
      },
      resolved() {},
    },
    send: (msg) => sent.push(msg),
    broadcast: (event) => events.push(event),
  });
  return {
    threads,
    router,
    calls,
    sent,
    events,
    tasks,
    cwd,
    other,
    approvals,
    dispatch: createBridge(tasks.execute, router.respond),
  };
}

test("concurrent metadata reads share one RPC, while eviction and restart discard previous state", async () => {
  const { threads, calls, cwd } = fixture();
  await Promise.all([threads.directory("one"), threads.directory("one")]);
  expect(calls).toEqual(["thread/read"]);
  threads.record({ id: "two", cwd });
  threads.record({ id: "three", cwd });
  expect(threads.get("one")).toBeUndefined();
  const reading = threads.read("one");
  threads.clear();
  await expect(reading).rejects.toThrow("exited");
  expect(threads.get("one")).toBeUndefined();
});

test("metadata eviction during validation allows a later event to retry", async () => {
  const { router, threads, approvals } = fixture();
  for (const threadId of ["first", "second", "third"])
    router.receive({ method: "turn/started", params: { threadId } });
  await Bun.sleep(0);
  expect(threads.get("first")).toBeUndefined();
  router.receive({ id: 90, method: "item/commandExecution/requestApproval", params: { threadId: "first" } });
  await Bun.sleep(0);
  expect(approvals).toEqual([90]);
});

test("unverified thread events stay private and approvals are scoped to the current connection", async () => {
  const { router, threads, sent, events, approvals, cwd, dispatch } = fixture();
  router.receive({ method: "item/completed", params: { threadId: "foreign" } });
  router.receive({ method: "item/fileChange/requestApproval", id: 1, params: { threadId: "foreign" } });
  await Bun.sleep(0);
  expect(events).toHaveLength(0);
  expect(approvals).toHaveLength(0);
  threads.record({ id: "one", cwd });
  router.receive({ method: "item/fileChange/requestApproval", id: 2, params: { threadId: "one" } });
  expect(approvals).toEqual([2]);
  const answer = { type: "codex/response", requestId: 2, result: { decision: "decline" } };
  expect(await dispatch(answer)).toEqual({ type: "ack" });
  await expect(dispatch(answer)).rejects.toThrow("no longer pending");
  router.receive({ method: "item/fileChange/requestApproval", id: 3, params: { threadId: "one" } });
  router.clear();
  await expect(dispatch({ ...answer, requestId: 3 })).rejects.toThrow("no longer pending");
  expect(sent).toEqual([{ id: 2, result: { decision: "decline" } }]);
});

test("web and bot share task handling while the bot stays in its default project", async () => {
  const { tasks, dispatch, calls, cwd, other, threads } = fixture();
  await tasks.execute("thread/start", { cwd }, "im");
  await tasks.execute("turn/start", { threadId: "one", cwd, input: [] }, "im");
  await dispatch({ type: "rpc", id: 3, method: "turn/interrupt", params: { threadId: "one", turnId: "turn" } });
  expect(calls).toEqual(["thread/start", "turn/start", "turn/interrupt"]);
  threads.record({ id: "two", cwd: other });
  await expect(tasks.execute("turn/interrupt", { threadId: "two" }, "im")).rejects.toThrow("default project");
  await expect(tasks.execute("thread/start", { cwd: other }, "im")).rejects.toThrow("default project");
  expect(await dispatch({ type: "rpc", method: "turn/start", params: { threadId: "two", cwd } })).toMatchObject({
    type: "rpc/error",
  });
});

test("thread validation preserves notification order and never reopens a resolved approval", async () => {
  const { router, events, approvals, cwd, dispatch } = fixture();
  router.receive({ method: "item/started", params: { threadId: "one" } });
  router.receive({ method: "item/fileChange/requestApproval", id: 7, params: { threadId: "one" } });
  router.receive({ method: "thread/started", params: { thread: { id: "one", cwd } } });
  router.receive({ method: "serverRequest/resolved", params: { requestId: 7 } });
  await Bun.sleep(0);
  expect(approvals).toEqual([]);
  const methods = events.flatMap((e) => (e.type === "codex/notification" ? [e.payload.method] : []));
  expect(methods).toEqual(["serverRequest/resolved", "item/started", "thread/started"]);
  await expect(dispatch({ type: "codex/response", requestId: 7, result: {} })).rejects.toThrow(
    "no longer pending",
  );
  router.receive({ method: "item/fileChange/requestApproval", id: 8, params: { threadId: "pending" } });
  router.clear();
  await Bun.sleep(0);
  expect(approvals).toEqual([]);
});

test("web and IM interrupts coalesce only during the same pending turn", async () => {
  const { tasks, calls, threads, cwd, other } = fixture();
  threads.record({ id: "one", cwd });
  const params = { threadId: "one", turnId: "same" };
  await Promise.all([tasks.execute("turn/interrupt", params), tasks.execute("turn/interrupt", params, "im")]);
  expect(calls).toEqual(["turn/interrupt"]);
  await tasks.execute("turn/interrupt", params);
  expect(calls).toHaveLength(2);
  threads.record({ id: "two", cwd: other });
  const forbidden = { ...params, threadId: "two" };
  await Promise.all([
    tasks.execute("turn/interrupt", forbidden),
    expect(tasks.execute("turn/interrupt", forbidden, "im")).rejects.toThrow("default project"),
  ]);
});

test("restored approvals belong to the pending thread and expire with its turn", () => {
  const { router, threads, cwd } = fixture();
  threads.record({ id: "one", cwd });
  const request = {
    id: 99,
    method: "item/fileChange/requestApproval",
    params: { threadId: "one", turnId: "new" },
  };
  router.receive(request);
  router.receive({ method: "turn/completed", params: { threadId: "one", turn: { id: "old" } } });
  expect(router.approvalsFor("two")).toEqual([]);
  expect(router.approvalsFor("one")).toEqual([request]);
  router.receive({ method: "turn/completed", params: { threadId: "one", turn: { id: "new" } } });
  expect(router.approvalsFor("one")).toEqual([]);
});

test("an approval answered on one page expires on every connection and cannot be replayed", () => {
  const { router, threads, cwd, events, sent } = fixture();
  threads.record({ id: "one", cwd });
  router.receive({
    id: 14,
    method: "item/commandExecution/requestApproval",
    params: { threadId: "one", turnId: "turn" },
  });
  const answer = { type: "codex/response", requestId: 14, result: { decision: "decline" } } as const;
  router.respond(answer);
  expect(router.approvalsFor("one")).toEqual([]);
  expect(events.at(-1)).toMatchObject({
    type: "codex/notification",
    payload: { method: "serverRequest/resolved", params: { requestId: 14 } },
  });
  expect(() => router.respond(answer)).toThrow("no longer pending");
  expect(sent).toHaveLength(1);
});
