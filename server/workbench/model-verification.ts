import type { Rpc, VerificationOutcome } from "./types";
import { isModelId } from "./model-catalog";
import { isRecord } from "../../shared/contracts";

const modelTimeoutMs = 45_000;

type Verification = { threadId: string; finish: (result: VerificationOutcome) => void };

export function verificationFailure(error: { message?: string; codexErrorInfo?: unknown } | undefined): VerificationOutcome {
  const info = error?.codexErrorInfo;
  const message = typeof error?.message === "string" ? error.message : "";
  if (/timed.?out|timeout/i.test(JSON.stringify(info ?? "") + message)) return { state: "timeout" };
  const details = info && typeof info === "object" ? Object.values(info) : [];
  const structuredStatus = details.find(detail => Number.isInteger(detail?.httpStatusCode))?.httpStatusCode;
  const httpStatus = structuredStatus ?? Number(/\b(?:HTTP(?:\/\d(?:\.\d)?)?|unexpected status)\s+(\d{3})\b/i.exec(message)?.[1]);
  const result: VerificationOutcome = { state: "failed" };
  if (Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599) result.httpStatus = httpStatus;
  // App Server can replace the HTTP response with a typed Codex error. Never
  // publish the provider's message or infer an HTTP status that wasn't supplied.
  if (result.httpStatus === undefined || result.httpStatus === 429) {
    const code = typeof info === "string" ? info : isRecord(info) ? Object.keys(info)[0] : "";
    const infoText = JSON.stringify(info ?? "");
    if (code === "usageLimitExceeded" || code === "insufficient_quota" ||
        /\b(?:insufficient_quota|quota exceeded|out of credits)\b/i.test(message + " " + infoText))
      result.reason = "quota";
    else if (code === "rateLimitExceeded" || code === "rate_limit_exceeded" ||
             /\brate[ _-]limit(?:[ _-]exceeded| reached)\b/i.test(message + " " + infoText))
      result.reason = "rate_limit";
  }
  return result;
}

export function createVerificationProbe(rpc: Rpc, verificationDirectory: string) {
  let verification: Verification | null = null;
  const probeThreads = new Set<string>();

  async function run(options: Record<string, unknown> | null, isCurrent: () => boolean): Promise<VerificationOutcome> {
    const { thread, model } = await rpc("thread/start", {
      cwd: verificationDirectory, ephemeral: true, approvalPolicy: "never", sandbox: "read-only",
      ...options,
    });
    const modelId = isModelId(model) ? model : undefined;
    const threadId = thread.id as string;
    probeThreads.add(threadId);
    if (probeThreads.size > 20) probeThreads.delete(probeThreads.values().next().value!);
    if (!isCurrent()) return { state: "failed" };
    return new Promise<VerificationOutcome>((resolve) => {
      let turnId: string | undefined;
      let timedOut = false;
      const interrupt = () => {
        if (turnId) void rpc("turn/interrupt", { threadId, turnId }).catch(() => {});
      };
      const finish = (outcome: VerificationOutcome) => {
        clearTimeout(timer);
        if (verification?.threadId === threadId) verification = null;
        timedOut = outcome.state === "timeout";
        if (timedOut) interrupt();
        resolve({ ...outcome, modelId });
      };
      const timer = setTimeout(() => finish({ state: "timeout" }), modelTimeoutMs);
      verification = { threadId, finish };
      void rpc("turn/start", {
        threadId,
        input: [{ type: "text", text: "Reply with OK to verify this connection. Do not inspect files or use tools." }],
      }).then(({ turn }) => {
        if (typeof turn?.id === "string") turnId = turn.id;
        if (timedOut) interrupt();
      }).catch((error) => {
        if (verification?.threadId === threadId) finish(verificationFailure(error));
      });
    });
  }

  function cancel() {
    verification?.finish({ state: "failed" });
  }

  function onNotification(method: string, params: unknown = {}) {
    const data = isRecord(params) ? params : {};
    const threadId = data.threadId ?? (isRecord(data.thread) ? data.thread.id : undefined);
    if (verification && verification.threadId === threadId && method === "turn/completed") {
      const turn = isRecord(data.turn) ? data.turn : {};
      verification.finish(turn.status === "completed" ? { state: "ready" } : verificationFailure(isRecord(turn.error) ? turn.error : undefined));
    }
    return typeof threadId === "string" && probeThreads.has(threadId);
  }

  return { run, cancel, onNotification };
}
