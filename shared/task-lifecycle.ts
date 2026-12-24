export type TaskStatus =
  "queued" | "running" | "approval" | "cancelling" | "completed" | "failed" | "cancelled" | "interrupted";
export type TurnOutcome = "completed" | "failed" | "cancelled" | "interrupted";

const allowed: Record<TaskStatus, readonly TaskStatus[]> = {
  queued: ["running", "cancelled"],
  running: ["approval", "cancelling", "completed", "failed", "cancelled", "interrupted"],
  approval: ["running", "cancelling", "completed", "failed", "cancelled", "interrupted"],
  cancelling: ["running", "approval", "completed", "failed", "cancelled", "interrupted"],
  completed: [],
  failed: [],
  cancelled: [],
  interrupted: [],
};

export function canTransition(from: TaskStatus, to: TaskStatus) {
  return allowed[from].includes(to);
}

export function transitionStatus(from: TaskStatus, to: TaskStatus): TaskStatus | null {
  return from === to || canTransition(from, to) ? to : null;
}

export function isExecuting(status: TaskStatus) {
  return status === "running" || status === "approval" || status === "cancelling";
}

// "interrupted" on the wire is an acknowledged stop. Loss of the agent is a separate outcome.
export function turnStatus(status: unknown): "running" | TurnOutcome {
  switch (status) {
    case "inProgress":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
    case "cancelled":
    case "canceled":
      return "cancelled";
    default:
      return "interrupted";
  }
}

export function matchesTurn(expected: string | null | undefined, incoming: unknown) {
  return !expected || incoming == null || expected === incoming;
}

export const browserApprovalMethods = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
]);

export const approvalMethods = new Set([
  ...browserApprovalMethods,
  'item/tool/call',
  "item/tool/requestUserInput",
  "mcpServer/elicitation/request",
]);
