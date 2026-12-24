import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { logFailure } from "../diagnostics";
import { WorkbenchError } from "./error";
import {
  customApiConnection, isModelId, modelReasoning, requestCustomApiModels,
  type ApiConnection, type Gateway, type GatewayCatalogModel,
} from "./model-catalog";
import type { Rpc, VerificationDetails, VerificationOutcome } from "./types";

type StoredGateway = Gateway & {
  verification?: { model: string; state: VerificationOutcome["state"]; details: VerificationDetails };
};

export const gatewayPrefix = "workbench_gateway_";

export function createGatewayService(rpc: Rpc, gatewayFile: string | undefined, onConnectionChanged: () => void, now = Date.now) {
  let gateway: StoredGateway | null = null;
  if (gatewayFile && existsSync(gatewayFile)) gateway = JSON.parse(readFileSync(gatewayFile, "utf8"));
  let gatewayCatalog: {
    id: string;
    expiresAt: number;
    models?: GatewayCatalogModel[];
    nativeModels?: Map<string, Omit<GatewayCatalogModel, "id">>;
    refreshing?: Promise<void>;
  } | null = null;

  async function writeGateway(value: StoredGateway | null) {
    if (gatewayFile) {
      const staging = gatewayFile + "." + randomUUID() + ".tmp";
      try {
        await writeFile(staging, JSON.stringify(value), { mode: 0o600, flag: "wx" });
        await rename(staging, gatewayFile);
      } finally {
        await rm(staging, { force: true });
      }
    }
  }

  async function setGateway(value: StoredGateway | null) {
    await writeGateway(value);
    const connectionChanged = gateway?.id !== value?.id;
    const defaultChanged = gateway?.model !== value?.model;
    gateway = value;
    if (connectionChanged) gatewayCatalog = null;
    if (connectionChanged || defaultChanged) onConnectionChanged();
  }

  function gatewayOptions(selected?: unknown) {
    if (!gateway) return null;
    return {
      model: gatewayModel(selected)!.model,
      modelProvider: gateway.id,
      config: {
        [`model_providers.${gateway.id}`]: {
          name: "Workbench Responses Gateway",
          base_url: gateway.baseUrl,
          wire_api: "responses",
          experimental_bearer_token: gateway.apiKey,
          requires_openai_auth: false,
        },
      },
    };
  }

  function gatewayModel(selected?: unknown) {
    if (!gateway) return null;
    const model = selected == null || selected === "" ? gateway.model : selected;
    if (!isModelId(model)) throw new WorkbenchError("请输入有效的模型 ID。", 400);
    return { id: gateway.id, model };
  }

  async function gatewayModels() {
    const connection = gateway;
    if (!connection) return null;
    if (gatewayCatalog?.id !== connection.id) gatewayCatalog = { id: connection.id, expiresAt: 0 };
    const catalog = gatewayCatalog;
    if (!catalog.refreshing && catalog.expiresAt <= now()) {
      catalog.refreshing = Promise.all([
        discoverCustomApiModels(connection, 3000).then(result => { catalog.models = result.models; }, error => {
          // Preserve previously discovered models on transient provider failures.
          if (error instanceof WorkbenchError && error.status === 422) catalog.models = [];
        }),
        rpc("model/list", { limit: 200, includeHidden: true }).then(result => {
          const models = new Map<string, Omit<GatewayCatalogModel, "id">>();
          if (Array.isArray(result?.data)) {
            for (const entry of result.data) {
              if (isModelId(entry?.model)) models.set(entry.model, modelReasoning(entry));
            }
          }
          catalog.nativeModels = models;
        }, () => {}),
      ]).then(() => {
        catalog.expiresAt = now() + 60_000;
      }).finally(() => { catalog.refreshing = undefined; });
    }
    if (catalog.models === undefined || catalog.nativeModels === undefined) await catalog.refreshing;
    if (gateway?.id !== connection.id) throw new WorkbenchError("模型连接已更改。请刷新页面后继续。");
    const byId = new Map((catalog.models ?? []).map(model => [model.id, model]));
    const ids = new Set([gateway.model, ...(gateway.extraModels ?? []), ...byId.keys()]);
    const models = [...ids].map(id => {
      const discoveredModel = byId.get(id);
      if (discoveredModel?.supportedReasoningEfforts) return discoveredModel;
      return { id, ...catalog.nativeModels?.get(id) };
    });
    return { model: gateway.model, models };
  }

  async function discoverCustomApiModels(payload: ApiConnection | null, timeoutMs = 10_000) {
    const { baseUrl, apiKey } = customApiConnection(payload, gateway);
    try {
      const signal = AbortSignal.timeout(timeoutMs);
      const models = await requestCustomApiModels(baseUrl, apiKey, signal);
      if (Array.isArray(models)) return { baseUrl, models };
      let authError = models;
      if (baseUrl === new URL(baseUrl).origin) {
        const versionedUrl = baseUrl + "/v1";
        const versionedModels = await requestCustomApiModels(versionedUrl, apiKey, signal);
        if (Array.isArray(versionedModels)) return { baseUrl: versionedUrl, models: versionedModels };
        authError = versionedModels ?? authError;
      }
      if (authError?.status === 401) {
        const message = authError.invalidKey
          ? "服务商判定令牌无效（HTTP 401）。请在该服务商控制台核对令牌状态，并重新复制有效的 API Key。"
          : "服务商未通过模型列表的身份验证（HTTP 401）。请核对 Base URL 和 API Key。";
        throw new WorkbenchError(message, 422);
      }
      if (authError?.status === 403) {
        throw new WorkbenchError("服务商拒绝访问模型列表（HTTP 403）。请检查 API Key 的模型列表权限。", 422);
      }
      return { baseUrl, models: [] };
    } catch (error) {
      if (error instanceof WorkbenchError) throw error;
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new WorkbenchError("读取模型列表超时。请重试。", 504);
      }
      throw new WorkbenchError("无法读取模型列表。请检查 Base URL 和服务器网络。", 502);
    }
  }

  async function listCustomApiModels(payload: ApiConnection | null) {
    const result = await discoverCustomApiModels(payload);
    return { baseUrl: result.baseUrl, models: result.models.map(model => model.id) };
  }

  async function saveVerification(result: VerificationOutcome, details: VerificationDetails) {
    if (!gateway) return;
    gateway = {
      ...gateway,
      verification: { model: gateway.model, state: result.state, details },
    };
    try {
      await writeGateway(gateway);
    } catch (error) {
      logFailure("workbench.verification.save", error);
    }
  }

  return {
    get current() { return gateway; },
    setGateway, gatewayOptions, gatewayModel, gatewayModels, listCustomApiModels, saveVerification,
  };
}
