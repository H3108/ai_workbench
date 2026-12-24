import { dayGroup, taskPaging } from './task-paging.js';
import { el, link, button, time, labels, statusTag, type PageFactory } from './operations.js';
import type { Execution, TaskPage, TaskSource } from '../../shared/operations';
import { confirmDialog } from '../common/confirm-dialog.js';
const sources: Record<TaskSource, string> = { web: '网页', feishu: '飞书', dingtalk: '钉钉', schedule: '自动化' };
// Match literal text, and keep user prompts and model output as text nodes.
function highlight(node: HTMLElement, text: string, term: string) {
  node.textContent = '';
  if (!term) {
    node.textContent = text;
    return;
  }
  const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  let start = 0;
  for (const match of text.matchAll(pattern)) {
    node.append(text.slice(start, match.index), el('mark', match[0]));
    start = match.index + match[0].length;
    if (node.childElementCount >= 40) break;
  }
  node.append(text.slice(start));
}

export const tasksPage: PageFactory = (root, api, refresh, act) => {
  const form = root.querySelector('form')!;
  const list = root.querySelector<HTMLElement>('.op-list')!;
  const input = (name: string) => form.elements.namedItem(name) as HTMLSelectElement;
  form.reset();
  list.replaceChildren();
  const filters = new URLSearchParams(location.search);
  const schedule = filters.get('scheduleId');
  form.querySelector<HTMLElement>('[data-plan-filter]')!.hidden = !schedule;
  if (schedule) input('range').value = 'all';
  for (const [name, choices] of [
    ['source', { '': '全部来源', im: '聊天机器人', ...sources }],
    ['status', { '': '全部状态', ...labels }],
  ] as const) {
    const select = input(name);
    if (!select.options.length)
      for (const [value, label] of Object.entries(choices)) select.add(new Option(label, value));
  }
  input('cwd').replaceChildren(new Option('全部项目', ''));
  for (const name of ['source', 'status', 'range']) {
    const value = filters.get(name);
    if (value && [...input(name).options].some(option => option.value === value)) input(name).value = value;
  }
  const cwd = filters.get('cwd');
  if (cwd) {
    input('cwd').add(new Option(cwd, cwd));
    input('cwd').value = cwd;
  }
  input('q').value = (filters.get('q') ?? '').slice(0, 150);
  const paging = taskPaging(root, refresh);
  const { expanded, turnOffsets, queryString } = paging;
  let previous = '', projects = '';

  function imConversationLabel(task: Execution, conversationId: number | null = null) {
    if (!task.id.startsWith('im-')) return task.id;
    const conversation = conversationId ?? task.id.slice(3);
    return `对话 #${conversation} · 第 ${task.conversationTurn ?? 1} 轮`;
  }

  function turnDetail(task: Execution, multiple: boolean, term: string, matchedId: boolean, conversationId: number | null = null) {
    const actions = el('div', '', 'op-bar');
    function addAction(name: string, control: HTMLElement) {
      control.id = 'run-' + task.id + '-' + name;
      actions.append(control);
    }
    const failures = task.failures ?? 0;
    if (['running', 'queued', 'approval'].includes(task.status) || (task.status === 'cancelling' && failures))
      addAction('cancel',
        button('取消任务', async () => {
          if (await confirmDialog('确认取消此任务？', { confirmLabel: '取消任务' }))
            void act(async () => {
              await api('/api/tasks/' + task.id + '/cancel', { method: 'POST' });
            });
        }),
      );
    if (task.status === 'failed' || task.status === 'interrupted')
      addAction('diagnostics', link('连接诊断', '/diagnostics'));
    const detail = el('div', '', 'task-detail task-turn');
    const metadata = el('div', '', 'task-detail-meta small muted');
    if (task.id.startsWith('im-') || matchedId) {
      const label = task.id.startsWith('im-') ? imConversationLabel(task, conversationId) : task.id;
      metadata.append(el(matchedId ? 'mark' : 'span', label));
    }
    if (multiple) {
      metadata.append(statusTag(labels[task.status], task.status), el('span', sources[task.source] + ' · ' + time(task.createdAt)));
    }
    if (task.cwd) metadata.append(el('span', task.cwd, 'mono'));
    if (task.model) metadata.append(el('span', task.model));
    if (task.finishedAt) metadata.append(el('span', '结束于 ' + time(task.finishedAt)));
    if (metadata.childElementCount) detail.append(metadata);
    if (multiple) {
      const prompt = el('p', '', 'op-text');
      highlight(prompt, task.prompt, term);
      detail.append(prompt);
    }
    if (failures) {
      detail.append(
        el(
          'p',
          '暂时无法确认执行状态，已连续核对 ' +
            failures +
            ' 次。' +
            (task.checkedAt ? '上次核对 ' + time(task.checkedAt) : ''),
          'small muted',
        ),
      );
      if (task.source === 'schedule') addAction('schedule', link('核对计划', '/automation'));
      else if (failures >= 3 && task.status !== 'approval')
        addAction('resolve',
          button('确认已结束', async () => {
            if (await confirmDialog('请先核对原对话。确认执行已结束后会解除占用，此操作不会停止运行中的任务。', { confirmLabel: '确认已结束' }))
              void act(async () => {
                await api('/api/tasks/' + task.id + '/resolve', { method: 'POST' });
              });
          }),
        );
    }
    if (task.result) {
      const result = el('section', '', 'task-result');
      const output = el('p', '', 'op-text');
      highlight(output, task.result, term);
      result.append(el('h3', '执行结果'), output);
      detail.append(result);
    }
    if (actions.childElementCount) detail.append(actions);
    return detail;
  }

  return async () => {
    const query = queryString();
    const page = await api<TaskPage>('/api/tasks?' + query);
    if (query !== queryString()) {
      refresh();
      return;
    }
    if (!paging.update(page)) return;
    const today = new Date();
    const search = paging.search;
    const signature = JSON.stringify([page, query, today.toDateString()]);
    if (!paging.loading && previous === signature) return;
    previous = signature;
    if (projects !== JSON.stringify(page.projects)) {
      projects = JSON.stringify(page.projects);
      const cwd = input('cwd'),
        selected = cwd.value;
      cwd.replaceChildren(new Option('全部项目', ''), ...page.projects.map((path) => new Option(path, path)));
      cwd.value = page.projects.includes(selected) ? selected : '';
    }
    let day = '';
    const focusedControl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focused = focusedControl?.closest('details');
    const focusedId = focused && list.contains(focused) ? focused.id : '';
    const focusedControlId = focusedId ? focusedControl?.id : '';
    list.replaceChildren();
    if (!page.tasks.length) {
      const empty = el('div', '', 'op-empty muted task-empty');
      if (paging.filtered || schedule) {
        empty.append(el('p', '暂无符合条件的任务'));
        if (schedule) empty.append(link('查看全部任务', '/tasks'));
        else empty.append(button('清除筛选', () => paging.clear()));
      } else {
        const all = input('range').value === 'all';
        empty.append(el('p', all ? '还没有任务记录' : '暂无近期任务'),
          el('p', '在 Codex 中提交任务后，可在这里查看执行进度和结果。', 'small muted'),
          link('打开 Codex', '/codex'));
        if (!all) empty.append(button('查看全部时间', () => paging.clear('all')));
      }
      list.append(empty);
    }
    for (const task of page.tasks) {
      const date = dayGroup(task.createdAt, today);
      if (date !== day) list.append(el('h2', day = date, 'task-day'));
      const row = el('details');
      row.className = 'task-record';
      const chat = task.conversation;
      const multiple = !!chat && chat.count > 1;
      const id = chat?.id ?? task.id;
      row.id = 'run-' + id;
      row.open = expanded.has(id);
      row.ontoggle = () => {
        if (!list.contains(row) || row.open === expanded.has(id)) return;
        if (row.open) {
          expanded.add(id);
          if (chat && !chat.turns.length) refresh();
        } else {
          expanded.delete(id);
          turnOffsets.delete(task.id);
        }
        paging.save();
      };
      const summary = el('summary');
      summary.id = row.id + '-summary';
      const number = chat?.imId ? '对话 #' + chat.imId + ' · ' : '';
      const title = el('strong');
      const match = chat?.match;
      const term = match?.field === 'prompt' || match?.field === 'result' ? search : '';
      if (match?.field === 'conversation') title.append(el('mark', number || search + ' · '));
      else title.append(number);
      const subject = el('span');
      highlight(subject, chat?.title || task.prompt || '查看执行详情', term);
      title.append(subject);
      if (match) {
        const snippet = el('span', '', 'task-hit small muted');
        if (match.field === 'task') {
          const matchedTurn = chat?.turns.find(turn => turn.id === match.id);
          const id = matchedTurn?.id.startsWith('im-') ? imConversationLabel(matchedTurn, chat?.imId ?? null) : match.id;
          snippet.append(el('mark', id), ' · ', match.excerpt);
        } else if (term) {
          const excerpt = el('span');
          highlight(excerpt, match.excerpt, term);
          snippet.append(`匹配 ${match.count} 轮 · ${match.field === 'prompt' ? '指令' : '回复'} · `, excerpt);
        }
        if (snippet.childNodes.length) title.append(snippet);
      } else if (multiple) {
        title.append(el('span', '最近指令 · ' + task.prompt, 'task-latest small muted'));
      }
      summary.append(
        title,
        statusTag(labels[task.status], task.status),
        el('span', (multiple ? chat.count + ' 轮 · ' : '') + sources[task.source] + ' · ' + time(task.createdAt), 'task-meta small muted'),
      );
      row.append(summary);
      if (task.threadId) {
        const openChat = link(task.status === 'approval' ? '前往处理' : '打开对话',
          '/codex?thread=' + encodeURIComponent(task.threadId));
        openChat.id = row.id + '-conversation';
        const bar = el('div', '', 'task-detail');
        bar.append(openChat);
        row.append(bar);
      }
      if (chat && !chat.turns.length) row.append(el('p', '正在加载执行记录…', 'small muted'));
      for (const turn of chat?.turns ?? [task]) {
        row.append(turnDetail(turn, multiple, term, match?.field === 'task' && match.id === turn.id, chat?.imId ?? null));
      }
      if (chat?.turns.length && chat.count > chat.pageSize) {
        const bar = el('div', '', 'op-bar task-turn-pages');
        const navigate = (delta: number) => {
          turnOffsets.set(task.id, Math.max(0, chat.offset + delta));
          paging.save();
          refresh();
        };
        const newer = button('较新记录', () => navigate(-chat.pageSize));
        const older = button('较早记录', () => navigate(chat.pageSize));
        newer.id = row.id + '-newer';
        older.id = row.id + '-older';
        newer.disabled = !chat.offset;
        older.disabled = chat.offset + chat.pageSize >= chat.count;
        bar.append(newer, el('span', Math.floor(chat.offset / chat.pageSize) + 1 + ' / ' + Math.ceil(chat.count / chat.pageSize), 'small muted'), older);
        row.append(bar);
      }
      list.append(row);
    }
    if (focusedId) {
      const control = focusedControlId ? document.getElementById(focusedControlId) : null;
      (control ?? document.getElementById(focusedId + '-summary'))?.focus({ preventScroll: true });
    }
    paging.restored();
  };
};
