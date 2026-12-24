import { isRecord, type RpcId, type RpcReply } from "./contracts";

export const THREAD_ACTIVE_WRITER = "thread_active_writer";
export const THREAD_NOT_FOUND = "thread_not_found";
export const NO_ACTIVE_TURN = "no_active_turn";

export function bridgeErrorMessage(value: unknown, fallback = "Codex request failed") {
  if (value instanceof Error && value.message) return value.message;
  if (typeof value === "string" && value.trim()) return value.trim();
  if (isRecord(value) && typeof value.message === "string" && value.message.trim()) return value.message.trim();
  return fallback;
}

export function bridgeErrorCode(value: unknown) {
  if (isRecord(value) && typeof value.code === "string" && value.code && value.code !== "codex_error")
    return value.code;
  const message = bridgeErrorMessage(value, "");
  if (/thread-store conflict|already has an active writer/i.test(message)) return THREAD_ACTIVE_WRITER;
  if (/\bno active turn\b/i.test(message)) return NO_ACTIVE_TURN;
  if (/\bthread(?:\s+[0-9a-f-]+)?\s+(?:was\s+)?not found\b/i.test(message)) return THREAD_NOT_FOUND;
  return "codex_error";
}

export function createBridgeError(value: unknown, code = "") {
  return Object.assign(new Error(bridgeErrorMessage(value)), { code: code || bridgeErrorCode(value) });
}

export function rpcErrorPayload(id: RpcId | undefined, value: unknown): Extract<RpcReply, { type: "rpc/error" }> {
  return {
    type: "rpc/error",
    id,
    error: bridgeErrorMessage(value),
    code: bridgeErrorCode(value),
  };
}

export function threadInputErrorMessage(value: unknown) {
  const code = bridgeErrorCode(value);
  if (code === THREAD_ACTIVE_WRITER)
    return "Codex is still using this conversation. Wait for the current run to finish, then try again.";
  if (code === THREAD_NOT_FOUND) return "This task could not be found. Refresh the task list and try again.";
  if (code === NO_ACTIVE_TURN) return "The previous turn already finished. Try sending again.";
  return bridgeErrorMessage(value);
}
