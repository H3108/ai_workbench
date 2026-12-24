import type { ImConversation } from '../../shared/contracts';
import type { ImProject } from './im-groups.js';
import { el, time as formatTime } from './operations.js';
import { platforms } from './platforms.js';

function timestamp(value: number) {
  const time = el('time', formatTime(value), 'small muted');
  time.dateTime = new Date(value).toISOString();
  return time;
}

function preview(prompt: string) {
  return prompt.length > 120 ? prompt.slice(0, 120) + '…' : prompt;
}

function conversationRow(chat: ImConversation, projects: ImProject[], expanded: boolean) {
  const latest = chat.turns[0];
  const row = el('li');
  const header = el('header');
  const project = chat.projectless ? '无项目' :
    projects.find(item => item.cwd === chat.cwd)?.name ?? chat.cwd?.split(/[/\\]/).filter(Boolean).at(-1);
  const meta = el('span', [platforms[chat.platform].name, project, latest.status].filter(Boolean).join(' · '), 'small muted');
  if (chat.cwd && !chat.projectless) meta.title = chat.cwd;
  header.append(el('strong', `对话 #${chat.id}`), meta, timestamp(latest.createdAt));
  if (chat.threadId) {
    const link = el('a', '打开 Codex 对话', 'integration-link');
    link.href = `/codex?thread=${encodeURIComponent(chat.threadId)}`;
    header.append(link);
  }
  row.append(header, el('p', preview(chat.prompt)));
  if (chat.turnCount > 1) row.append(el('p', '最近指令 · ' + preview(latest.prompt), 'small muted'));

  const detail = el('details');
  detail.dataset.conversationId = String(chat.id);
  detail.open = expanded;
  const limit = chat.turnCount > chat.turns.length ? `（显示最近 ${chat.turns.length} 轮）` : '';
  detail.append(el('summary', `${chat.turnCount} 轮执行记录${limit}`, 'small'));
  for (const turn of chat.turns) {
    const item = el('div', '', 'im-turn');
    const label = el('header', `对话 #${chat.id} · 第 ${turn.turn} 轮 · ${turn.status}`, 'small muted');
    label.append(timestamp(turn.createdAt));
    item.append(label, el('p', turn.prompt));
    if (turn.result) item.append(el('p', turn.result, 'small muted'));
    detail.append(item);
  }
  row.append(detail);
  return row;
}

export function mountImConversations(list: HTMLElement, empty: HTMLElement) {
  let previous = '';
  return (chats: ImConversation[], projects: ImProject[]) => {
    const signature = JSON.stringify([chats, projects]);
    if (previous === signature) return;
    const open = new Set([...list.querySelectorAll<HTMLDetailsElement>('details[open]')]
      .map(detail => detail.dataset.conversationId));
    empty.hidden = chats.length > 0;
    list.replaceChildren(...chats.map(chat => conversationRow(chat, projects, open.has(String(chat.id)))));
    previous = signature;
  };
}
