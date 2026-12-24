import { isRecord } from "../../../shared/contracts";
import { cachedToken, jsonBody, platformRequest, type ConnectBot, type ImAttachment, type Incoming } from "../types";

export function dingtalkMessage(event: unknown): Incoming | null {
  if (!isRecord(event)) return null;
  const direct = String(event.conversationType) === "1";
  if ((!direct && String(event.conversationType) !== "2") || (!direct && event.isInAtList === false)) return null;
  if (typeof event.msgId !== "string" || typeof event.conversationId !== "string" || typeof event.senderStaffId !== "string") return null;
  const kind = event.msgtype === "picture" ? "image" : typeof event.msgtype === "string" ? event.msgtype : "";
  if (!direct && kind !== "text") return null;
  const attachmentKind = kind === "image" || kind === "file" || kind === "audio" ? kind : null;
  const content = isRecord(event.content) ? event.content : {};
  const textPayload = isRecord(event.text) ? event.text : {};
  const key = content.downloadCode;
  const attachment: ImAttachment | undefined = attachmentKind && typeof key === "string" && key && key.length <= 2048
    ? { kind: attachmentKind, key, messageId: event.msgId, name: typeof content.fileName === "string" ? content.fileName : kind === "image" ? "image.png" : kind === "audio" ? "audio.amr" : "attachment" }
    : undefined;
  if (!attachment && (kind !== "text" || typeof textPayload.content !== "string")) return null;
  return {
    id: event.msgId, chatId: event.conversationId, senderId: event.senderStaffId, kind: direct ? "direct" : "group",
    text: typeof textPayload.content === "string" ? textPayload.content.trim() : kind === "image" ? "请分析这张图片。" : "请读取并分析此附件。",
    label: typeof event.conversationTitle === "string" ? event.conversationTitle : event.conversationId, ...(attachment ? { attachment } : {}),
  };
}

export const connectDingtalk: ConnectBot = async (bot, receive) => {
  const { DWClient, TOPIC_ROBOT } = await import("dingtalk-stream");
  const root = "https://api.dingtalk.com/v1.0";
  const getToken = cachedToken(async () => {
    const data = await platformRequest(root + "/oauth2/accessToken", jsonBody({ appKey: bot.appId, appSecret: bot.secret }));
    if (!data.accessToken) throw new Error("钉钉应用凭据校验失败。");
    return { value: data.accessToken, seconds: data.expireIn };
  });
  await getToken();
  const client = new DWClient({ clientId: bot.appId, clientSecret: bot.secret, keepAlive: true, debug: false });
  client.config.autoReconnect = false;
  client.config.subscriptions = [];
  client.registerCallbackListener(TOPIC_ROBOT, packet => {
    try {
      const message = dingtalkMessage(JSON.parse(packet.data));
      if (message) receive(message);
      client.socketCallBackResponse(packet.headers.messageId, {});
    } catch {
      // Leave transient storage failures unacknowledged for platform redelivery.
    }
  });
  let closing = false;
  void client.connect().catch(() => client.disconnect()).finally(() => { if (closing) client.disconnect(); });
  return {
    ready: () => client.connected,
    close() { closing = true; client.disconnect(); },
    async download(attachment) {
      const init = jsonBody({ downloadCode: attachment.key, robotCode: bot.appId });
      const data = await platformRequest(root + "/robot/messageFiles/download", {
        ...init, headers: { ...init.headers, "x-acs-dingtalk-access-token": await getToken() },
      });
      const url = new URL(data.downloadUrl);
      if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid attachment link");
      return fetch(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
    },
    async send(destination, text, _deliveryId, link) {
      const group = destination.kind === "group";
      const send = async (rich: boolean) => {
        const init = jsonBody({
          robotCode: bot.appId, msgKey: rich ? "sampleActionCard" : "sampleText",
          msgParam: JSON.stringify(rich && link ? { title: "工作台任务", text, singleTitle: link.label, singleURL: link.url } : { content: text }),
          ...(group ? { openConversationId: destination.chatId } : { userIds: [destination.senderId] }),
        });
        return platformRequest(root + (group ? "/robot/groupMessages/send" : "/robot/oToMessages/batchSend"), {
          ...init, headers: { ...init.headers, "x-acs-dingtalk-access-token": await getToken() },
        });
      };
      let data = await send(Boolean(link));
      if (link && (data.code || data.invalidStaffIdList?.length)) data = await send(false);
      if (data.code || data.invalidStaffIdList?.length) throw new Error("钉钉拒绝发送机器人消息。");
    },
  };
};
