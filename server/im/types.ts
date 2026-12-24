export const platforms = ["feishu", "dingtalk"] as const;
export type Platform = typeof platforms[number];
export type Bot = { platform: Platform; generation: string; appId: string; secret: string; ownerId: string | null };
export type Destination = { chatId: string; kind: "group" | "direct"; senderId: string };
export type ImAttachment = { kind: "image" | "file" | "audio"; key: string; name: string; messageId: string };
export type ImLink = { label: string; url: string };
export type Incoming = Destination & { id: string; text: string; label: string; attachment?: ImAttachment };
export type BotConnection = {
  ready(): boolean;
  send(destination: Destination, text: string, deliveryId: string, link?: ImLink): Promise<void>;
  download?(attachment: ImAttachment): Promise<Response>;
  close(): void;
};
export type ConnectBot = (bot: Bot, receive: (message: Incoming) => void) => Promise<BotConnection>;

export async function platformRequest(url: string, init: RequestInit) {
  const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`机器人接口返回 HTTP ${response.status}。`);
  return response.json();
}

export function jsonBody(data: unknown): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) };
}

export function cachedToken(load: () => Promise<{ value: string; seconds: number }>) {
  let token: { value: string; expires: number } | undefined;
  let pending: Promise<string> | undefined;
  return () => {
    if (token && token.expires > Date.now()) return Promise.resolve(token.value);
    pending ??= load().then(({ value, seconds }) => {
      token = { value, expires: Date.now() + Math.max(0, seconds - 60) * 1000 };
      return value;
    }).finally(() => { pending = undefined; });
    return pending;
  };
}
