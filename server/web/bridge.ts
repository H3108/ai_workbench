import {
  parseBrowserMessage,
  type ApprovalResponse,
  type BridgeMessage,
  type Params,
} from "../../shared/contracts";
import { rpcErrorPayload } from "../../shared/bridge-errors";

// Both transports use the same envelope, method validation and approval registry.
export function createBridge(
  execute: (method: string, params: Params) => Promise<unknown>,
  respond: (message: ApprovalResponse) => void,
) {
  return async function dispatch(raw: unknown): Promise<BridgeMessage> {
    const message = parseBrowserMessage(raw);
    if (message.type === "ping") return { type: "pong" };
    if (message.type !== "rpc") {
      respond(message);
      return { type: "ack" };
    }
    try {
      const result = await execute(message.method, message.params);
      return { type: "rpc/result", id: message.id, result };
    } catch (error) {
      return rpcErrorPayload(message.id, error);
    }
  };
}
