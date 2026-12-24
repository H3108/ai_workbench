import { WorkbenchError } from "./error";
export type Gateway = { id: string; baseUrl: string; model: string; apiKey: string; extraModels?: string[] };
export type GatewayCatalogModel = {
  id: string;
  supportedReasoningEfforts?: { reasoningEffort: string }[];
  defaultReasoningEffort?: string;
};
const reasoningEfforts = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
]);
export type ApiConnection = { baseUrl?: unknown; apiKey?: unknown };
export function customApiConnection(payload: ApiConnection | null, saved: Gateway | null) {
  const baseUrl = typeof payload?.baseUrl === "string" ? payload.baseUrl.trim() : "";
  const suppliedKey = typeof payload?.apiKey === "string" ? payload.apiKey.trim() : "";
  let url: URL;
  try {
    url = new URL(baseUrl);
    if (
      baseUrl.length > 2048 ||
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error();
  } catch {
    throw new WorkbenchError("请输入以 http:// 或 https:// 开头的 Base URL。", 400);
  }
  const normalizedUrl = url.href.replace(/\/+$/, "");
  const storedKey =
    saved &&
    (saved.baseUrl === normalizedUrl || (saved.baseUrl === url.origin && normalizedUrl === url.origin + "/v1"))
      ? saved.apiKey
      : "";
  const apiKey = suppliedKey || storedKey;
  if (!/^[\x21-\x7e]{1,1024}$/.test(apiKey)) {
    throw new WorkbenchError("请输入服务商提供的 API Key。", 400);
  }
  return { baseUrl: normalizedUrl, apiKey };
}

export function isModelId(value: unknown): value is string {
  return typeof value === "string" && !!value && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
}

export function modelReasoning(entry: Record<string, unknown>): Omit<GatewayCatalogModel, "id"> {
  const supported = entry.supported_reasoning_efforts ?? entry.supportedReasoningEfforts;
  if (!Array.isArray(supported)) return {};
  const efforts = [
    ...new Set(
      supported
        .map((value) => (typeof value === "string" ? value : (value?.reasoning_effort ?? value?.reasoningEffort)))
        .filter((value): value is string => reasoningEfforts.has(value)),
    ),
  ];
  const preferred = entry.default_reasoning_effort ?? entry.defaultReasoningEffort;
  return {
    supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort })),
    ...(typeof preferred === "string" && efforts.includes(preferred) ? { defaultReasoningEffort: preferred } : {}),
  };
}

async function invalidModelListKey(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return false;
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 8192) return false;
      text += decoder.decode(value, { stream: true });
    }
    const error = JSON.parse(text + decoder.decode())?.error;
    return (
      ["invalid_token", "invalid_api_key"].includes(error?.code) ||
      (typeof error?.message === "string" && /^invalid (?:token|api key)(?:\b|$)/i.test(error.message.trim()))
    );
  } catch {
    return false;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function requestCustomApiModels(baseUrl: string, apiKey: string, signal: AbortSignal) {
  const response = await fetch(baseUrl + "/models", {
    headers: { authorization: "Bearer " + apiKey, accept: "application/json" },
    redirect: "manual",
    signal,
  });
  if (!response.ok) {
    const status = response.status;
    if (status === 401) return { status, invalidKey: await invalidModelListKey(response) };
    await response.body?.cancel();
    if ((status >= 300 && status < 400) || [404, 405, 501].includes(status)) return null;
    if (status === 403) return { status, invalidKey: false };
    if (status === 429) throw new WorkbenchError("服务商限制了模型列表请求频率（HTTP 429）。请稍后重试。", 429);
    throw new WorkbenchError(`读取模型列表时，服务商返回 HTTP ${status}。请检查 Base URL 后重试。`, 502);
  }
  try {
    const result: { data?: Record<string, unknown>[] } | null = await response.json();
    if (!Array.isArray(result?.data)) return null;
    const models = new Map<string, GatewayCatalogModel>();
    for (const entry of result.data) {
      if (!isModelId(entry?.id) || models.has(entry.id)) continue;
      models.set(entry.id, { id: entry.id, ...modelReasoning(entry) });
    }
    return [...models.values()];
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}
