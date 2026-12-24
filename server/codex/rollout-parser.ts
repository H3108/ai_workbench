interface RolloutChange {
  type?: string;
  content?: string;
  move_path?: string;
  unified_diff?: string;
}
interface Payload {
  id?: string;
  type?: string;
  turn_id?: string;
  started_at?: number;
  completed_at?: number;
  role?: string;
  content?: unknown;
  phase?: string;
  summary?: unknown;
  message?: string;
  changes?: Record<string, RolloutChange>;
  item?: { id?: string; type?: string; content?: unknown };
  success?: boolean;
  status?: string;
  stderr?: string;
  stdout?: string;
  input?: unknown;
  call_id?: string;
  output?: unknown;
  name?: string;
  arguments?: string;
  plan?: unknown;
  explanation?: unknown;
}
type Item = { id: string; type: string; status?: string; [key: string]: unknown };
export type Plan = {
  turnId: string;
  explanation: string | null;
  plan: { step: string; status: "pending" | "inProgress" | "completed" }[];
};
export interface LiveState {
  active: boolean;
  turn: {
    id: string;
    status: string;
    completedAt?: number;
    startedAt?: number;
    itemsView: string;
    items: Item[];
  } | null;
  itemIndex: Map<string, number>;
  commandCalls: Map<string, string>;
  plan: Plan | null;
  pendingPlans: Map<string, Plan>;
  activeCommandId: string | null;
  userSequence: number;
  hasCompletedUserMessages: boolean;
  lastLegacyUserMessage: { id: string; text: string } | null;
  patchSequence: number;
  lastEventAt: string | null;
}

function contentText(content: unknown) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => part?.text || part?.input_text || part?.output_text || "")
    .filter(Boolean)
    .join("\n");
}

function rolloutPlan(turnId: string, payload: { plan?: unknown; explanation?: unknown }): Plan | null {
  if (!Array.isArray(payload.plan)) return null;
  const plan: Plan["plan"] = [];
  for (const item of payload.plan) {
    const status = item?.status === "in_progress" ? "inProgress" : item?.status;
    if (typeof item?.step !== "string" || !["pending", "inProgress", "completed"].includes(status))
      return null;
    plan.push({ step: item.step, status });
  }
  return { turnId, plan, explanation: typeof payload.explanation === "string" ? payload.explanation : null };
}

function quotedProperty(source: unknown, name: string): string {
  const match = String(source || "").match(new RegExp(`(?:^|[,\\s{])${name}\\s*:\\s*("(?:\\\\.|[^"\\\\])*")`));
  if (!match) return "";
  try {
    return JSON.parse(match[1]);
  } catch {
    return "";
  }
}

function commandFromToolInput(input: unknown) {
  if (!String(input || "").includes("tools.exec_command")) return "";
  return quotedProperty(input, "cmd");
}

function contentChangeDiff(change: RolloutChange) {
  if (!change || !["add", "delete"].includes(change.type ?? "") || typeof change.content !== "string") return "";
  const lines = change.content.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (!lines.length) return "";
  const count = lines.length;
  const added = change.type === "add";
  const header = added ? `@@ -0,0 +1,${count} @@` : `@@ -1,${count} +0,0 @@`;
  const prefix = added ? "+" : "-";
  return `${header}\n${lines.map((line) => prefix + line).join("\n")}\n`;
}

function outputDetails(raw: unknown) {
  const text = contentText(raw);
  const marker = text.lastIndexOf("\nOutput:\n");
  let output = marker >= 0 ? text.slice(marker + 9) : "";
  let exitCode = null;
  const lines = output.trimEnd().split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(line);
      if (typeof parsed.output === "string") output = parsed.output;
      if (Number.isInteger(parsed.exit_code)) exitCode = parsed.exit_code;
      break;
    } catch {
      /* The visible output can contain non-JSON lines. */
    }
  }
  const running = /Script running with (?:cell|session) ID/i.test(text);
  const failed = /Script (?:failed|error)/i.test(text) || (exitCode !== null && exitCode !== 0);
  return { output, exitCode, running, failed };
}

function messageItem(payload: Payload) {
  if (payload?.type !== "message" || payload.role !== "assistant") return null;
  const text = contentText(payload.content);
  if (!text) return null;
  return {
    id: payload.id || `host-message-${Date.now()}`,
    type: "agentMessage",
    text,
    phase: payload.phase || "final_answer",
  };
}

function reasoningItem(payload: Payload) {
  if (payload?.type !== "reasoning") return null;
  const summary = contentText(payload.summary);
  if (!summary) return null;
  return {
    id: payload.id || `host-reasoning-${Date.now()}`,
    type: "reasoning",
    summary: [summary],
    status: "completed",
  };
}

export function newState(): LiveState {
  return {
    active: false,
    turn: null,
    itemIndex: new Map(),
    commandCalls: new Map(),
    plan: null,
    pendingPlans: new Map(),
    activeCommandId: null,
    userSequence: 0,
    hasCompletedUserMessages: false,
    lastLegacyUserMessage: null,
    patchSequence: 0,
    lastEventAt: null,
  };
}

function upsertItem(state: LiveState, item: Item) {
  if (!state.turn || !item?.id) return;
  const index = state.itemIndex.get(item.id);
  if (index === undefined) {
    state.itemIndex.set(item.id, state.turn.items.length);
    state.turn.items.push(item);
  } else state.turn.items[index] = { ...state.turn.items[index], ...item };
}

function finishActiveCommand(state: LiveState, raw: unknown) {
  if (!state.turn || !state.activeCommandId) return;
  const index = state.itemIndex.get(state.activeCommandId);
  if (index === undefined) return;
  const current = state.turn.items[index];
  const details = outputDetails(raw);
  state.turn.items[index] = {
    ...current,
    status: details.running ? "inProgress" : details.failed ? "failed" : "completed",
    aggregatedOutput: details.output || current.aggregatedOutput || "",
    ...(details.exitCode === null ? {} : { exitCode: details.exitCode }),
  };
  if (!details.running) state.activeCommandId = null;
}

export function applyRolloutEvent(
  state: LiveState,
  event: { type?: string; timestamp?: string; payload?: Payload },
) {
  if (!event || typeof event !== "object") return state;
  if (typeof event.timestamp === "string") state.lastEventAt = event.timestamp;
  const payload = event.payload || {};
  if (event.type === "event_msg" && payload.type === "task_started" && payload.turn_id) {
    state.active = true;
    state.itemIndex.clear();
    state.commandCalls.clear();
    state.plan = null;
    state.pendingPlans.clear();
    state.activeCommandId = null;
    state.userSequence = 0;
    state.hasCompletedUserMessages = false;
    state.lastLegacyUserMessage = null;
    state.patchSequence = 0;
    state.turn = {
      id: payload.turn_id,
      status: "inProgress",
      itemsView: "full",
      items: [],
      ...(Number.isFinite(payload.started_at) ? { startedAt: payload.started_at } : {}),
    };
    return state;
  }
  if (!state.turn) return state;
  if (event.type === "event_msg" && payload.type === "plan_update") {
    if (!payload.turn_id || payload.turn_id === state.turn.id) {
      const plan = rolloutPlan(state.turn.id, payload);
      if (plan) state.plan = plan;
    }
    return state;
  }
  if (event.type === "event_msg" && payload.type === "task_complete" && payload.turn_id === state.turn.id) {
    state.active = false;
    state.turn.status = "completed";
    if (Number.isFinite(payload.completed_at)) state.turn.completedAt = payload.completed_at;
    for (const item of state.turn.items) if (item.status === "inProgress") item.status = "completed";
    state.activeCommandId = null;
    return state;
  }
  if (
    event.type === "event_msg" &&
    payload.type === "turn_aborted" &&
    state.active &&
    (!payload.turn_id || payload.turn_id === state.turn.id)
  ) {
    state.active = false;
    state.turn.status = "interrupted";
    if (Number.isFinite(payload.completed_at)) state.turn.completedAt = payload.completed_at;
    for (const item of state.turn.items) if (item.status === "inProgress") item.status = "interrupted";
    state.activeCommandId = null;
    return state;
  }
  if (
    event.type === "event_msg" &&
    payload.type === "item_completed" &&
    payload.turn_id === state.turn.id &&
    payload.item?.type === "UserMessage" &&
    payload.item.id
  ) {
    const { id, content } = payload.item;
    const item = { id, type: "userMessage", content, status: "completed" };
    const legacy = state.lastLegacyUserMessage;
    state.hasCompletedUserMessages = true;
    state.lastLegacyUserMessage = null;
    if (
      legacy &&
      !state.itemIndex.has(id) &&
      state.turn.items.at(-1)?.id === legacy.id &&
      contentText(content).trim() === legacy.text
    ) {
      const index = state.itemIndex.get(legacy.id)!;
      state.itemIndex.delete(legacy.id);
      state.itemIndex.set(id, index);
      state.turn.items[index] = { ...item, legacyId: legacy.id };
    } else {
      upsertItem(state, item);
    }
    return state;
  }
  if (event.type === "event_msg" && payload.type === "user_message" && !state.hasCompletedUserMessages) {
    state.userSequence += 1;
    const text = String(payload.message || "").trim();
    // thread/read already owns the opening prompt; rollout is needed for later CLI steering messages.
    if (state.userSequence > 1 && text) {
      const id = `host-user-${state.turn.id}-${state.userSequence}`;
      upsertItem(state, {
        id,
        type: "userMessage",
        content: [{ type: "text", text }],
        status: "completed",
      });
      state.lastLegacyUserMessage = { id, text };
    }
    return state;
  }
  if (event.type === "event_msg" && payload.type === "patch_apply_end") {
    if (payload.turn_id && payload.turn_id !== state.turn.id) return state;
    const changes = Object.entries(payload.changes || {}).map(([path, change]) => ({
      path,
      kind: { type: change?.type || "update", move_path: change?.move_path || null },
      diff: change?.unified_diff || contentChangeDiff(change),
    }));
    if (changes.length) {
      state.patchSequence += 1;
      upsertItem(state, {
        id: `host-patch-${state.turn.id}-${state.patchSequence}`,
        type: "fileChange",
        status: payload.success === false ? "failed" : payload.status || "completed",
        changes,
        aggregatedOutput: payload.stderr || payload.stdout || "",
      });
    }
    return state;
  }
  if (event.type !== "response_item") return state;
  if (payload.type === "function_call" && payload.name === "update_plan" && payload.call_id && payload.arguments) {
    const plan = rolloutPlan(state.turn.id, JSON.parse(payload.arguments));
    if (plan) state.pendingPlans.set(payload.call_id, plan);
    return state;
  }
  if (payload.type === "function_call_output" && payload.call_id) {
    const plan = state.pendingPlans.get(payload.call_id);
    if (plan) {
      state.pendingPlans.delete(payload.call_id);
      const output = payload.output;
      const result = typeof output === "object" && output && "body" in output ? output.body : output;
      if (contentText(result).trim() === "Plan updated") state.plan = plan;
      return state;
    }
  }
  const message = messageItem(payload);
  if (message) {
    upsertItem(state, message);
    return state;
  }
  const reasoning = reasoningItem(payload);
  if (reasoning) {
    upsertItem(state, reasoning);
    return state;
  }
  if (payload.type === "custom_tool_call") {
    const command = commandFromToolInput(payload.input);
    if (command) {
      const id = payload.id || payload.call_id;
      if (!id) return state;
      upsertItem(state, { id, type: "commandExecution", command, status: "inProgress", aggregatedOutput: "" });
      if (payload.call_id) state.commandCalls.set(payload.call_id, id);
      state.activeCommandId = id;
    }
    return state;
  }
  if (payload.type === "custom_tool_call_output") {
    const commandId = payload.call_id && state.commandCalls.get(payload.call_id);
    if (commandId) state.activeCommandId = commandId;
    finishActiveCommand(state, payload.output);
    return state;
  }
  if (payload.type === "function_call_output") finishActiveCommand(state, payload.output);
  return state;
}

export function parseRollout(text: string) {
  const state = newState();
  for (const line of String(text || "").split("\n")) {
    if (!line.trim()) continue;
    try {
      applyRolloutEvent(state, JSON.parse(line));
    } catch {
      /* A partially-written final line is retried on the next read. */
    }
  }
  return state;
}
