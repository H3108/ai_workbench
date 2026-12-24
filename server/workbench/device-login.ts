import { WorkbenchError } from "./error";

export type DeviceAuthCheck = (url: string, init: RequestInit) => Promise<Response>;
const unsupportedRegion = "unsupported_country_region_territory";
const deviceAuthEndpoint = "https://auth.openai.com/api/accounts/deviceauth/usercode";

async function isRegionBlocked(checkDeviceAuth: DeviceAuthCheck) {
  try {
    const response = await checkDeviceAuth(deviceAuthEndpoint, {
      redirect: "manual", signal: AbortSignal.timeout(3000),
    });
    if (response.status !== 403) {
      await response.body?.cancel();
      return false;
    }
    const result = await response.json() as { error?: { code?: string } } | null;
    return result?.error?.code === unsupportedRegion;
  } catch {
    return false;
  }
}

export async function deviceLoginFailure(error: unknown, checkDeviceAuth: DeviceAuthCheck) {
  const message = error instanceof Error ? error.message : String(error);
  const forbidden = /\b403\b/.test(message);
  if (message.includes(unsupportedRegion) || (forbidden && await isRegionBlocked(checkDeviceAuth))) {
    return new WorkbenchError("OpenAI 设备码授权在当前服务器出口所在地区不可用（HTTP 403）。可在此页选择 API Key 或第三方 API。", 403);
  }
  if (forbidden) return new WorkbenchError("OpenAI 拒绝了设备码授权请求（HTTP 403）。请确认 ChatGPT 账号允许设备码登录。", 403);
  if (/\b429\b/.test(message)) return new WorkbenchError("设备码请求过于频繁。请稍后重试。", 429);
  if (/timed out|timeout/i.test(message)) return new WorkbenchError("连接 OpenAI 授权服务超时。请稍后重试。", 504);
  return new WorkbenchError("暂时无法从 OpenAI 获取设备码。请稍后重试。", 502);
}
