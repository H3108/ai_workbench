import { isRecord } from "../../../shared/contracts";
import { cachedToken, jsonBody, platformRequest, type ConnectBot, type ImAttachment, type Incoming } from "../types";

export function feishuMessage(event: unknown, botId: string): Incoming | null {
  if (!isRecord(event)) return null;
  const message = isRecord(event.message) ? event.message : {};
  const sender = isRecord(event.sender) ? event.sender : {};
  const direct = message?.chat_type === "p2p";
  if ((!direct && message.chat_type !== "group") || sender.sender_type !== "user") return null;
  const mentions = Array.isArray(message.mentions) ? message.mentions.filter(isRecord) : [];
  if (!direct && !mentions.some(mention => isRecord(mention.id) && mention.id.open_id === botId)) return null;
  if (typeof message.content !== "string") return null;
  let body;
  try { body = JSON.parse(message.content); }
  catch { return null; }
  if (!isRecord(body) || typeof message.message_id !== "string" || typeof message.chat_id !== "string" ||
      !isRecord(sender.sender_id) || typeof sender.sender_id.open_id !== "string") return null;
  const kind = typeof message.message_type === "string" ? message.message_type : "";
  if (!direct && kind !== "text") return null;
  const attachmentKind = kind === "image" || kind === "file" || kind === "audio" ? kind : null;
  const key = kind === "image" ? body.image_key : body.file_key;
  const attachment: ImAttachment | undefined = attachmentKind && typeof key === "string" && key && key.length <= 512
    ? { kind: attachmentKind, key, messageId: message.message_id, name: kind === "image" ? "image.png" : typeof body.file_name === "string" ? body.file_name : kind === "audio" ? "audio.opus" : "attachment" }
    : undefined;
  if (!attachment && (kind !== "text" || typeof body.text !== "string")) return null;
  let text = typeof body.text === "string" ? body.text : kind === "image" ? "请分析这张图片。" : "请读取并分析此附件。";
  for (const mention of mentions) {
    if (isRecord(mention.id) && mention.id.open_id === botId && typeof mention.key === "string" && mention.key) text = text.replaceAll(mention.key, "");
  }
  return {
    id: message.message_id, chatId: message.chat_id, senderId: sender.sender_id.open_id,
    kind: direct ? "direct" : "group", label: message.chat_id, text: text.trim(), ...(attachment ? { attachment } : {}),
  };
}

export const connectFeishu: ConnectBot = async (bot, receive) => {
  const sdk = await import("@larksuiteoapi/node-sdk");
  const root = "https://open.feishu.cn";
  const getToken = cachedToken(async () => {
    const data = await platformRequest(root + "/open-apis/auth/v3/tenant_access_token/internal", jsonBody({
      app_id: bot.appId, app_secret: bot.secret,
    }));
    if (data.code !== 0 || !data.tenant_access_token) throw new Error("飞书应用凭据校验失败。");
    return { value: data.tenant_access_token, seconds: data.expire };
  });
  const info = await platformRequest(root + "/open-apis/bot/v3/info/", {
    headers: { Authorization: `Bearer ${await getToken()}` },
  });
  if (info.code !== 0 || !info.bot?.open_id) throw new Error("请确认飞书应用已启用机器人并发布。");
  const dispatcher = new sdk.EventDispatcher({ loggerLevel: sdk.LoggerLevel.fatal }).register({
    "im.message.receive_v1": event => {
      const message = feishuMessage(event, info.bot.open_id);
      if (message) receive(message);
    },
  });
  let connected = false;
  const client = new sdk.WSClient({
    appId: bot.appId, appSecret: bot.secret, loggerLevel: sdk.LoggerLevel.fatal, autoReconnect: false, handshakeTimeoutMs: 10_000,
    onReady() { connected = true; },
  });
  void client.start({ eventDispatcher: dispatcher }).catch(() => {});
  return {
    ready: () => connected && client.getConnectionStatus().state === "connected",
    close: () => client.close({ force: true }),
    async download(attachment) {
      return fetch(`${root}/open-apis/im/v1/messages/${encodeURIComponent(attachment.messageId)}/resources/${encodeURIComponent(attachment.key)}?type=${attachment.kind === "image" ? "image" : "file"}`, {
        headers: { Authorization: `Bearer ${await getToken()}` }, redirect: "error", signal: AbortSignal.timeout(30_000),
      });
    },
    async send(destination, text, deliveryId, link) {
      const card = link && {
        config: { wide_screen_mode: true },
        elements: [
          { tag: "div", text: { tag: "plain_text", content: text } },
          { tag: "action", actions: [{ tag: "button", text: { tag: "plain_text", content: link.label }, url: link.url, type: "primary" }] },
        ],
      };
      const send = async (rich: boolean) => {
        const init = jsonBody({ receive_id: destination.chatId, msg_type: rich ? "interactive" : "text", content: JSON.stringify(rich ? card : { text }), uuid: deliveryId });
        return platformRequest(root + "/open-apis/im/v1/messages?receive_id_type=chat_id", {
          ...init, headers: { ...init.headers, Authorization: `Bearer ${await getToken()}` },
        });
      };
      let data = await send(Boolean(card));
      if (card && data.code !== 0) data = await send(false);
      if (data.code !== 0) throw new Error("飞书拒绝发送机器人消息。");
    },
  };
};
