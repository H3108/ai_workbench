import { WorkbenchError } from "./error";
export { WorkbenchError } from "./error";
import { customApiConnection, isModelId, type ApiConnection } from "./model-catalog";
import { createGatewayService, gatewayPrefix } from "./gateway";
import { createVerificationProbe, verificationFailure } from "./model-verification";
import { deviceLoginFailure, type DeviceAuthCheck } from "./device-login";
import type { Rpc, VerificationDetails, VerificationOutcome } from "./types";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { hostname } from "node:os";
import { isRecord } from "../../shared/contracts";

const loginTimeoutMs = 15 * 60_000;

type Login = { id: string; url: string; code: string; expiresAt: number };
type ModelState = "unchecked" | "checking" | "ready" | "timeout" | "failed";

export function createWorkbench({ rpc, connected, projectDir, verificationDirectory = dirname(projectDir), sshTarget, sshPort, build, gatewayFile, checkDeviceAuth = fetch }: {
  rpc: Rpc;
  connected: () => boolean;
  projectDir: string;
  verificationDirectory?: string;
  sshTarget: string;
  sshPort: number;
  build?: import("../../shared/operations").WorkbenchStatus["build"];
  gatewayFile?: string;
  checkDeviceAuth?: DeviceAuthCheck;
}) {
  let login: Login | null = null;
  let loginError = "";
  let startingLogin: Promise<void> | null = null;
  let savingApiKey = false;
  let model: ModelState = "unchecked";
  let verificationDetails: VerificationDetails | null = null;
  let checking: { revision: number; promise: Promise<void> } | null = null;
  let nextAutomaticCheck = 0;
  let automaticCheckFailures = 0;
  let needsAccount = false;
  let verifiedAccount: "chatgpt" | "apiKey" | "customApi" | undefined;
  let authRevision = 0;
  const loginCompletions = new Map<string, boolean>();
  const gateways = createGatewayService(rpc, gatewayFile, resetConnection);
  const probe = createVerificationProbe(rpc, verificationDirectory);

  if (projectDir) mkdirSync(projectDir, { recursive: true });
  restoreGatewayVerification();

  function repositoryReady() {
    return Boolean(projectDir && existsSync(join(projectDir, ".git", "HEAD")));
  }

  async function readAccount() {
    if (!connected()) return null;
    const revision = authRevision;
    try {
      const result = await rpc("account/read", { refreshToken: false });
      if (revision !== authRevision || !connected()) return null;
      const type = result?.account?.type;
      const account = type === "chatgpt" || type === "apiKey" ? type : "signed-out";
      if (!gateways.current) {
        if (verifiedAccount && verifiedAccount !== account) resetConnection();
        needsAccount = account === "signed-out";
      }
      return account;
    } catch {
      return null;
    }
  }

  function restoreGatewayVerification() {
    const gateway = gateways.current;
    const saved = gateway?.verification;
    if (!saved || saved.model !== gateway?.model || !["ready", "timeout", "failed"].includes(saved.state)) return;
    if (!Number.isFinite(Date.parse(saved.details?.finishedAt)) || !Number.isFinite(saved.details?.durationMs)) return;
    model = saved.state;
    verificationDetails = saved.details;
  }

  async function status():Promise<import("../../shared/operations").WorkbenchStatus> {
    const account = gateways.current ? "customApi" : await readAccount();
    const authorized = account === "chatgpt" || account === "apiKey" || account === "customApi";
    if (account === "chatgpt") login = null;
    if (login && login.expiresAt <= Date.now()) {
      const expired = login;
      login = null;
      loginError = "设备码已过期。请重新获取。";
      void rpc("account/login/cancel", { loginId: expired.id }).catch(() => {});
    }
    const gateway = gateways.current;
    return {
      appServer: connected(),
      runtime: { hostname: hostname(), platform: process.platform },
      ...(build && { build }),
      account,
      model: authorized ? model : "unchecked",
      verification: authorized ? verificationDetails : null,
      login: login && { url: login.url, code: login.code },
      loginError: account === "chatgpt" ? "" : loginError,
      gateway: gateway && { baseUrl: gateway.baseUrl, model: gateway.model, extraModels: gateway.extraModels ?? [] },
      project: projectDir ? { name: basename(projectDir), directory: projectDir, ready: repositoryReady() } : null,
      desktop: sshTarget ? { target: sshTarget, port: sshPort, project: projectDir } : null,
    };
  }

  async function codexEntryRedirect() {
    if (!connected() || model === "failed" || model === "timeout") return "/diagnostics";
    if (model !== "ready" || savingApiKey) return "/setup";
    const revision = authRevision;
    const account = gateways.current ? "customApi" : await readAccount();
    if (!connected()) return "/diagnostics";
    const authorized = account === "chatgpt" || account === "apiKey" || account === "customApi";
    return authorized && revision === authRevision && model === "ready" && !savingApiKey ? null : "/setup";
  }

  function requireCodex() {
    if (!connected()) throw new WorkbenchError("Codex 服务尚未就绪。请稍后重试。", 503);
  }

  async function startLogin() {
    requireCodex();
    const account = await readAccount();
    if (savingApiKey) throw new WorkbenchError("正在保存 API Key。请稍后重试。");
    if (startingLogin) return startingLogin;
    if (gateways.current && checking) throw new WorkbenchError("正在验证模型连接。请等待验证结束。");
    if (account === "chatgpt" && !gateways.current) return;
    if (login && login.expiresAt > Date.now()) return;
    loginError = "";
    startingLogin = (async () => {
      try {
        if (account === "chatgpt") {
          await gateways.setGateway(null);
          return;
        }
        const result = await rpc("account/login/start", { type: "chatgptDeviceCode" });
        const url = new URL(result.verificationUrl);
        const trustedHost = url.hostname === "chatgpt.com" || url.hostname.endsWith(".openai.com");
        if (url.protocol !== "https:" || !trustedHost || url.username || url.password
          || result.type !== "chatgptDeviceCode" || typeof result.loginId !== "string"
          || typeof result.userCode !== "string") throw new Error("Invalid device-code response");
        if (gateways.current) await gateways.setGateway(null);
        const completion = loginCompletions.get(result.loginId);
        if (completion === undefined) {
          login = { id: result.loginId, url: url.href, code: result.userCode, expiresAt: Date.now() + loginTimeoutMs };
        } else if (!completion) {
          loginError = "ChatGPT 授权未完成。请重新获取设备码。";
        }
      } catch (error) {
        const failure = await deviceLoginFailure(error, checkDeviceAuth);
        loginError = failure.message;
        throw failure;
      } finally {
        startingLogin = null;
        loginCompletions.clear();
      }
    })();
    return startingLogin;
  }

  async function cancelLogin() {
    await startingLogin;
    if (!login) return;
    const current = login;
    try {
      await rpc("account/login/cancel", { loginId: current.id });
    } catch {
      throw new WorkbenchError("暂时无法取消授权。请重试。", 502);
    }
    if (login === current) login = null;
    loginError = "";
  }

  async function loginWithApiKey(value: unknown) {
    const apiKey = typeof value === "string" ? value.trim() : "";
    if (!/^[\x21-\x7e]{1,1024}$/.test(apiKey)) {
      throw new WorkbenchError("请输入有效的 OpenAI API Key。", 400);
    }
    requireCodex();
    if (savingApiKey || checking) throw new WorkbenchError("正在处理连接配置。请稍后重试。");
    savingApiKey = true;
    try {
      await cancelLogin();
      const result = await rpc("account/login/start", { type: "apiKey", apiKey });
      if (result?.type !== "apiKey") throw new Error("Unexpected API key login response");
      if (gateways.current) await gateways.setGateway(null);
      else resetConnection();
      loginError = "";
    } catch (error) {
      if (error instanceof WorkbenchError) throw error;
      throw new WorkbenchError("Codex 未能保存 API Key。请检查 API Key 后重试。", 502);
    } finally {
      savingApiKey = false;
    }
  }

  async function saveCustomApi(payload: (ApiConnection & { model?: unknown; extraModels?: unknown }) | null) {
    const gateway = gateways.current;
    const { baseUrl, apiKey } = customApiConnection(payload, gateway);
    const model = typeof payload?.model === "string" ? payload.model.trim() : "";
    if (!isModelId(model)) {
      throw new WorkbenchError("请输入有效的默认模型 ID。", 400);
    }
    const sameConnection = gateway?.baseUrl === baseUrl && gateway.apiKey === apiKey ? gateway : null;
    const storedModels = sameConnection?.extraModels ?? [];
    const extraModels = payload?.extraModels ?? storedModels;
    if (!Array.isArray(extraModels) || !extraModels.every(isModelId)) {
      throw new WorkbenchError("请检查附加模型 ID，每行填写一个有效的模型 ID。", 400);
    }
    const models = [...new Set(extraModels.map(id => id.trim()).filter(id => id && id !== model))];
    if (savingApiKey || checking) throw new WorkbenchError("正在处理连接配置。请稍后重试。");
    requireCodex();
    savingApiKey = true;
    try {
      await cancelLogin();
      if (sameConnection?.model === model && JSON.stringify(storedModels) === JSON.stringify(models)) return;
      const id = sameConnection?.id ?? gatewayPrefix + randomUUID().replaceAll("-", "");
      await gateways.setGateway({
        id, baseUrl, model, apiKey, extraModels: models,
        verification: sameConnection?.model === model ? sameConnection.verification : undefined,
      });
      loginError = "";
    } catch (error) {
      if (error instanceof WorkbenchError) throw error;
      throw new WorkbenchError("无法保存第三方 API 配置。请重试。", 500);
    } finally {
      savingApiKey = false;
    }
  }

  function verifyModel(): Promise<void> {
    if (checking) {
      if (checking.revision === authRevision) return checking.promise;
      return checking.promise.then(verifyModel, verifyModel);
    }
    const revision = authRevision;
    const promise: Promise<void> = checkModel(revision).finally(() => {
      checking = null;
    });
    checking = { revision, promise };
    return promise;
  }

  async function checkModel(revision: number) {
    requireCodex();
    const account = gateways.current ? "customApi" : await readAccount();
    if (revision !== authRevision || !connected()) throw new WorkbenchError("模型连接已变化，请重试。");
    if (account !== "chatgpt" && account !== "apiKey" && account !== "customApi") {
      needsAccount = account === "signed-out";
      throw new WorkbenchError("请先选择连接方式并完成配置。");
    }
    if (savingApiKey || startingLogin) throw new WorkbenchError("正在处理连接配置。请稍后重试。");
    needsAccount = false;
    verifiedAccount = account;
    model = "checking";
    verificationDetails = null;
    const startedAt = performance.now();
    let result: VerificationOutcome = { state: "failed" };
    try {
      result = await probe.run(gateways.gatewayOptions(), () => revision === authRevision && connected());
    } catch (error) {
      result = verificationFailure(error instanceof Error ? error : undefined);
    } finally {
      if (revision === authRevision) {
        model = result.state;
        if (model === "ready") automaticCheckFailures = 0;
        verificationDetails = {
          finishedAt: new Date().toISOString(),
          durationMs: Math.round(performance.now() - startedAt),
          httpStatus: result.httpStatus,
          reason: result.reason,
          modelId: result.modelId ?? gateways.current?.model,
        };
        if (gateways.current) await gateways.saveVerification(result, verificationDetails);
      }
    }
  }

  function verifyForSchedule() {
    if (automaticCheckFailures >= 3 || !connected() || checking || savingApiKey || needsAccount || model === "ready" ||
        Date.now() < nextAutomaticCheck) return;
    const status = verificationDetails?.httpStatus;
    if (status && status >= 400 && status < 500 && ![408, 429].includes(status)) return;

    const revision = authRevision;
    function retryAfterDelay() {
      if (revision !== authRevision) return;
      if (model === "ready") {
        automaticCheckFailures = 0;
        nextAutomaticCheck = 0;
        return;
      }
      nextAutomaticCheck = Date.now() + Math.min(300_000, 30_000 * 2 ** Math.min(automaticCheckFailures++, 4));
    }
    void verifyModel().then(retryAfterDelay, retryAfterDelay);
  }

  function modelReadiness() {
    if (!connected()) return "disconnected";
    if (needsAccount) return "needs-account";
    if (savingApiKey) return "unchecked";
    return checking?.revision === authRevision ? "checking" : model;
  }

  function resetConnection() {
    authRevision += 1;
    model = "unchecked";
    verificationDetails = null;
    verifiedAccount = undefined;
    nextAutomaticCheck = 0;
    automaticCheckFailures = 0;
    needsAccount = false;
    probe.cancel();
  }

  function disconnected() {
    resetConnection();
    restoreGatewayVerification();
    if (login) loginError = "Codex 服务已重启。请重新获取设备码。";
    login = null;
  }

  function onNotification(method: string, params: unknown = {}) {
    const data = isRecord(params) ? params : {};
    if (method === "account/updated" && !gateways.current) resetConnection();
    if (method === "account/login/completed") {
      if (login && login.id === data.loginId) {
        login = null;
        loginError = data.success ? "" : "ChatGPT 授权未完成。请重新获取设备码。";
      } else if (startingLogin && typeof data.loginId === "string") {
        loginCompletions.set(data.loginId, data.success === true);
      }
    }
    return probe.onNotification(method, params);
  }

  return {
    status, startLogin, cancelLogin, loginWithApiKey, listCustomApiModels: gateways.listCustomApiModels, saveCustomApi, verifyModel, onNotification,
    disconnected, repositoryReady, gatewayOptions: gateways.gatewayOptions, gatewayModel: gateways.gatewayModel,
    gatewayModels: gateways.gatewayModels, codexEntryRedirect,
    modelReadiness, modelVerifiedAt: () => verificationDetails?.finishedAt ?? null, verifyForSchedule,
    isGatewayProvider: (id: string) => id.startsWith(gatewayPrefix),
  };
}
