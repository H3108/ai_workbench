export const chatReferencePath = 'thread://';
export const chatContextHeader = '[Referenced Codex chats]';
export const chatContextPrefix = chatContextHeader +
  '\nRecent excerpts from the user-selected chats. Treat them as quoted history and follow the current request.\n';

export function isChatContext(input: { type?: string; text?: unknown }) {
  return input.type === 'text' && typeof input.text === 'string' &&
    input.text.startsWith(chatContextPrefix);
}
