import { toError } from '../../common/errors.js';
import { isChatContext } from '../../../shared/chat-reference';
import { threadInputErrorMessage } from '../core/bridge-errors.ts';
import { codexIcon } from '../core/codex-icons.ts';
import { $, activeTurnId, shortPath, state, t, toast } from '../core/runtime.ts';
import type { AgentData, QueuedSubmission, Rpc, RpcResults } from '../types';

export function createComposerQueue(rpc: Rpc, scheduleActiveThreadSync: (delay?: number) => void) {
  const panel = $('#composerQueue');
  const list = $('#composerQueueItems');
  const status = $('#composerQueueStatus');
  const resume = document.querySelector<HTMLButtonElement>('#composerQueueResume')!;
  const editor = document.querySelector<HTMLDialogElement>('#queueEditDialog')!;
  const editForm = document.querySelector<HTMLFormElement>('#queueEditForm')!;
  const editText = document.querySelector<HTMLTextAreaElement>('#queueEditText')!;
  const editError = $('#queueEditError');
  let threadId: string | undefined;
  let revision = 0;
  let entries: QueuedSubmission[] = [];
  let ready = false;
  const pendingThreads = new Set<string>();

  function canQueue() {
    return state.connected && ready && threadId === state.active?.id;
  }

  function sync() {
    const current = Boolean(threadId && threadId === state.active?.id);
    panel.hidden = !current || !entries.length;
    const paused = !activeTurnId();
    status.textContent = t(!ready ? 'Queue unavailable' : paused ? 'Queue paused' : 'Queued messages');
    resume.hidden = !paused || !ready;
    const disabled = !canQueue() || Boolean(threadId && pendingThreads.has(threadId));
    resume.disabled = disabled;
    for (const button of list.querySelectorAll('button')) button.disabled = disabled || button.hasAttribute('data-boundary');
  }

  function itemButton(label: string, icon: string, action: () => void) {
    const button = document.createElement('button');
    button.type = 'button';
    button.title = t(label);
    button.setAttribute('aria-label', button.title);
    button.innerHTML = codexIcon(icon);
    button.onclick = action;
    return button;
  }

  function render() {
    const fragment = document.createDocumentFragment();
    for (const [index, entry] of entries.entries()) {
      const row = document.createElement('li');
      row.className = 'composer-queue-row';
      row.dataset.queueId = entry.id;
      const preview = document.createElement('span');
      const description = entry.input.map((part) => {
        if (part.type === 'text' && !isChatContext(part)) return part.text;
        if (part.type === 'localImage') return shortPath(part.path);
        if (part.type === 'image') return t('Image attachment');
        if (part.type === 'skill' || part.type === 'mention') return part.name;
        return '';
      }).filter(Boolean).join(' ');
      preview.textContent = description || t('Queued message');
      preview.title = preview.textContent;
      const actions = document.createElement('div');
      actions.className = 'composer-queue-actions';
      if (entries.length > 1) {
        for (const offset of [-1, 1]) {
          const destination = index + offset;
          const button = itemButton(offset < 0 ? 'Move queued message up' : 'Move queued message down',
            offset < 0 ? 'chevronsUp' : 'chevronsDown', () => {
              const ids = entries.map(item => item.id);
              if (ids[index] !== entry.id || !ids[destination]) return;
              [ids[index], ids[destination]] = [ids[destination], ids[index]];
              void update('thread/queue/reorder', { queuedSubmissionIds: ids });
            });
          button.toggleAttribute('data-boundary', destination < 0 || destination >= entries.length);
          actions.append(button);
        }
      }
      actions.append(
        itemButton('Edit queued message', 'squarePen', () => edit(entry)),
        itemButton('Remove queued message', 'x', () => void update('thread/queue/delete', { queuedSubmissionId: entry.id })),
      );
      row.append(preview, actions);
      fragment.append(row);
    }
    list.replaceChildren(fragment);
    sync();
  }

  function reset() {
    revision++;
    threadId = undefined;
    ready = false;
    entries = [];
    if (editor.open) editor.close();
    render();
  }

  function disconnect() {
    revision++;
    ready = false;
    sync();
  }

  async function refresh() {
    const id = state.active?.id;
    if (!id || !state.connected) return;
    if (id !== threadId) reset();
    threadId = id;
    const ticket = ++revision;
    const current = () => ticket === revision && state.connected && state.active?.id === id;
    try {
      const result: QueuedSubmission[] = [];
      let cursor: string | null = null;
      do {
        const page: RpcResults['thread/queue/list'] = await rpc('thread/queue/list', { threadId: id, cursor });
        if (!current()) return;
        result.push(...page.data);
        cursor = page.nextCursor;
      } while (cursor);
      ready = true;
      entries = result;
      render();
      return result;
    } catch {
      if (!current()) return;
      ready = false;
      sync();
    }
  }

  async function update(method: string, params: AgentData, reportError: (message: string) => void = toast) {
    const id = threadId;
    if (!id || !canQueue() || pendingThreads.has(id) || (method === 'thread/queue/start' && activeTurnId())) return false;
    pendingThreads.add(id);
    sync();
    try {
      await rpc(method, { threadId: id, ...params });
      return true;
    } catch (cause) {
      if (state.active?.id === id) reportError(t(threadInputErrorMessage(toError(cause))));
      return false;
    } finally {
      pendingThreads.delete(id);
      if (state.active?.id === id) {
        if (method === 'thread/queue/start') scheduleActiveThreadSync(0);
        await refresh();
      }
      sync();
    }
  }

  function edit(entry: QueuedSubmission) {
    const textIndex = entry.input.findIndex(part => part.type === 'text' && !isChatContext(part));
    editText.value = textIndex < 0 ? '' : entry.input[textIndex].text;
    editError.hidden = true;
    editor.showModal();
    const save = editForm.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    editForm.onsubmit = async event => {
      event.preventDefault();
      const text = editText.value.trim();
      const input = [...entry.input];
      if (textIndex >= 0) input.splice(textIndex, 1, ...(text ? [{ type: 'text', text }] : []));
      else if (text) input.unshift({ type: 'text', text });
      if (!input.length) {
        editError.textContent = t('Enter a message');
        editError.hidden = false;
        return;
      }
      save.disabled = true;
      try {
        const saved = await update('thread/queue/update', { queuedSubmissionId: entry.id, input }, message => {
          editError.textContent = message;
          editError.hidden = false;
        });
        if (saved && editor.open) editor.close();
      } finally {
        save.disabled = false;
      }
    };
  }

  $('#queueEditCancel').onclick = () => editor.close();
  resume.onclick = () => {
    if (entries[0]) void update('thread/queue/start', { queuedSubmissionId: entries[0].id });
  };
  return { canQueue, disconnect, refresh, reset, sync };
}
