// Only wire data belongs here. This module is bundled for both browser and Bun.
export const bridgePaths = {
  approvals: "/api/tasks/approvals",
  ws: "/ws",
  events: "/api/events",
  rpc: "/api/rpc",
  respond: "/api/codex/respond",
  config: "/api/config",
} as const;

export interface ImConversation {
  id: number;
  platform: "feishu" | "dingtalk";
  cwd: string | null;
  projectless: boolean;
  threadId: string | null;
  prompt: string;
  turnCount: number;
  turns: { id: number; turn: number; prompt: string; status: string; result: string; createdAt: number }[];
}

export interface WorkspaceProject {
  id: string;
  name: string;
  cwd: string;
  roots: string[];
}

export interface WorkspaceConfig {
  home: string;
  defaultCwd: string;
  reviewRoot: string;
  projectless: boolean;
  fixedProject: boolean;
  projectRoots: string[];
  projectLocations: { path: string; kind: "source" | "home" | "managed" | "folder" }[];
  conditionalThreadSnapshots?: boolean;
  conditionalThreadLists?: boolean;
  agentRuntime?: { browser: boolean; computer: boolean };
  codexProtocol?: { userAgent?: string; platformFamily?: string; platformOs?: string; dynamicTools?: boolean };
}

export type RpcId = string | number;
export type Params = Record<string, unknown>;
// Common subset of the agent wire format. Other item fields vary by CLI version.
export interface TaskTurn extends Params {
  id: string;
  status?: string;
  items?: Params[];
}

export function isTaskTurn(value: unknown): value is TaskTurn {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    (value.status === undefined || typeof value.status === "string") &&
    (value.items === undefined || (Array.isArray(value.items) && value.items.every(isRecord)))
  );
}

export type RpcRequest = { type: "rpc"; id?: RpcId; method: string; params: Params };
export type ApprovalResponse =
  | { type: "codex/response"; requestId: number; result: unknown }
  | { type: "codex/error"; requestId: number; error: unknown };
export type BrowserMessage = RpcRequest | ApprovalResponse | { type: "ping" };
export type RpcReply =
  | { type: "rpc/result"; id?: RpcId; result: unknown }
  | { type: "rpc/error"; id?: RpcId; error: string; code?: string };
export type AgentEvent = { id?: number; method: string; params?: Params };
export type PendingApproval = AgentEvent & { id: number };
export interface ApprovalSnapshot {
  approvals: PendingApproval[];
}

export type BridgeEvent =
  | {
      type: "bridge/status";
      status: "connected" | "connecting" | "disconnected";
      info?: unknown;
      code?: number | null;
      signal?: string | null;
    }
  | { type: "codex/notification" | "codex/request"; payload: AgentEvent };
export type BridgeMessage = (RpcReply | BridgeEvent | { type: "ack"; id?: RpcId } | { type: "pong" }) & { eventCursor?: string };

export function isRecord(value: unknown): value is Params {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseBrowserMessage(raw: unknown): BrowserMessage {
  if (!isRecord(raw)) throw new Error("Unsupported browser bridge message");
  if (raw.type === "ping") return { type: "ping" };
  if (raw.type === "rpc") {
    if (typeof raw.method !== "string" || (raw.params != null && !isRecord(raw.params))) {
      throw new Error("Invalid RPC request");
    }
    const id = raw.id;
    if (id !== undefined && typeof id !== "number" && typeof id !== "string") throw new Error("Invalid RPC id");
    return { type: "rpc", id, method: raw.method, params: raw.params ?? {} };
  }
  if (raw.type === "codex/error" || raw.type === "codex/response") {
    const requestId = raw.requestId;
    if (typeof requestId !== "number" || !Number.isSafeInteger(requestId))
      throw new Error("Invalid Codex request id");
    return raw.type === "codex/error"
      ? { type: raw.type, requestId, error: raw.error }
      : { type: raw.type, requestId, result: raw.result };
  }
  throw new Error("Unsupported browser bridge message");
}
