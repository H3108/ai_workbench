import {logFailure} from "../diagnostics";
import {
  isRecord,
  type AgentEvent,
  type ApprovalResponse,
  type PendingApproval,
  type BridgeEvent,
  type Params,
} from "../../shared/contracts";
import type { createThreadRegistry, ThreadInfo } from "./threads";
import type { createTaskService } from "./tasks";
import type { createIm } from "../im/service";
import type { createWorkbench } from "../workbench/service";
import type { createDiffRecorder } from "../review/recorder";
import type { ReviewDiffStore } from "../review/review-state.ts";
import { workbenchEnv } from "../workbench/environment";
import { toolFailure, type createAgentRuntime } from './agent-runtime';

type Dependencies = {
  threads: ReturnType<typeof createThreadRegistry>;
  tasks: Pick<ReturnType<typeof createTaskService>, "invalidateProjects" | "markProjectlessThread" | "recordHookRun"> &
    Partial<Pick<ReturnType<typeof createTaskService>, "invalidateSnapshot">>;
  im: Pick<ReturnType<typeof createIm>, "notification" | "needsApproval" | "resolved">;
  workbench: Pick<ReturnType<typeof createWorkbench>, "onNotification">;
  recorder: ReturnType<typeof createDiffRecorder>;
  reviewDiffs: ReviewDiffStore;
  history?: Pick<import("../operations/history").History, "notification" | "approval" | "reconcile">;
  invalidateAccount(): void;
  send(message: Params): void;
  broadcast(event: BridgeEvent): void;
  runtime?: ReturnType<typeof createAgentRuntime>;
};

export function createEventRouter(deps: Dependencies) {
  const { threads, tasks, im, workbench, recorder, reviewDiffs, broadcast } = deps;
  const approvals = new Map<number, { threadId?: string; turnId?: string; message: PendingApproval }>();
  const verifying = new Map<string, AgentEvent[]>();
  const turnStarts = new Map<string, number>();
  const firstResponses: number[] = [];
  const runtimeOperations = new Map<number, { threadId?: string; turnId?: string; tool?: unknown; action?: string }>();
  const runtimeHistory = new Map<string, Params[]>();
  let runtimeGeneration = 0;

  function recordResponseTiming(method: string, params: Params) {
    const id = isRecord(params.turn) ? params.turn.id : params.turnId;
    if (typeof id !== "string") return;
    if (method === "turn/started") {
      turnStarts.set(id, performance.now());
      if (turnStarts.size > 128) turnStarts.delete(turnStarts.keys().next().value!);
    } else if (method === "item/agentMessage/delta") {
      const started = turnStarts.get(id);
      if (started !== undefined) {
        firstResponses.push(performance.now() - started);
        if (firstResponses.length > 128) firstResponses.shift();
        turnStarts.delete(id);
      }
    } else if (method === "turn/completed") turnStarts.delete(id);
  }

  function resolved(id: number) {
    const entry = approvals.get(id);
    if (approvals.delete(id)) im.resolved(id);
    if (entry?.threadId && ![...approvals.values()].some(item =>
      item.threadId === entry.threadId && item.turnId === entry.turnId))
      deps.history?.approval(entry.threadId, entry.turnId, false);
  }

  function runtimeKind(tool: unknown) {
    return tool === 'workbench_computer' ? 'computer' : 'browser';
  }

  function runtimeStatus(entry: { threadId?: string; turnId?: string }, params: Params, status: string, result?: unknown) {
    const content = isRecord(result) && Array.isArray(result.contentItems) ? result.contentItems : [];
    const text = content.find(item => isRecord(item) && item.type === 'inputText' && typeof item.text === 'string');
    const event: Params = {
      threadId: entry.threadId,
      turnId: entry.turnId,
      requestId: params.requestId,
      kind: runtimeKind(params.tool),
      tool: params.tool,
      action: isRecord(params.arguments) && typeof params.arguments.action === 'string' ? params.arguments.action : '',
      status,
      description: isRecord(text) ? text.text : undefined,
      hasFrame: status === 'completed' && isRecord(result) && result.success === true,
      metadata: isRecord(result) && isRecord(result.metadata) ? result.metadata : undefined,
      at: Date.now(),
    };
    if (typeof entry.threadId === 'string') {
      const rows = runtimeHistory.get(entry.threadId) ?? [];
      const index = rows.findIndex(item => item.requestId === event.requestId);
      if (index >= 0) rows[index] = event;
      else rows.push(event);
      if (rows.length > 50) rows.splice(0, rows.length - 50);
      runtimeHistory.set(entry.threadId, rows);
    }
    deps.runtime?.saveHistory(event);
    broadcast({
      type: 'codex/notification',
      payload: {
        method: 'host/runtime/status',
        params: event,
      },
    });
  }

  function respond(message: ApprovalResponse) {
    const id = message.requestId;
    const entry = approvals.get(id);
    if (!entry) throw new Error("Codex request is no longer pending");
    if (entry.message.method === 'item/tool/call' && deps.runtime?.owns(entry.message.params?.tool)) {
      const params = entry.message.params!;
      const allowed = message.type === 'codex/response' && isRecord(message.result) && message.result.decision === 'accept';
      const generation = runtimeGeneration;
      runtimeOperations.set(id, {
        threadId: entry.threadId,
        turnId: entry.turnId,
        tool: params.tool,
        action: isRecord(params.arguments) && typeof params.arguments.action === 'string' ? params.arguments.action : undefined,
      });
      runtimeStatus({ threadId: entry.threadId, turnId: entry.turnId }, { ...params, requestId: id }, allowed ? 'running' : 'declined');
      const operation = allowed ? deps.runtime.execute(params) : Promise.resolve(toolFailure('User declined the operation'));
      void operation.then(result => {
        if (generation !== runtimeGeneration || !runtimeOperations.delete(id)) return;
        deps.send({ id, result });
        runtimeStatus({ threadId: entry.threadId, turnId: entry.turnId }, { ...params, requestId: id }, allowed ? (isRecord(result) && result.success === true ? 'completed' : 'failed') : 'declined', result);
        if (allowed) broadcast({ type: 'codex/notification', payload: { method: 'host/runtime/updated', params: { threadId: entry.threadId, kind: runtimeKind(params.tool) } } });
      }).catch(error => logFailure('runtime.tool', error));
    } else deps.send(message.type === "codex/error" ? { id, error: message.error } : { id, result: message.result });
    resolved(id);
    // Propagate a local answer to other open pages even if the agent sends no echo.
    broadcast({
      type: "codex/notification",
      payload: { method: "serverRequest/resolved", params: { requestId: id } },
    });
  }

  function cancelRuntime(requestId: unknown, threadId?: unknown) {
    if (typeof requestId !== 'number' || !Number.isSafeInteger(requestId)) throw new Error('Invalid runtime operation id');
    const entry = runtimeOperations.get(requestId);
    if (!entry || typeof entry.threadId !== 'string' || (threadId !== undefined && threadId !== entry.threadId))
      throw new Error('Runtime operation is no longer active');
    runtimeOperations.delete(requestId);
    deps.runtime?.cancel(entry.threadId);
    deps.send({ id: requestId, result: toolFailure('Operation cancelled by the user') });
    runtimeStatus(
      { threadId: entry.threadId, turnId: entry.turnId },
      { requestId, tool: entry.tool, arguments: { action: entry.action } },
      'cancelled',
    );
    return { cancelled: true };
  }

  function deliver(message: AgentEvent, threadId?: string) {
    const { method, params = {}, id } = message;
    recordResponseTiming(method, params);
    if (threadId && (method === "thread/status/changed" || method === "turn/started" || method === "turn/completed" ||
      method === "item/started" || method === "item/completed" || method === "turn/plan/updated")) tasks.invalidateSnapshot?.(threadId);
    if (id !== undefined) {
      if (approvals.has(id) || runtimeOperations.has(id)) return;
      if (method === 'item/tool/call' && deps.runtime?.owns(params.tool) && (!threadId || !deps.runtime.available(params.tool))) {
        deps.send({ id, result: toolFailure('Runtime is unavailable for this conversation') });
        return;
      }
      const approval = { ...message, id };
      approvals.set(id, {
        threadId,
        message: approval,
        turnId: typeof params.turnId === "string" ? params.turnId : undefined,
      });
      if (threadId) deps.history?.approval(threadId, approvals.get(id)?.turnId, true);
      if (!(method === 'item/tool/call' && deps.runtime?.owns(params.tool))) im.needsApproval(approval);
      broadcast({ type: "codex/request", payload: message });
      return;
    }
    if (method === "serverRequest/resolved" && typeof params.requestId === "number") {
      resolved(params.requestId);
      runtimeOperations.delete(params.requestId);
    }
    if (threadId && (method === "turn/started" || method === "turn/completed" || method === "item/completed")) {
      const cwd = threads.get(threadId)?.cwd;
      if (cwd) deps.history?.notification(cwd, threadId, method, params);
    }
    if (threadId && method === "thread/status/changed" && isRecord(params.status) && params.status.type === "idle")
      void deps.history?.reconcile(threadId).catch(error => logFailure("history", error));
    im.notification(method, params);
    if (method === "project/changed" || method === "thread/project/updated") tasks.invalidateProjects();
    if (method === "account/updated") deps.invalidateAccount();
    if (threadId && (method === "hook/started" || method === "hook/completed") && isRecord(params.run)) {
      const cwd = threads.get(threadId)?.cwd;
      if (cwd) tasks.recordHookRun?.(cwd, params.run);
    }
    if (method === "turn/diff/updated" && typeof params.diff === "string") {
      reviewDiffs.record({ threadId, turnId: params.turnId, diff: params.diff });
    }
    if (method === "item/fileChange/patchUpdated") recorder.recordFileChangeDiff(params);
    if (method === "item/completed" && isRecord(params.item) && params.item.type === "fileChange") {
      recorder.recordFileChangeDiff({ threadId, turnId: params.turnId, changes: params.item.changes });
    }
    if (method === "turn/completed" && threadId) {
      const turnId = isRecord(params.turn) ? params.turn.id : undefined;
      for (const [key, entry] of approvals) {
        if (entry.threadId === threadId && (!entry.turnId || entry.turnId === turnId)) resolved(key);
      }
      for (const [key, entry] of runtimeOperations) {
        if (entry.threadId === threadId && entry.turnId === turnId) {
          runtimeOperations.delete(key);
          void deps.runtime?.closeThread(threadId);
        }
      }
      void notifyNtfyTurnCompleted(params);
      deps.runtime?.releaseDesktop(threadId);
    }
    broadcast({ type: "codex/notification", payload: message });
  }

  function receive(message: AgentEvent) {
    const { method, params = {} } = message;
    // Temporary model verification is private to the workbench.
    if (message.id === undefined && workbench.onNotification(method, params)) return;
    const thread = isRecord(params.thread) ? params.thread : undefined;
    const threadId = thread?.id ?? params.threadId;
    if (threadId == null) {
      if (method === "serverRequest/resolved" && typeof params.requestId === "number") {
        for (const batch of verifying.values()) {
          const index = batch.findIndex((event) => event.id === params.requestId);
          if (index >= 0) batch.splice(index, 1);
        }
      }
      return deliver(message);
    }
    if (typeof threadId !== "string" || (params.threadId != null && params.threadId !== threadId)) return;
    if (method === "thread/started" && isRecord(thread) && typeof thread.id === "string" && typeof thread.cwd === "string") {
      threads.record(thread as ThreadInfo);
      params.thread = tasks.markProjectlessThread(thread as ThreadInfo);
    }
    // Keep messages ordered even if thread/started populates the cache during a read.
    const queued = verifying.get(threadId);
    if (queued) {
      queued.push(message);
      return;
    }
    const known = threads.get(threadId);
    if (known === null) return;
    if (known) return deliver(message, threadId);
    const batch = [message];
    verifying.set(threadId, batch);
    void threads
      .read(threadId)
      .then((thread) => {
        if (verifying.get(threadId) !== batch) return;
        verifying.delete(threadId);
        // Concurrent reads may evict the newly verified metadata before this callback.
        if (threads.get(threadId) === undefined) threads.record(thread);
        if (!threads.get(threadId)) return;
        for (const event of batch) deliver(event, threadId);
      })
      .catch(() => {
        // Never broadcast a thread whose workspace could not be confirmed.
        if (verifying.get(threadId) === batch) verifying.delete(threadId);
      });
  }

  return {
    receive,
    respond,
    metrics() {
      const samples = [...firstResponses].sort((a, b) => a - b);
      return { firstResponseP95Ms: samples.length ? Math.round(samples[Math.ceil(samples.length * .95) - 1]) : null };
    },
    approvalsFor(threadId: string) {
      return [...approvals.values()].filter((entry) => entry.threadId === threadId).map((entry) => entry.message);
    },
    clear() {
      runtimeGeneration++;
      runtimeOperations.clear();
      runtimeHistory.clear();
      void deps.runtime?.reset();
      approvals.clear();
      verifying.clear();
      turnStarts.clear();
    },
    cancelRuntime,
    runtimeHistory(threadId: string) {
      return deps.runtime?.readHistory(threadId) ?? [...(runtimeHistory.get(threadId) ?? [])];
    },
  };
}

const ntfyTopic = workbenchEnv("NTFY_TOPIC") || null;
const ntfyUrl = (workbenchEnv("NTFY_URL") || "https://ntfy.sh").replace(/\/+$/, "");
async function notifyNtfyTurnCompleted(params: Params) {
  if (!ntfyTopic) return;
  const turnId = isRecord(params.turn) && typeof params.turn.id === "string" ? params.turn.id : "";
  const threadId = typeof params?.threadId === "string" ? params.threadId : "";
  const body = `Codex task completed${threadId ? ` (thread ${threadId.slice(0, 8)})` : ""}`;
  try {
    await fetch(`${ntfyUrl}/${encodeURIComponent(ntfyTopic)}`, {
      method: "POST",
      headers: {
        Title: "Codex task completed",
        Tags: "white_check_mark",
        ...(turnId ? { "X-Turn-Id": turnId } : {}),
      },
      body,
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    logFailure("notify",error);
  }
}
