import { Database } from "bun:sqlite";
import { ImStore } from "../../server/im/store";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodexTaskRunner } from "../../server/codex/task-runner";
import { createIm } from "../../server/im/service";
import { feishuMessage } from "../../server/im/providers/feishu";
import { dingtalkMessage } from "../../server/im/providers/dingtalk";
import type { ConnectBot, Incoming, Platform } from "../../server/im/types";
import type { ApprovalResponse } from "../../shared/contracts";

const cleanups: (() => void)[] = [];
afterEach(() =>
  cleanups
    .splice(0)
    .reverse()
    .forEach((cleanup) => cleanup()),
);

function fixture(inspect?: () => Promise<unknown>, options: { pausedPlatforms?: Platform[]; allowedHistory?: (cwd: string) => boolean; projects?: boolean; projectless?: boolean; approvals?: boolean; attachments?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "workbench-im-"));
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const outgoing: { platform: Platform; chatId: string; text: string }[] = [];
  const incoming = new Map<Platform, (event: Incoming) => void>();
  let clock = 2000;
  let failedDelivery = false;
  let channelReady = true;
  let deliveryGate: Promise<void> | undefined;
  const deliveryAttempts: string[] = [];
  let ready = true;
  let threadId = 0;
  let turnId = 0;
  const alternate = join(directory, "alternate");
  const answers: ApprovalResponse[] = [];
  const adapter: ConnectBot = async (bot, receive) => {
    incoming.set(bot.platform, receive);
    return {
      ready: () => channelReady,
      async send(destination, text, deliveryId) {
        deliveryAttempts.push(deliveryId);
        await deliveryGate;
        if (failedDelivery) throw new Error("temporary send failure");
        outgoing.push({ platform: bot.platform, chatId: destination.chatId, text });
      },
      async download() { return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } }); },
      close() {},
    };
  };
  const runner = createCodexTaskRunner(
    async (method, params) => {
      calls.push({ method, params });
      if (method === "thread/start") return { thread: { id: `thread-${++threadId}` } };
      if (method === "thread/resume") return { thread: { id: params.threadId, status: { type: "idle" } } };
      if (method === "turn/start") return { turn: { id: `turn-${++turnId}`, status: "inProgress" } };
      if (method === "turn/interrupt") return {};
      if (method === "thread/turns/list" && inspect) return inspect();
      throw new Error(method);
    },
    directory,
    () => ready,
  );
  const im = createIm({
    directory,
    project: directory,
    publicOrigin: "https://workbench.example.test",
    runner,
    ...(options.projects || options.projectless ? {
      listProjects: async () => options.projects ? [{ cwd: alternate, name: "Alternate" }] : [],
      runnerForProject: (cwd: string) => createCodexTaskRunner(async (method, params) => {
        calls.push({ method, params });
        if (method === "thread/start") return { thread: { id: `thread-${++threadId}` } };
        if (method === "thread/resume") return { thread: { id: params.threadId, status: { type: "idle" } } };
        if (method === "turn/start") return { turn: { id: `turn-${++turnId}`, status: "inProgress" } };
        throw new Error(method);
      }, cwd, () => ready),
    } : {}),
    ...(options.projectless ? {
      standalone: {
        allowedHistory: options.allowedHistory,
        create: () => mkdtempSync(join(directory, "chat-")),
        allowed: (cwd: string) => cwd.startsWith(join(directory, "chat-")),
      },
    } : {}),
    ...(options.approvals ? { respond: (answer: ApprovalResponse) => { answers.push(answer); im.resolved(answer.requestId); } } : {}),
    ...(options.attachments ? { attachmentRoot: join(directory, "files") } : {}),
    adapters: { feishu: adapter, dingtalk: adapter },
    autoStart: false,
    pausedPlatforms: options.pausedPlatforms,
    now: () => clock,
  });
  cleanups.push(
    () => rmSync(directory, { recursive: true }),
    () => im.close(),
  );
  let messageId = 0;
  const emit = (platform: Platform, text: string, fields: Partial<Incoming> = {}) =>
    incoming.get(platform)!({
      id: `message-${++messageId}`,
      text,
      label: "Test group",
      chatId: "group",
      kind: "group",
      senderId: "owner",
      ...fields,
    });
  async function flush(iterations = 5) {
    for (let count = 0; count < iterations; count++) {
      await im.tick();
      await Promise.resolve();
    }
  }
  async function bind(platform: Platform) {
    im.configure(platform, { appId: `app-${platform}`, secret: "secret" });
    await flush();
    const { command } = im.pairing(platform);
    emit(platform, command, { kind: "direct", chatId: "dm" });
    emit(platform, "绑定此群");
    expect(im.snapshot().bots.find((bot) => bot.platform === platform)?.groups).toEqual([
      { chatId: "group", label: "Test group", confirmed: 0, ...(options.projectless ? { cwd: "" } : options.projects ? { cwd: directory } : {}) },
    ]);
    im.group(platform, "group", false, "工作台验收群");
    expect(im.snapshot().bots.find((bot) => bot.platform === platform)?.groups).toEqual([
      { chatId: "group", label: "工作台验收群", confirmed: 1, ...(options.projectless ? { cwd: "" } : options.projects ? { cwd: directory } : {}) },
    ]);
    await flush();
  }
  return {
    im,
    alternate,
    incoming,
    answers,
    calls,
    outgoing,
    deliveryAttempts,
    setChannelReady(value: boolean) { channelReady = value; },
    holdDelivery(gate: Promise<void> | undefined) { deliveryGate = gate; },
    emit,
    flush,
    bind,
    failDelivery: (fail: boolean) => {
      failedDelivery = fail;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    ready: (value: boolean) => {
      ready = value;
    },
  };
}

test("a paused Feishu adapter stays disconnected while DingTalk can bind", async () => {
  const { im, incoming, bind, flush } = fixture(undefined, { pausedPlatforms: ["feishu"] });
  await bind("dingtalk");
  await flush();
  expect(incoming.has("feishu")).toBe(false);
  expect(im.botStatuses().find(bot => bot.platform === "feishu")?.state).toBe("paused");
  expect(im.botStatuses().find(bot => bot.platform === "dingtalk")?.ownerBound).toBe(true);
  expect(() => im.configure("feishu", { appId: "app", secret: "secret" })).toThrow("暂停");
  expect(() => im.pairing("feishu")).toThrow("暂停");
});

test("recent robot tasks follow directory access changes without deleting history", async () => {
  let available = true;
  const { im, bind, emit, flush } = fixture(undefined, { projectless: true, allowedHistory: () => available });
  await bind("feishu");
  emit("feishu", "测试任务");
  await flush();
  const task = im.snapshot().tasks[0];
  expect(task).toBeDefined();
  available = false;
  expect(im.snapshot().tasks).toEqual([]);
  expect(im.snapshot().conversations).toEqual([]);
  available = true;
  expect(im.snapshot().conversations[0].id).toBe(task.id);
  expect(im.snapshot().tasks[0].id).toBe(task.id);
});

test("a bound robot can start independent chats with no registered project", async () => {
  const { im, bind, emit, flush, calls, outgoing } = fixture(undefined, { projectless: true });
  await bind("feishu");
  expect(im.snapshot().project).toBeNull();
  expect(im.snapshot().projects).toEqual([]);
  emit("feishu", "项目");
  await flush();
  expect(outgoing.at(-1)?.text).toContain("当前项目：无项目");
  emit("feishu", "第一条消息");
  await flush();
  const first = im.snapshot().tasks[0];
  expect(first).toMatchObject({ projectless: true, status: "运行中" });
  im.notification("turn/completed", { threadId: first.threadId, turn: { id: "turn-1", status: "completed" } });
  emit("feishu", "继续 #1 再回复一次");
  await flush();
  const continued = im.snapshot().tasks[0];
  expect(continued.cwd).toBe(first.cwd);
  expect(continued.threadId).toBe(first.threadId);
  im.notification("turn/completed", { threadId: continued.threadId, turn: { id: "turn-2", status: "completed" } });
  emit("feishu", "私聊新任务", { kind: "direct", chatId: "dm" });
  await flush();
  expect(im.snapshot().tasks[0].cwd).not.toBe(first.cwd);
  expect(calls.filter(call => call.method === "thread/start")).toHaveLength(2);
});

test("a group can select a registered project and later clear the selection", async () => {
  const { im, bind, emit, flush, alternate } = fixture(undefined, { projectless: true, projects: true });
  await bind("feishu");
  im.group("feishu", "group", false, undefined, alternate);
  emit("feishu", "项目任务");
  await flush();
  expect(im.snapshot().tasks[0]).toMatchObject({ cwd: alternate, projectless: false });
  im.notification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
  im.group("feishu", "group", false, undefined, "");
  emit("feishu", "独立任务");
  await flush();
  expect(im.snapshot().tasks[0]).toMatchObject({ projectless: true });
  expect(im.snapshot().tasks[1].cwd).toBe(alternate);
});

test("bot reconnect waits for an outstanding notification instead of sending it twice", async () => {
  const { im, bind, emit, flush, advance, setChannelReady, deliveryAttempts, holdDelivery } = fixture();
  await bind("dingtalk");
  const before = deliveryAttempts.length;
  const gate = Promise.withResolvers<void>();
  holdDelivery(gate.promise);
  try {
    emit("dingtalk", "查看 #999");
    await flush();
    expect(deliveryAttempts).toHaveLength(before + 1);
    setChannelReady(false);
    await flush();
    expect(im.botStatuses().find(bot => bot.platform === "dingtalk")?.state).toBe("waiting");
    setChannelReady(true);
    advance(16_000);
    await flush();
    expect(im.botStatuses().find(bot => bot.platform === "dingtalk")?.state).toBe("online");
    expect(deliveryAttempts).toHaveLength(before + 1);
  } finally {
    gate.resolve();
    holdDelivery(undefined);
    await flush();
  }
  expect(deliveryAttempts).toHaveLength(before + 1);
});

for (const platform of ["feishu", "dingtalk"] as const) {
  test(`${platform} binds an owner and a group, deduplicates work, reports progress, and returns the result`, async () => {
    const { im, calls, outgoing, emit, flush, bind, failDelivery, advance } = fixture();
    expect(im.botStatuses().every(bot => bot.state === "unconfigured")).toBe(true);
    await bind(platform);
    expect(im.botStatuses().find(bot => bot.platform === platform)).toEqual({
      platform, state: "online", ownerBound: true,
    });
    emit(platform, "绑定此群", { kind: "direct", chatId: "dm" });
    await flush();
    expect(im.snapshot().tasks).toHaveLength(0);
    expect(outgoing.some(item => item.chatId === "dm" && item.text.includes("在群里 @机器人"))).toBe(true);
    emit(platform, "ignore unbound sender", { senderId: "other" });
    emit(platform, "ignore unconfirmed group", { chatId: "unbound" });
    emit(platform, "跑一下测试", { id: "once" });
    emit(platform, "跑一下测试", { id: "once" });
    await flush();
    expect(calls.filter((call) => call.method === "turn/start")).toHaveLength(1);
    expect(calls.find((call) => call.method === "turn/start")?.params).toMatchObject({
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite" },
    });
    emit(platform, "查看 #1");
    await flush();
    expect(outgoing.some((item) => item.chatId === "group" && item.text.includes("运行中"))).toBe(true);

    im.needsApproval({
      id: 80,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thread-1" },
    });
    expect(im.approvalsFor("thread-1")).toHaveLength(1);
    await flush();
    expect(outgoing.some((item) => item.text.includes("等待审批"))).toBe(true);
    im.resolved(80);
    expect(im.approvalsFor("thread-1")).toEqual([]);
    im.notification("item/completed", {
      threadId: "thread-1",
      item: { type: "agentMessage", text: "测试通过", phase: "final_answer" },
    });
    failDelivery(true);
    im.notification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    await flush();
    expect(outgoing.some((item) => item.text.includes("测试通过"))).toBe(false);
    failDelivery(false);
    advance(4000);
    await flush();
    const result = outgoing.find((item) => item.text.includes("测试通过"));
    expect(result).toMatchObject({ platform, chatId: "group" });
    expect(result?.text).toContain("https://workbench.example.test/codex?thread=thread-1");
    expect(im.snapshot().tasks[0]).toMatchObject({ id: 1, status: "已完成", result: "测试通过" });
    expect(calls.filter((call) => call.method === "turn/start")).toHaveLength(1);
  });
}

test("expires pairing codes, cancels queued tasks, and interrupts a running turn once", async () => {
  const { im, calls, emit, flush, bind, advance, ready } = fixture();
  im.configure("feishu", { appId: "app-feishu", secret: "secret" });
  await flush();
  const { command } = im.pairing("feishu");
  advance(600_001);
  emit("feishu", command, { kind: "direct", chatId: "dm" });
  expect(im.snapshot().bots[0].ownerBound).toBe(false);
  await bind("feishu");

  ready(false);
  emit("feishu", "queued");
  emit("feishu", "取消 #1");
  ready(true);
  await flush();
  expect(calls).toHaveLength(0);
  emit("feishu", "running");
  await flush();
  emit("feishu", "取消 #2");
  await flush();
  expect(calls.filter((call) => call.method === "turn/interrupt")).toHaveLength(1);
  im.notification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted" } });
  expect(im.snapshot().tasks.map((task) => task.status)).toEqual(["已取消", "已取消"]);
});

test("normalizes provider text events and ignores group traffic outside robot mentions", () => {
  const event = {
    sender: { sender_type: "user", sender_id: { open_id: "owner" } },
    message: {
      chat_type: "group",
      message_type: "text",
      content: JSON.stringify({ text: "@_user_1 查看 #5" }),
      message_id: "f1",
      chat_id: "chat",
    },
  };
  expect(feishuMessage(event, "bot")).toBeNull();
  expect(
    feishuMessage(
      { ...event, message: { ...event.message, mentions: [{ key: "@_user_1", id: { open_id: "bot" } }] } },
      "bot",
    ),
  ).toMatchObject({ id: "f1", chatId: "chat", text: "查看 #5", senderId: "owner" });
  expect(
    dingtalkMessage({
      conversationType: "2",
      isInAtList: true,
      msgtype: "text",
      msgId: "d1",
      text: { content: " 取消 #5 " },
      conversationId: "chat",
      senderStaffId: "owner",
      conversationTitle: "Test",
    }),
  ).toMatchObject({ id: "d1", text: "取消 #5", kind: "group", label: "Test" });
});

test("IM ignores stale approvals and completions and waits for the last pending answer", async () => {
  const { im, bind, emit, flush } = fixture();
  await bind("feishu");
  emit("feishu", "检查项目");
  await flush();
  const threadId = "thread-1";
  const request = (id: number, turnId: string) =>
    im.needsApproval({ id, method: "item/fileChange/requestApproval", params: { threadId, turnId } });
  request(4, "old");
  expect(im.approvalsFor(threadId)).toEqual([]);
  request(5, "turn-1");
  request(6, "turn-1");
  im.resolved(5);
  im.notification("turn/completed", { threadId, turn: { id: "old", status: "completed" } });
  expect(im.snapshot().tasks[0].status).toBe("等待审批");
  im.resolved(6);
  expect(im.snapshot().tasks[0].status).toBe("运行中");
  im.notification("turn/completed", { threadId, turn: { id: "turn-1", status: "completed" } });
  request(7, "turn-1");
  expect(im.snapshot().tasks[0].status).toBe("已完成");
  expect(im.approvalsFor(threadId)).toEqual([]);
});

test("IM continues the original chat with a separate task and ignores the preceding turn", async () => {
  const { im, bind, emit, flush, calls } = fixture();
  await bind("feishu");
  emit("feishu", "基础任务");
  await flush();
  emit("feishu", "继续 #1 补充任务", { chatId: "another", kind: "direct" });
  emit("feishu", "继续 #1 补充任务");
  await flush();
  expect(calls.filter(call => call.method === "turn/start")).toHaveLength(1);
  im.notification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
  await flush();
  expect(calls.filter(call => call.method === "thread/start")).toHaveLength(1);
  expect(calls.find(call => call.method === "thread/resume")?.params.threadId).toBe("thread-1");
  expect(calls.filter(call => call.method === "turn/start")[1]?.params).toMatchObject({ threadId: "thread-1", input: [{ type: "text", text: "补充任务" }] });
  im.notification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
  expect(im.snapshot().tasks[0].status).toBe("运行中");
  im.notification("turn/completed", { threadId: "thread-1", turn: { id: "turn-2", status: "completed" } });
  expect(im.snapshot().tasks.map(task => [task.id, task.threadId, task.status])).toEqual([[2, "thread-1", "已完成"], [1, "thread-1", "已完成"]]);
});

test("old IM history groups by real thread and chat, preserving prompts, pending chains and distinct contexts", () => {
  const dir = mkdtempSync(join(tmpdir(), "workbench-im-history-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = new Database(join(dir, "im.sqlite"));
  try {
    db.exec(`
      CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT DEFAULT 'feishu',
        generation TEXT DEFAULT 'old', chatId TEXT, kind TEXT DEFAULT 'group', senderId TEXT DEFAULT 'owner',
        prompt TEXT, status TEXT, threadId TEXT, turnId TEXT, result TEXT DEFAULT '', createdAt INTEGER DEFAULT 1,
        cwd TEXT DEFAULT 'project', continuationId INTEGER, attachment TEXT);
      INSERT INTO tasks(chatId,prompt,status,threadId,continuationId) VALUES
        ('x','开始','completed','A',null), ('x','第二轮','completed','A',1),
        ('x','任务 #2 第三轮','completed','B',null), ('x','第四轮','completed','B',3),
        ('x','未执行','cancelled',null,2), ('x','排队','queued',null,5),
        ('y','另一聊天','completed','A',null), ('x','新上下文','completed','C',1);
    `);
  } finally { db.close(); }
  const store = new ImStore(dir, "project");
  cleanups.push(() => store.close());
  const chats = store.recentConversations(["project"]);
  expect(chats.map(c => [c.root.id, c.turns.map(t => t.id)])).toEqual([
    [8, [8]], [7, [7]], [1, [6, 5, 2, 1]], [3, [4, 3]],
  ]);
  expect(store.task(3)?.prompt).toBe("任务 #2 第三轮");
  expect(store.task(5)?.continuationId).toBe(2);
  expect(store.recentConversations(["unrelated"])).toEqual([]);
});

test("IM keeps the original conversation number when continuing by a later execution number", async () => {
  const { im, bind, emit, flush, calls, outgoing } = fixture(undefined, { projectless: true });
  await bind("feishu");
  const instructions = ["初始问题", "继续 #1 第二轮", "任务 #2 第三轮", "会话 #1 第四轮"];
  for (const [index, instruction] of instructions.entries()) {
    emit("feishu", instruction);
    await flush();
    im.notification("turn/completed", { threadId: "thread-1", turn: { id: `turn-${index + 1}`, status: "completed" } });
    await flush();
    expect(outgoing.at(-1)?.text).toContain("继续 #1 新指令");
  }
  expect(outgoing.at(-1)?.text).toContain("对话 #1 · 第 4 轮");
  emit("feishu", "查看 #1.2");
  await flush();
  expect(outgoing.at(-1)?.text).toContain("对话 #1 · 第 2 轮");
  expect(calls.filter(call => call.method === "thread/start")).toHaveLength(1);
  expect(im.snapshot().conversations).toMatchObject([{
    id: 1, threadId: "thread-1", projectless: true, turnCount: 4, prompt: "初始问题",
    turns: [{ id: 4, prompt: "第四轮" }, { id: 3, prompt: "第三轮" }, { id: 2 }, { id: 1 }],
  }]);
  emit("feishu", "任务 #2");
  emit("feishu", "会话 #1 跨聊天", { kind: "direct", chatId: "dm" });
  emit("feishu", "任务 #999 不存在");
  await flush();
  expect(im.snapshot().tasks).toHaveLength(4);
  emit("feishu", "任务清单");
  await flush();
  expect(im.snapshot().conversations.map(c => c.id)).toEqual([5, 1]);
});

test("recent conversations limit distinct threads and retain queued and cancelled turns", async () => {
  const { im, bind, emit, flush, ready } = fixture();
  await bind("dingtalk");
  ready(false);
  for (let i = 0; i < 6; i++) emit("dingtalk", "同名任务");
  for (let i = 0; i < 10; i++) emit("dingtalk", "任务 #1 追加");
  emit("dingtalk", "取消 #16");
  await flush();
  const { tasks, conversations } = im.snapshot();
  expect(tasks).toHaveLength(5);
  expect(conversations.map(chat => chat.id)).toEqual([1, 6, 5, 4, 3]);
  expect(conversations[0].turnCount).toBe(11);
  expect(conversations[0].turns).toHaveLength(10);
  expect(conversations[0].turns[0]).toMatchObject({ id: 16, status: "已取消" });
  expect(conversations[0].turns[0]).not.toHaveProperty("senderId");
});

test("IM group project selection applies to new tasks while queued work keeps its original directory", async () => {
  const { im, bind, emit, flush, calls, alternate, ready } = fixture(undefined, { projects: true });
  await bind("dingtalk");
  ready(false);
  emit("dingtalk", "旧任务");
  im.group("dingtalk", "group", false, undefined, alternate);
  expect(() => im.group("dingtalk", "group", false, undefined, "unauthorized")).toThrow();
  emit("dingtalk", "新任务");
  ready(true);
  await flush();
  expect(calls.find(call => call.method === "thread/start")?.params.cwd).not.toBe(alternate);
  im.notification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
  await flush();
  expect(calls.filter(call => call.method === "thread/start")[1]?.params.cwd).toBe(alternate);
  expect(im.snapshot().tasks[0].cwd).toBe(alternate);
});

test("IM command approval is one-time and scoped to the original chat and owner", async () => {
  const { im, bind, emit, flush, outgoing, answers } = fixture(undefined, { approvals: true });
  await bind("dingtalk");
  emit("dingtalk", "run tests");
  await flush();
  im.needsApproval({ id: 9, method: "item/commandExecution/requestApproval", params: {
    threadId: "thread-1", turnId: "turn-1", command: "bun test", availableDecisions: ["accept", "decline"],
  } });
  await flush();
  const code = outgoing.find(item => item.text.includes("批准 "))?.text.match(/批准 ([a-f0-9]{16})/)?.[1];
  expect(code).toBeDefined();
  emit("dingtalk", `批准 ${code}`, { senderId: "other" });
  emit("dingtalk", `批准 ${code}`, { chatId: "elsewhere", kind: "direct" });
  expect(answers).toHaveLength(0);
  emit("dingtalk", `批准 ${code}`);
  emit("dingtalk", `批准 ${code}`);
  expect(answers).toEqual([{ type: "codex/response", requestId: 9, result: { decision: "accept" } }]);
  im.needsApproval({ id: 10, method: "item/tool/requestUserInput", params: {
    threadId: "thread-1", turnId: "turn-1", questions: [{ id: "choice", question: "继续吗？", options: [{ label: "是" }, { label: "否" }] }],
  } });
  await flush();
  const questionCode = outgoing.find(item => item.text.includes("回答 "))?.text.match(/回答 ([a-f0-9]{16})/)?.[1];
  expect(questionCode).toBeDefined();
  emit("dingtalk", `回答 ${questionCode} 无效选项`);
  expect(answers).toHaveLength(1);
  emit("dingtalk", `回答 ${questionCode} 是`);
  expect(answers.at(-1)).toEqual({ type: "codex/response", requestId: 10, result: { answers: { choice: { answers: ["是"] } } } });
});

test("IM receives private images and sends subscription notices only once", async () => {
  const { im, bind, emit, flush, calls, outgoing } = fixture(undefined, { attachments: true });
  await bind("feishu");
  const image = feishuMessage({ sender: { sender_type: "user", sender_id: { open_id: "owner" } }, message: {
    chat_type: "p2p", chat_id: "private", message_id: "image", message_type: "image", content: JSON.stringify({ image_key: "img_key" }),
  } }, "bot");
  expect(image?.attachment?.kind).toBe("image");
  emit("feishu", image!.text, image!);
  // Downloading the attachment performs filesystem I/O before invoking the runner.
  for (let i = 0; i < 30 && !calls.some(call => call.method === "turn/start"); i++) {
    await Bun.sleep(10);
    await flush();
  }
  expect(calls.find(call => call.method === "turn/start")?.params.input).toMatchObject([{ type: "text" }, { type: "localImage" }]);
  emit("feishu", "订阅通知");
  im.publishNotice("notice-one", "自动化任务已完成");
  im.publishNotice("notice-one", "自动化任务已完成");
  await flush();
  expect(outgoing.filter(item => item.text === "自动化任务已完成")).toHaveLength(1);
  emit("feishu", "取消订阅");
  im.publishNotice("notice-two", "自动化任务已完成");
  await flush();
  expect(outgoing.filter(item => item.text === "自动化任务已完成")).toHaveLength(1);
});

for (const platform of ["feishu", "dingtalk"] as const) {
  test(platform + " reconciles missing completion and cancellation notifications once", async () => {
    const { bind, emit, flush, advance, calls, im } = fixture(async () => ({
      data: [{ id: "turn-1", status: platform === "feishu" ? "completed" : "interrupted" }],
    }));
    await bind(platform);
    emit(platform, "one");
    await flush();
    emit(platform, "two");
    if (platform === "dingtalk") {
      emit(platform, "取消 #1");
      await flush();
    }
    advance(platform === "dingtalk" ? 6000 : 31000);
    await flush();
    expect(im.snapshot().tasks.map((t) => t.status)).toEqual([
      "运行中",
      platform === "feishu" ? "已完成" : "已取消",
    ]);
    expect(calls.filter((c) => c.method === "turn/start")).toHaveLength(2);
    expect(calls.filter((c) => c.method === "turn/interrupt")).toHaveLength(platform === "dingtalk" ? 1 : 0);
  });
}
test("recovery retries a transient timeout without releasing or replaying the task", async () => {
  let attempts = 0;
  const { bind, emit, flush, advance, im, calls } = fixture(async () => {
    if (!attempts++) throw new Error("timeout");
    return { data: [{ id: "turn-1", status: "completed" }] };
  });
  await bind("feishu");
  emit("feishu", "one");
  await flush();
  emit("feishu", "two");
  im.disconnected();
  await flush();
  expect(im.snapshot().tasks.map((t) => t.status)).toEqual(["排队中", "运行中"]);
  expect(attempts).toBe(1);
  advance(10000);
  await flush();
  expect(im.snapshot().tasks.map((t) => t.status)).toEqual(["运行中", "已完成"]);
  expect(calls.filter((c) => c.method === "turn/start")).toHaveLength(2);
});

test("only the original owner can release an unconfirmed task after repeated failed reads", async () => {
  const { im, bind, emit, advance, flush } = fixture(async () => {
    throw new Error("timeout");
  });
  await bind("feishu");
  emit("feishu", "first");
  await flush();
  emit("feishu", "second");
  emit("feishu", "确认已结束 #1");
  await flush();
  expect(im.snapshot().tasks[1].status).toBe("运行中");
  for (const ms of [31000, 4000, 7000]) {
    advance(ms);
    await flush();
  }
  expect(im.snapshot().tasks[1].result).toContain("确认已结束 #1");
  emit("feishu", "确认已结束 #1", { senderId: "other" });
  await flush();
  expect(im.snapshot().tasks[0].status).toBe("排队中");
  emit("feishu", "确认已结束 #1");
  await flush();
  expect(im.snapshot().tasks.map((task) => task.status)).toEqual(["运行中", "已中断"]);
});
