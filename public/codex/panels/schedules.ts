import { toError } from '../../common/errors.js';
import { scheduleRequestId } from '../../common/schedule-request.js';
import { $, currentComposerCwd, state, t, confirmAction } from '../core/runtime.ts';
import type { Rpc } from '../types';

import type { Schedule } from '../../../shared/operations';

export function mountSchedules(rpc: Rpc, openThread: (id: string) => Promise<boolean>) {
  const list = $('#summarySchedules');
  const status = $('#scheduleStatus');
  const editor = $('#scheduleEditor');
  const form = document.querySelector<HTMLFormElement>('#scheduleForm')!;
  const prompt = document.querySelector<HTMLTextAreaElement>('#schedulePrompt')!;
  const start = document.querySelector<HTMLInputElement>('#scheduleStart')!;
  const repeat = document.querySelector<HTMLInputElement>('#scheduleRepeat')!;
  let pending = false,
    reading = false,
    version = 0;
  let displayedCwd = '';
  let displayed = '';
  const labels: Record<string, string> = {
    pending: 'Pending',
    starting: 'Starting…',
    running: 'In progress',
    completed: 'Completed',
    failed: 'Failed',
    cancelled: 'Stopped',
    interrupted: 'Interrupted',
    unconfirmed: 'Run status unconfirmed',
  };
  const getCwd = () => (state.projectless ? '' : currentComposerCwd());

  function button(label: string, action: () => void) {
    const element = document.createElement('button');
    element.type = 'button';
    element.className = 'thread-action-button';
    element.textContent = t(label);
    element.onclick = action;
    return element;
  }

  function render(rows: Schedule[], cwd: string) {
    if (cwd !== getCwd()) return;
    const signature = JSON.stringify(rows);
    if (signature === displayed) return;
    displayed = signature;
    list.replaceChildren();
    if (!rows.length) list.textContent = t('No scheduled tasks');
    for (const row of rows) {
      const card = document.createElement('div');
      card.className = 'schedule-card';
      const label = document.createElement('strong');
      label.textContent = row.prompt;
      const detail = document.createElement('small');
      const next = row.nextAt && row.enabled ? new Date(row.nextAt).toLocaleString() : '';
      detail.textContent = [t(!row.enabled ? 'Paused' : labels[row.status] || 'Pending'), next]
        .filter(Boolean)
        .join(' · ');
      const actions = document.createElement('div');
      actions.className = 'integration-list-toolbar';
      if (row.threadId) actions.append(button('Open latest run', () => void openThread(row.threadId!)));
      if (row.nextAt)
        actions.append(
          button(row.enabled ? 'Pause' : 'Resume', () => {
            void change('host/schedule/set-enabled', { id: row.id, enabled: !row.enabled });
          }),
        );
      if (!['starting', 'running', 'unconfirmed'].includes(row.status))
        actions.append(
          button('Remove', async () => {
            if (await confirmAction(t('Remove this scheduled task?'), 'Remove') && getCwd() === cwd)
              void change('host/schedule/remove', { id: row.id });
          }),
        );
      card.append(label, detail, actions);
      list.append(card);
    }
  }

  async function refresh() {
    const cwd = getCwd();
    editor.hidden = !cwd;
    if (cwd !== displayedCwd) {
      displayedCwd = cwd;
      displayed = '';
      list.textContent = cwd ? '' : t('Choose a project to schedule a task');
      status.textContent = '';
    }
    if (!cwd || !state.connected || pending || reading) return;
    reading = true;
    const request = version;
    try {
      const result = await rpc('host/schedule/list', { cwd });
      if (!pending && request === version) render(result.schedules, cwd);
    } catch {
      if (getCwd() === cwd && request === version) status.textContent = t('Could not load scheduled tasks');
    } finally {
      reading = false;
    }
  }

  async function change(method: string, params: Record<string, unknown>) {
    const cwd = getCwd();
    if (!cwd || pending || !state.connected) return false;
    pending = true;
    version++;
    form.querySelector('button')!.disabled = true;
    status.textContent = '';
    try {
      const result = await rpc(method, { cwd, ...params });
      render(result.schedules, cwd);
      return true;
    } catch (error) {
      if (getCwd() === cwd) status.textContent = t(toError(error).message);
      return false;
    } finally {
      pending = false;
      form.querySelector('button')!.disabled = false;
    }
  }

  form.onsubmit = async (event) => {
    event.preventDefault();
    const payload = {
      prompt: prompt.value,
      nextAt: new Date(start.value).getTime(),
      intervalMinutes: Number(repeat.value),
    };
    const requestId = scheduleRequestId(form, { cwd: getCwd(), ...payload });
    if (await change('host/schedule/add', { ...payload, requestId })) {
      form.reset();
      editor.removeAttribute('open');
    }
  };
  setInterval(() => {
    if (!document.hidden && !$('#summaryPanel').hidden) void refresh();
  }, 5000);
  return refresh;
}
