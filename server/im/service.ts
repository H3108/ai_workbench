import { createBotConnections, type Connection } from "./connections";
import { randomBytes } from "node:crypto";
import { isRecord, isTaskTurn, type ApprovalResponse, type Params, type PendingApproval } from "../../shared/contracts";
import {
  approvalMethods,
  browserApprovalMethods,
  isExecuting,
  matchesTurn,
  turnStatus,
} from "../../shared/task-lifecycle";
import { turnReply, type createCodexTaskRunner } from "../codex/task-runner";
import { connectFeishu } from "./providers/feishu";
import { connectDingtalk } from "./providers/dingtalk";
import { ImStore, type Status, type Task } from "./store";
import { platforms, type Bot, type ConnectBot, type ImAttachment, type ImLink, type Incoming, type Platform } from "./types";
import { saveImAttachment } from "./attachments";
import { createImProjectScope, type StandaloneProjects } from "./project-scope";
import { createImStatus, labels } from "./status";
import { createChatCommands } from "./chat-commands";
import type { ScheduleModelState } from "../../shared/operations";

function singleQuestion(request: PendingApproval) {
  if (request.method !== "item/tool/requestUserInput") return null;
  const questions = request.params?.questions;
  if (!Array.isArray(questions) || questions.length !== 1) return null;
  const question = questions[0];
  if (!isRecord(question) || question.isSecret || typeof question.id !== "string" ||
      typeof question.question !== "string" || question.question.length > 800) return null;
  const choices = Array.isArray(question.options)
    ? question.options.flatMap(item => isRecord(item) && typeof item.label === "string" ? [item.label] : []) : [];
  if (choices.length > 10 || choices.join(" / ").length > 500 ||
      (Array.isArray(question.options) && choices.length !== question.options.length)) return null;
  return { id: question.id, text: question.question, choices, custom: question.isOther === true };
}
export class ImError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export function createIm({
  directory,
  project,
  publicOrigin,
  runner,
  runnerForProject,
  listProjects,
  standalone,
  respond,
  attachmentRoot,
  adapters = { feishu: connectFeishu, dingtalk: connectDingtalk },
  now = Date.now,
  autoStart = true,
  pausedPlatforms = [],
  modelState,
}: {
  directory: string;
  project: string;
  publicOrigin: string | null;
  runner: ReturnType<typeof createCodexTaskRunner>;
  runnerForProject?: (cwd: string) => ReturnType<typeof createCodexTaskRunner>;
  listProjects?: () => Promise<{ cwd: string; name: string }[]>;
  standalone?: StandaloneProjects;
  respond?: (response: ApprovalResponse) => void;
  attachmentRoot?: string;
  adapters?: Record<Platform, ConnectBot>;
  now?: () => number;
  autoStart?: boolean;
  pausedPlatforms?: readonly string[];
  modelState?: () => ScheduleModelState;
}) {
  const store = new ImStore(directory, project);
  const scope = createImProjectScope({
    store, project, runner, runnerForProject, listProjects, standalone, now, stopped: () => stopped,
  });
  const { projectPaths, runnablePaths, taskScope, selectedProject, runnerAt, taskRunner, refreshProjects } = scope;
  const getTask = (id: number) => store.task(id, taskScope());
  const byThread = (id: string) => store.byThread(id, taskScope());
  const handleChatCommand = createChatCommands({ store, scope, standalone, publicOrigin });
  const connections = new Map<Platform, Connection>();
  const approvals = new Map<number, PendingApproval & { params: Params & { threadId: string } }>();
  const approvalCodes = new Map<number, string>();
  const finalMessages = new Map<string, string>();
  const cancelSent = new Set<number>();
  const started = new Set<number>();
  const early = new Map<string, Array<() => void>>();
  function deferUntilBound(task: Task, callback: () => void) {
    if (!task.threadId || task.turnId || !started.has(task.id)) return;
    const buffer = early.get(task.threadId);
    if (buffer && buffer.length < 64) buffer.push(callback);
  }

  function sameChat(task: Task | null, bot: Bot, incoming: Incoming): task is Task {
    return !!task && task.platform === bot.platform && task.generation === bot.generation &&
      task.chatId === incoming.chatId && task.kind === incoming.kind && task.senderId === incoming.senderId;
  }
  function requestCancellation(task: Task) {
    if (task.status === "queued") store.setStatus(task.id, "queued", "cancelled");
    else if (isExecuting(task.status)) store.setStatus(task.id, task.status, "cancelling");
  }

  function conversationRoot(task: Task) {
    return task.conversationId ?? task.id;
  }

  function conversationText(task: Task) {
    return `对话 #${conversationRoot(task)} · 第 ${store.conversationTurn(task.id)} 轮`;
  }

  function taskReference(task: Task) {
    return `#${conversationRoot(task)}.${store.conversationTurn(task.id)}`;
  }

  function resolveReference(id: number, turn?: number) {
    if (turn !== undefined) return store.conversationTask(id, turn, taskScope()) ?? null;
    const exact = getTask(id);
    if (exact && (exact.conversationId === null || exact.conversationId === exact.id))
      return store.conversationTask(id, undefined, taskScope()) ?? null;
    return exact ?? store.conversationTask(id, undefined, taskScope()) ?? null;
  }
  let stopped = false;
  let scheduling = false;
  let connectionVersion = 0;
  let serviceReady: boolean | undefined;
  const checks = new Map<number, { due: number; failures: number }>();
  function deferCheck(id: number, delay = 30_000) {
    checks.set(id, { due: now() + delay, failures: 0 });
  }
  function recoveryHint(id: number) {
    if ((checks.get(id)?.failures ?? 0) < 3) return "";
    const task = getTask(id);
    if (task?.status === "approval" || (task?.threadId &&
        [...approvals.values()].some(item => item.params.threadId === task.threadId))) return "";
    const reference = task ? taskReference(task) : `#${id}`;
    return `暂时无法核对执行结果。发送“查看 ${reference}”重新核对。仅在原对话确认执行已结束后，发送“确认已结束 ${reference}”解除排队，此操作不会停止实际执行。`;
  }

  const { botStatus, snapshot } = createImStatus({
    store, project, standalone, scope, connections, pausedPlatforms,
    hasProjectList: Boolean(listProjects), recoveryHint, modelState,
  });

  function botFor(platform: Platform) {
    const bot = store.bot(platform);
    if (!bot) throw new ImError("请先保存机器人应用。", 404);
    return bot;
  }

  function configure(platform: Platform, input: { appId?: unknown; secret?: unknown }) {
    if (pausedPlatforms.includes(platform)) throw new ImError("此实例已暂停该机器人连接。", 409);
    const appId = typeof input?.appId === "string" ? input.appId.trim() : "";
    const secret = typeof input?.secret === "string" ? input.secret.trim() : "";
    if (!/^[\w.-]{1,256}$/.test(appId) || !secret || secret.length > 512)
      throw new ImError("请填写应用标识和密钥。");
    closeConnection(platform);
    store.configure(platform, appId, secret);
    return snapshot();
  }

  function closeConnection(platform: Platform) {
    const connection = connections.get(platform);
    connections.delete(platform);
    connection?.channel?.close();
  }

  function remove(platform: Platform) {
    closeConnection(platform);
    store.remove(platform);
    return snapshot();
  }

  function pairing(platform: Platform) {
    if (pausedPlatforms.includes(platform)) throw new ImError("此实例已暂停该机器人连接。", 409);
    const bot = botFor(platform);
    if (bot.ownerId) throw new ImError("此机器人已绑定所有者。", 409);
    return { command: `绑定 ${store.pairingCode(bot, now())}`, expiresIn: 600 };
  }

  function group(platform: Platform, chatId: string, remove: boolean, label?: string, cwd?: string) {
    const bot = botFor(platform);
    store.transaction(() => {
      if (remove) store.removeGroup(bot, chatId);
      else {
        if (cwd && !projectPaths().includes(cwd)) throw new ImError("请选择工作台已有项目。");
        if (!store.confirmGroup(bot, chatId, label)) throw new ImError("请在目标群里先发送绑定请求。", 404);
        if (cwd !== undefined && (cwd || standalone)) store.setChatProject(bot, { chatId, kind: "group" }, cwd);
      }
    });
    return snapshot();
  }

  function detailLink(task: Task) {
    return publicOrigin && task.threadId
      ? `\n详情 ${publicOrigin}/codex?thread=${encodeURIComponent(task.threadId)}`
      : "";
  }

  function detailAction(task: Task): ImLink | undefined {
    return publicOrigin && task.threadId && publicOrigin.startsWith("https://")
      ? { label: "打开工作台对话", url: `${publicOrigin}/codex?thread=${encodeURIComponent(task.threadId)}` }
      : undefined;
  }

  function currentDestination(task: Task) {
    const bot = store.bot(task.platform);
    return (
      bot?.generation === task.generation &&
      bot.ownerId === task.senderId &&
      (task.kind === "direct" || store.allowGroup(bot, task.chatId))
    );
  }

  function receive(bot: Bot, incoming: Incoming) {
    if (!incoming.text || !incoming.id || !incoming.senderId || !incoming.chatId) return;
    store.transaction(() => {
      const current = store.bot(bot.platform);
      if (current?.generation !== bot.generation || !store.recordMessage(bot, incoming.id, now())) return;
      const reply = (text: string, link?: ImLink) => store.enqueue(bot, incoming, text, now(), link);
      const bindCode = /^绑定\s+([\w-]{16})$/.exec(incoming.text)?.[1];
      if (bindCode && incoming.kind === "direct") {
        if (!current.ownerId && store.bindOwner(bot, incoming.senderId, bindCode, now())) {
          reply("已绑定所有者。将机器人加入目标群，再在群里 @机器人发送“绑定此群”。");
        }
        return;
      }
      if (current.ownerId !== incoming.senderId) return;
      if (incoming.text === "绑定此群") {
        if (incoming.kind === "direct") {
          reply("请将机器人加入目标群，在群里 @机器人 发送“绑定此群”，然后回到工作台确认绑定。");
          return;
        }
        store.suggestGroup(bot, incoming);
        reply("已记录此群。请回到工作台的「聊天机器人」确认绑定。");
        return;
      }
      if (incoming.kind === "group" && !store.allowGroup(bot, incoming.chatId)) return;
      if (incoming.attachment && (!attachmentRoot || incoming.attachment.kind === "audio")) {
        reply("请发送图片或文件。语音暂时请转换为文字后发送。");
        return;
      }
      if (handleChatCommand(bot, incoming, reply)) return;
      const command = /^(查看|取消|确认已结束)(?:\s+#?(\d+)(?:\.(\d+))?)?\s*$/.exec(incoming.text);
      if (command) {
        const task = command[2] ? resolveReference(Number(command[2]), command[3] ? Number(command[3]) : undefined) : null;
        if (!sameChat(task, bot, incoming)) {
          reply("请发送“查看 #对话编号.轮次”或“取消 #对话编号.轮次”，编号需来自当前聊天。");
          return;
        }
        if (command[1] === "确认已结束") {
          if (!isExecuting(task.status) || !recoveryHint(task.id)) {
            reply("此任务无需人工确认。");
            return;
          }
          finish(task, "interrupted", "所有者已确认执行已结束，未取得最终结果。");
          return;
        }
        if (command[1] === "取消") requestCancellation(task);
        const latest = getTask(task.id)!;
        const check = checks.get(task.id);
        if (check && check.failures) check.due = now();
        const hint = recoveryHint(task.id);
        reply(
          `${conversationText(latest)} ${labels[latest.status]}${latest.result ? `\n${latest.result}` : ""}${hint ? "\n" + hint : ""}${detailLink(latest)}`,
          detailAction(latest),
        );
        return;
      }
      const answer = /^(批准|拒绝)(?:\s+([a-f0-9]{16}))?$/i.exec(incoming.text);
      if (/^(批准|拒绝)(?:\s|$)/.test(incoming.text) && !answer) {
        reply("请复制机器人发出的完整审批指令。");
        return;
      }
      if (answer) {
        const entry = [...approvals.values()].find(item => approvalCodes.get(item.id) === answer[2]);
        const task = entry ? byThread(entry.params.threadId) : null;
        if (!respond || !entry || entry.method !== "item/commandExecution/requestApproval" || !sameChat(task, bot, incoming) || task.status === "cancelling" ||
            !matchesTurn(task.turnId, entry.params.turnId)) {
          reply("审批已失效或不属于当前聊天。请核对工作台中的待处理请求。");
          return;
        }
        const decision = answer[1] === "批准" ? "accept" : "decline";
        if (Array.isArray(entry.params.availableDecisions) && !entry.params.availableDecisions.includes(decision)) {
          reply("该请求需在工作台处理。");
          return;
        }
        try {
          respond({ type: "codex/response", requestId: entry.id, result: { decision } });
          reply(`${conversationText(task)} 已${answer[1]}本次请求。`);
        } catch { reply("请求暂时无法处理，请在工作台核对后重试。"); }
        return;
      }
      const inputAnswer = /^回答\s+([a-f0-9]{16})\s+([\s\S]+)$/i.exec(incoming.text);
      if (/^回答(?:\s|$)/.test(incoming.text)) {
        const entry = inputAnswer ? [...approvals.values()].find(item => approvalCodes.get(item.id) === inputAnswer[1]) : undefined;
        const task = entry ? byThread(entry.params.threadId) : null;
        const question = entry && singleQuestion(entry);
        if (!respond || !inputAnswer || !entry || !question || !sameChat(task, bot, incoming) || task.status === "cancelling" ||
            task.turnId !== entry.params.turnId) {
          reply("回答指令无效或不属于当前聊天。请核对工作台中的待处理请求。");
          return;
        }
        const value = inputAnswer[2].trim();
        if (!value || value.length > 2000 || (question.choices.length && !question.custom && !question.choices.includes(value))) {
          reply("请选择机器人提供的选项，或在工作台处理此请求。");
          return;
        }
        try {
          respond({ type: "codex/response", requestId: entry.id, result: { answers: { [question.id]: { answers: [value] } } } });
          reply(`${conversationText(task)} 的回答已提交。`);
        } catch { reply("回答暂时无法提交，请在工作台核对后重试。"); }
        return;
      }
      const continuation = /^(?:继续(?:\s+[#＃]?|[#＃])|(?:任务|会话)\s*[#＃])(\d+)(?:\.(\d+))?\s+([\s\S]+)$/.exec(incoming.text);
      if (/^(?:继续(?:\s|[#＃]|$)|(?:任务|会话)\s*[#＃])/.test(incoming.text) && !continuation) {
        reply("请发送“继续 #对话编号 新指令”，例如“继续 #1 补充测试”。");
        return;
      }
      const prior = continuation ? resolveReference(Number(continuation[1]), continuation[2] ? Number(continuation[2]) : undefined) : null;
      if (continuation && (!sameChat(prior, bot, incoming) || prior.status === "interrupted")) {
        reply("无法继续该对话。请选择当前聊天中可恢复的对话编号或轮次。");
        return;
      }
      const prompt = (continuation?.[3] ?? incoming.text).trim();
      if (!prompt || prompt.length > 8000) {
        reply("请将任务描述缩短到 8000 字以内。");
        return;
      }
      let cwd = prior?.cwd ?? selectedProject(bot, incoming);
      if (!cwd && standalone && !prior) {
        try {
          cwd = scope.createStandaloneDirectory();
        } catch {
          reply("暂时无法创建独立任务目录，请稍后重试。");
          return;
        }
      }
      const available = prior ? runnablePaths().includes(cwd) : projectPaths().includes(cwd) || scope.isStandalonePath(cwd);
      if (!available) { reply("当前项目不可用，请发送“项目”重新选择。"); return; }
      const id = store.addTask(bot, { ...incoming, text: prompt }, now(), prior, cwd);
      const created = getTask(id)!;
      reply(`${conversationText(created)} 已接收${runner.ready() ? "，等待执行" : "，Codex 服务暂不可用，恢复后执行"}。发送“查看 ${taskReference(created)}”查进度，发送“取消 ${taskReference(created)}”停止任务。`);
    });
  }

  function publishNotice(id: string, text: string, cwd?: string) {
    if (stopped) return;
    store.transaction(() => {
      if (!store.recordNotice(id, now())) return;
      for (const platform of platforms) {
        const bot = store.bot(platform);
        if (!bot?.ownerId || pausedPlatforms.includes(platform)) continue;
        for (const chat of store.subscribers(bot)) {
          if (chat.senderId !== bot.ownerId || (chat.kind === "group" && !store.allowGroup(bot, chat.chatId))) continue;
          if (cwd && (selectedProject(bot, chat) !== cwd || !projectPaths().includes(cwd))) continue;
          store.enqueue(bot, chat, text.slice(0, 1500), now());
        }
      }
    });
  }

  function finish(task: Task, status: Status, text: string) {
    if (stopped) return;
    const result = text.trim().slice(0, 1500);
    store.transaction(() => {
      const latest = getTask(task.id);
      if (!latest || !isExecuting(latest.status) || !store.setStatus(task.id, latest.status, status, result))
        return;
      if (task.threadId) {
        finalMessages.delete(task.threadId);
        for (const [id, approval] of approvals)
          if (approval.params?.threadId === task.threadId) approvals.delete(id);
        for (const id of approvalCodes.keys()) if (!approvals.has(id)) approvalCodes.delete(id);
      }
      checks.delete(task.id);
      cancelSent.delete(task.id);
      if (currentDestination(latest)) {
        store.enqueue(
          latest,
          latest,
          `${conversationText(latest)} ${labels[status]}${result ? `\n${result}` : ""}${status === "completed" ? `\n继续对话：继续 #${conversationRoot(latest)} 新指令` : ""}${detailLink(latest)}`,
          now(),
          detailAction(latest),
        );
      }
    });
  }

  async function interrupt(task: Task) {
    const runner = taskRunner(task);
    if (!task.threadId || !task.turnId || cancelSent.has(task.id) || !runner.ready()) return;
    cancelSent.add(task.id);
    deferCheck(task.id, 4500);
    try {
      await runner.cancel(task.threadId, task.turnId);
    } catch {
      cancelSent.delete(task.id);
      if (stopped) return;
      store.transaction(() => {
        const pending = [...approvals.values()].some((request) => request.params.threadId === task.threadId);
        if (store.setStatus(task.id, "cancelling", pending ? "approval" : "running") && currentDestination(task)) {
          store.enqueue(task, task, `${conversationText(task)} 暂时无法取消，可稍后重试或在工作台查看。`, now());
        }
      });
    }
  }

  async function runTask(task: Task) {
    const runner = taskRunner(task);
    started.add(task.id);
    try {
      let prompt = task.prompt;
      let imagePath: string | undefined;
      if (task.attachment) {
        try {
          const attachment = JSON.parse(task.attachment) as ImAttachment;
          const connection = connections.get(task.platform);
          if (!attachmentRoot || !currentDestination(task) || connection?.bot.generation !== task.generation || !connection.channel?.download)
            throw new Error("Attachment unavailable");
          const path = await saveImAttachment(attachmentRoot, attachment, await connection.channel.download(attachment));
          if (attachment.kind === "image") imagePath = path;
          else prompt += `\n附件文件：${path}`;
        } catch {
          finish(task, "failed", "附件下载失败或超过 25 MB，请重新发送。");
          return;
        }
      }
      if (stopped) return;
      if (getTask(task.id)?.status === "cancelling" || !currentDestination(task)) {
        finish(task, "cancelled", "任务在执行前已取消。");
        return;
      }
      let threadId: string;
      if (task.continuationId) {
        const prior = getTask(task.continuationId);
        if (!prior?.threadId || !prior.turnId || !["completed", "cancelled", "failed"].includes(prior.status)) {
          finish(task, "failed", "原对话尚不可恢复，请在工作台核对后重新发起。");
          return;
        }
        try { threadId = await runner.resumeThread(prior.threadId); }
        catch (error) {
          const message = error instanceof Error ? error.message : "";
          finish(task, "failed", message.includes("模型连接已更改")
            ? "原对话使用的模型连接已变更，请直接发送新任务创建对话。"
            : "无法恢复原对话，请确认模型连接和对话状态后重试。");
          return;
        }
      } else threadId = await runner.createThread();
      if (stopped) return;
      store.setThread(task.id, threadId);
      const latest = getTask(task.id)!;
      if (latest.status === "cancelling" || !currentDestination(latest)) {
        finish(latest, "cancelled", "任务在执行前已取消。");
        return;
      }
      early.set(threadId, []);
      const turn = await runner.start(threadId, prompt, imagePath);
      if (stopped) return;
      store.setTurn(task.id, turn.id);
      for (const replay of early.get(threadId) ?? []) replay();
      if (isExecuting(getTask(task.id)!.status)) deferCheck(task.id);
      if (turnStatus(turn.status) !== "running" && turnStatus(turn.status) !== "interrupted") {
        const reply = turnReply(turn, finalMessages.get(threadId));
        finish(latest, reply.status, reply.text);
      }
    } catch {
      if (stopped) return;
      const latest = getTask(task.id)!;
      if (latest.threadId && isExecuting(latest.status)) {
        // A timed-out turn/start may already have been accepted. Never submit it again.
        deferCheck(task.id, 0);
        return;
      }
      finish(latest, "failed", "Codex 启动失败。请在工作台查看项目和模型连接。");
    } finally {
      if (!stopped) early.delete(getTask(task.id)?.threadId ?? "");
      started.delete(task.id);
    }
  }

  function notification(method: string, payload: Params) {
    if (method === "serverRequest/resolved") {
      if (!stopped && typeof payload.requestId === "number") resolved(payload.requestId);
      return;
    }
    if (method !== "turn/started" && method !== "turn/completed" && method !== "item/completed") return;
    if (stopped || typeof payload?.threadId !== "string") return;
    const task = byThread(payload.threadId);
    if (!task || !isExecuting(task.status)) return;
    const turn = isTaskTurn(payload.turn) ? payload.turn : undefined;
    if (!task.turnId) {
        const eventTurn = turn?.id ?? payload.turnId;
        if (typeof eventTurn === "string" && !store.hasTurn(payload.threadId, eventTurn))
          deferUntilBound(task, () => notification(method, payload));
      return;
    }
    if (!matchesTurn(task.turnId, turn?.id ?? payload.turnId) ||
        (task.continuationId && !turn?.id && !payload.turnId)) return;
    if (task.status !== "cancelling") deferCheck(task.id);

    if (
      method === "item/completed" &&
      isRecord(payload.item) &&
      payload.item.type === "agentMessage" &&
      payload.item.phase !== "commentary" &&
      typeof payload.item.text === "string"
    ) {
      finalMessages.set(payload.threadId, payload.item.text.slice(0, 1500));
    }
    if (method === "turn/completed") {
      if (!turn || !["completed", "cancelled", "failed"].includes(turnStatus(turn.status))) {
        deferCheck(task.id, 0);
        return;
      }
      const reply = turnReply(turn, finalMessages.get(payload.threadId));
      finish(task, reply.status, reply.text);
    }
  }

  function needsApproval(message: PendingApproval) {
    if (stopped || !approvalMethods.has(message.method) || typeof message.params?.threadId !== "string") return;
    const task = byThread(message.params.threadId);
    if (!task || !isExecuting(task.status)) return;
    if (!task.turnId) {
      if (typeof message.params.turnId === "string" && !store.hasTurn(message.params.threadId, message.params.turnId))
        deferUntilBound(task, () => needsApproval(message));
      return;
    }
    if (!matchesTurn(task.turnId, message.params.turnId) || (task.continuationId && !message.params.turnId)) return;
    if (approvals.has(message.id)) return;
    deferCheck(task.id);
    approvals.set(message.id, {
      ...message,
      id: message.id,
      params: { ...message.params, threadId: message.params.threadId },
    });
    // Only command approvals with a visible command and ordinary one-time decisions can be answered in chat.
    const params = message.params;
    const canAnswer = respond && message.method === "item/commandExecution/requestApproval" &&
      typeof params.turnId === "string" && params.turnId === task.turnId &&
      typeof params.command === "string" && params.command.trim() && params.command.length <= 1000 &&
      !params.networkApprovalContext && !params.proposedNetworkPolicyAmendments &&
      (!Array.isArray(params.availableDecisions) || (params.availableDecisions.includes("accept") && params.availableDecisions.includes("decline")));
    const question = respond && params.turnId === task.turnId ? singleQuestion(message) : null;
    const code = canAnswer || question ? randomBytes(8).toString("hex") : "";
    if (code) approvalCodes.set(message.id, code);
    store.transaction(() => {
      const waiting = task.status === "approval" || (task.status === "running" && store.setStatus(task.id, "running", "approval"));
      if (waiting && currentDestination(task)) {
        const prompt = browserApprovalMethods.has(message.method) ? "等待审批" : "等待输入";
        const details = question && code
          ? `\n${question.text}${question.choices.length ? `\n选项：${question.choices.join(" / ")}` : ""}\n发送“回答 ${code} 答案”提交本次回答。`
          : code ? `\n命令：${params.command}\n目录：${params.cwd ?? task.cwd}\n发送“批准 ${code}”允许本次执行，或发送“拒绝 ${code}”。`
            : "。请在工作台打开对应 Codex 对话处理";
        store.enqueue(
          task,
          task,
          `${conversationText(task)} ${prompt}${details}，或发送“取消 ${taskReference(task)}”。${detailLink(task)}`,
          now(),
          detailAction(task),
        );
      }
    });
  }

  function resolved(id: number) {
    const message = approvals.get(id);
    if (!message) return;
    approvals.delete(id);
    approvalCodes.delete(id);
    const threadId = message.params.threadId;
    if ([...approvals.values()].some((item) => item.params.threadId === threadId)) return;
    const task = byThread(threadId);
    if (task && store.setStatus(task.id, "approval", "running")) deferCheck(task.id);
  }

  function disconnected() {
    early.clear();
    approvals.clear();
    approvalCodes.clear();
    cancelSent.clear();
    connectionVersion++;
    checks.clear();
  }

  const { connect, wait, deliver } = createBotConnections({
    connections,
    adapters,
    receive,
    store,
    now,
    stopped: () => stopped,
  });

  async function reconcile(task: Task) {
    if (!task.threadId) return;
    const version = connectionVersion;
    const before = checks.get(task.id);
    const reply = await taskRunner(task).inspect(task.threadId, task.turnId).catch(() => null);
    if (stopped || version !== connectionVersion || before !== checks.get(task.id)) return;
    const latest = getTask(task.id);
    if (!latest || !isExecuting(latest.status) || latest.turnId !== task.turnId) return;
    if (!reply || reply.status === "unknown") {
      const failures = (before?.failures ?? 0) + 1;
      checks.set(task.id, { failures, due: now() + Math.min(60_000, 3000 * 2 ** Math.min(failures - 1, 5)) });
      if (failures === 3 && currentDestination(latest)) {
        store.enqueue(latest, latest, `${conversationText(latest)} ${recoveryHint(task.id)}${detailLink(latest)}`, now());
      }
    } else if (reply.status === "running") {
      store.setTurn(task.id, reply.turnId);
      if (latest.status === "cancelling" && cancelSent.delete(task.id)) {
        store.setStatus(task.id, "cancelling", "running");
      }
      deferCheck(task.id, latest.status === "cancelling" ? 6000 : 30000);
      if (
        latest.status === "approval" &&
        ![...approvals.values()].some((entry) => entry.params.threadId === task.threadId)
      )
        store.setStatus(task.id, "approval", "running");
    } else {
      finish(latest, reply.status, reply.text || finalMessages.get(task.threadId) || "");
    }
  }

  async function tick() {
    if (stopped) return;
    const ready = runner.ready();
    if (serviceReady !== undefined && ready !== serviceReady) {
      publishNotice(`service:${now()}:${ready}`, ready ? "Codex 服务已恢复。" : "Codex 服务暂时断开，已接收的任务将等待核对与恢复。");
    }
    serviceReady = ready;
    for (const platform of platforms) {
      const bot = store.bot(platform);
      if (!bot || pausedPlatforms.includes(platform)) continue;
      const connection = connections.get(platform);
      if (!connection || (connection.phase === "waiting" && connection.retryAt <= now())) {
        connect(bot);
      } else if (connection.channel?.ready()) {
        connection.phase = "online";
        void deliver(connection, connection.channel);
      } else if (
        connection.phase === "online" ||
        (connection.phase === "connecting" && connection.deadline <= now())
      ) {
        wait(connection, "正在重连机器人。请确认已启用长连接。");
      }
    }
    if (ready) void refreshProjects();
    if (!scope.loaded) return;
    if (scheduling || !runner.ready()) return;
    scheduling = true;
    try {
      for (const task of store.activeTasks(taskScope())) {
        if (started.has(task.id)) continue;
        if (!currentDestination(task)) store.setStatus(task.id, task.status, "cancelling");
        let latest = getTask(task.id)!;
        if (!latest.threadId) {
          // No turn can be sent before the new thread ID was committed.
          finish(latest, "interrupted", "工作台在启动任务前重启，请按需重新发起。");
          continue;
        }
        if ((checks.get(task.id)?.due ?? 0) <= now()) await reconcile(latest);
        if (stopped || !runner.ready()) return;
        latest = getTask(task.id)!;
        if (latest.status === "cancelling") void interrupt(latest);
      }
      if (stopped || !runner.ready()) return;
      const next = store.claimTask(runnablePaths().filter(cwd => runnerAt(cwd).ready()), taskScope());
      if (next) void runTask(next);
    } finally {
      scheduling = false;
    }
  }

  const timer = autoStart
    ? setInterval(() => {
        void tick().catch(() => console.error("[im] background update failed"));
      }, 1500)
    : undefined;
  timer?.unref();

  function pause() {
    stopped = true;
    clearInterval(timer);
    for (const platform of platforms) closeConnection(platform);
  }

  return {
    botStatuses: () => platforms.map(platform => botStatus(platform, store.bot(platform))),
    metrics: () => ({
      pendingChecks: [...checks.values()].filter((check) => check.failures > 0).length,
      ...store.queueMetrics(now(), runnablePaths()),
    }),
    checkFailures: (id: number) => checks.get(id)?.failures ?? 0,
    resolveTask(id: number) {
      const task = getTask(id);
      if (!task || !isExecuting(task.status) || !recoveryHint(id)) throw new ImError("状态已变化", 409);
      finish(task, "interrupted", "所有者已核对原对话并确认执行结束。");
    },
    cancelTask(id: number) {
      const task = getTask(id);
      if (!task) throw new ImError("任务不可用。", 404);
      if (task.status === "cancelling" && checks.get(id)?.failures) cancelSent.delete(id);
      requestCancellation(task);
    },
    snapshot,
    publishNotice,
    configure,
    remove,
    pairing,
    group,
    notification,
    needsApproval,
    resolved,
    disconnected,
    tick,
    approvalsFor: (threadId: string) =>
      [...approvals.values()].filter((message) => message.params.threadId === threadId),
    pause,
    close() {
      pause();
      store.close();
    },
  };
}
