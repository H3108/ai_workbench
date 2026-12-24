import { isRecord } from "../../shared/contracts";
import { chatContextPrefix, chatReferencePath, isChatContext } from "../../shared/chat-reference";
import type { CodexRequest } from "./rpc";

export async function addChatReferenceContext(
  input: unknown, targetThreadId: unknown, request: CodexRequest,
  checkDirectory: (id: string) => Promise<string>,
) {
  if (!Array.isArray(input)) return;
  const requested = new Map<string, string>();
  for (const item of input) {
    if (!isRecord(item) || item.type !== "mention" || typeof item.path !== "string" || !item.path.startsWith(chatReferencePath)) continue;
    const id = item.path.slice(chatReferencePath.length);
    if (!/^[\w-]{1,64}$/.test(id)) throw new Error("Invalid referenced chat");
    if (id !== targetThreadId) requested.set(id, String(item.name || id).slice(0, 160));
  }
  if (!requested.size) return;
  if (requested.size > 4) throw new Error("Reference up to four chats per message");

  const excerpts = await Promise.all([...requested].map(async ([id, title]) => {
    await checkDirectory(id);
    const { data } = await request<{data: unknown[]}>("thread/turns/list", {
      threadId: id, limit: 4, sortDirection: "desc", itemsView: "full",
    });
    const messages = data.slice(0, 4).reverse().flatMap(turn => {
      if (!isRecord(turn) || !Array.isArray(turn.items)) return [];
      return turn.items.filter(isRecord).flatMap(item => {
        if (item?.type === "agentMessage" && typeof item.text === "string")
          return [{ role: "assistant", text: item.text.slice(0, 1600) }];
        if (item?.type !== "userMessage" || !Array.isArray(item.content)) return [];
        const text = item.content.filter(isRecord)
          .filter(part => part.type === "text" && typeof part.text === "string" && !isChatContext(part))
          .map(part => (part.text as string).slice(0, 1600)).join("\n").slice(0, 1600);
        return text ? [{ role: "user", text }] : [];
      });
    }).slice(-8);
    return { id, title, messages };
  }));
  for (let index = input.length - 1; index >= 0; index--) {
    if (input[index] && isChatContext(input[index])) input.splice(index, 1);
  }
  input.push({ type: "text", text: chatContextPrefix + JSON.stringify(excerpts) });
}
