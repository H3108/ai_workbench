import { canTransition, transitionStatus, turnStatus, matchesTurn } from "../../shared/task-lifecycle";
import { expect, test } from "bun:test";
import { parseBrowserMessage } from "../../shared/contracts";

test("bridge accepts string and numeric ids and normalizes absent params", () => {
  for (const id of [0, "one"]) {
    const raw = { type: "rpc" as const, id, method: "thread/list" };
    expect(parseBrowserMessage(raw)).toEqual({ ...raw, params: {} });
  }
  expect(parseBrowserMessage({ type: "codex/response", requestId: 3, result: null })).toMatchObject({
    result: null,
  });
  expect(() => parseBrowserMessage({ type: "codex/error", requestId: "3" })).toThrow();
  expect(() => parseBrowserMessage({ type: "rpc", method: "turn/start", params: [] })).toThrow();
});

test("terminal tasks stay terminal, while cancelling allows a racing completion", () => {
  expect(canTransition("approval", "cancelling")).toBe(true);
  expect(canTransition("cancelling", "completed")).toBe(true);
  expect(transitionStatus("completed", "running")).toBeNull();
  expect(transitionStatus("approval", "approval")).toBe("approval");
  for (const status of ["completed", "failed", "cancelled", "interrupted"] as const)
    expect(canTransition(status, "running")).toBe(false);
  expect(turnStatus("interrupted")).toBe("cancelled");
  expect(turnStatus(undefined)).toBe("interrupted");
  expect(matchesTurn("new", "old")).toBe(false);
});
