import { el, button, labels, link, statusTag, time, browserZone, type PageFactory } from './operations.js';
import type { AutomationPage, Schedule } from '../../shared/operations';
import { scheduleRequestId } from '../common/schedule-request.js';
import { confirmDialog } from '../common/confirm-dialog.js';

export const automationPage: PageFactory = (root, api, _refresh, act) => {
  const form = root.querySelector('form')!;
  const editor = root.querySelector<HTMLElement>('[data-editor]')!;
  const newSchedule = root.querySelector<HTMLButtonElement>('[data-new-schedule]')!;
  const closeSchedule = root.querySelector<HTMLButtonElement>('[data-close-schedule]')!;
  const save = form.querySelector<HTMLButtonElement>('[type=submit]')!;
  const advanced = form.querySelector('details')!;
  const list = root.querySelector<HTMLElement>('.op-list')!;
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  const zone = browserZone;
  let defaultProject = '';
  let editing: Schedule | null = null;
  let originalStart = '';
  const post = (payload: object) =>
    api('/api/automation', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  const zoneNote = root.querySelector<HTMLElement>('[data-zone]')!;
  const editorTitle = root.querySelector('#schedule-editor-title')!;
  function localInput(at: number | null) {
    if (at === null) return '';
    const date = new Date(at);
    return new Date(at - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }
  const toggle = () => {
    const interval = field('intervalMinutes');
    interval.disabled = field('cadence').value !== 'interval';
    interval.parentElement!.hidden = interval.disabled;
  };
  field('cadence').onchange = toggle;
  for (const input of advanced.querySelectorAll('input')) {
    input.oninvalid = () => { advanced.open = true; };
  }
  toggle();
  function setEditor(open: boolean) {
    editor.hidden = !open;
    newSchedule.setAttribute('aria-expanded', String(open));
    if (open) field('name').focus();
    else if (!root.hidden) newSchedule.focus();
  }
  function resetForm() {
    editing = null;
    originalStart = '';
    form.reset();
    editorTitle.textContent = '新建计划';
    field('start').required = true;
    zoneNote.textContent = '执行时间按照浏览器时区（' + zone + '）安排。';
    field('cwd').value = defaultProject;
    advanced.open = false;
    toggle();
  }
  resetForm();
  newSchedule.onclick = () => {
    if (editor.hidden || editing) resetForm();
    setEditor(true);
  };
  function edit(job: Schedule) {
    resetForm();
    editing = job;
    editorTitle.textContent = '编辑计划';
    originalStart = localInput(job.nextAt);
    field('start').value = originalStart;
    field('start').required = false;
    for (const [name, value] of Object.entries({
      name: job.name || job.prompt.slice(0, 70), cwd: job.cwd, prompt: job.prompt,
      cadence: job.cadence, intervalMinutes: job.intervalMinutes || 60,
      permission: job.permission, model: job.model, timeoutMinutes: job.timeoutMinutes, dailyLimit: job.dailyLimit,
    })) field(name).value = String(value);
    field('enabled').checked = Boolean(job.enabled);
    advanced.open = Boolean(job.model || job.timeoutMinutes !== 30 || job.dailyLimit !== 24);
    zoneNote.textContent = '原计划时区为 ' + job.zone + '。修改时间或重复周期将按浏览器时区（' + zone + '）重新安排。';
    toggle();
    setEditor(true);
    editor.scrollIntoView({ block: 'start' });
  }
  closeSchedule.onclick = () => {
    resetForm();
    setEditor(false);
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (save.disabled) return;
    const payload = Object.fromEntries(new FormData(form));
    const job = editing;
    const changedTiming = !job || field('start').value !== originalStart || payload.cadence !== job.cadence ||
      (payload.cadence === 'interval' && Number(payload.intervalMinutes) !== job.intervalMinutes);
    if (changedTiming && !field('start').value) {
      field('start').required = true;
      field('start').reportValidity();
      return;
    }
    if (payload.permission === 'workspace-write' &&
        !await confirmDialog('此计划可以修改项目内的文件。确认允许写入？', { confirmLabel: '允许写入' })) return;
    void act(async () => {
      const body = {
        ...payload,
        action: job ? 'edit' : 'add',
        enabled: field('enabled').checked,
        zone,
        ...(changedTiming && { nextAt: new Date(field('start').value).getTime() }),
        ...(job && { id: job.id, cwd: job.cwd, newCwd: payload.cwd, revision: job.revision, runId: job.runId }),
      };
      const controls = form.querySelectorAll<HTMLInputElement>('input:enabled, select:enabled, textarea:enabled, button:enabled');
      for (const control of controls) control.disabled = true;
      try {
        await post(job ? body : { ...body, requestId: scheduleRequestId(form, body) });
        resetForm();
        setEditor(false);
        previous = '';
      } finally {
        for (const control of controls) control.disabled = false;
        toggle();
      }
    });
  };
  let previous = '';
  const modelMessages = {
    disconnected: 'Codex 正在重连，到期任务将等待连接恢复。',
    'needs-account': '配置模型后，计划才能执行。',
    unchecked: '计划到期时会自动检查模型连接。',
    checking: '正在验证模型连接，到期任务在验证通过后执行。',
    timeout: '模型连接验证超时，到期任务正在等待。连续失败三次后请手动验证。',
    failed: '模型连接验证失败，到期任务正在等待。请检查模型设置。',
    ready: '',
  };
  return async () => {
    const data = await api<AutomationPage>('/api/automation');
    const signature = JSON.stringify(data);
    if (previous === signature) return;
    previous = signature;
    root.querySelector<HTMLElement>('[data-model-hint]')!.hidden = data.ready;
    root.querySelector('[data-model-state]')!.textContent = modelMessages[data.modelState];
    root.querySelector('datalist')!.replaceChildren(...data.projects.map((p) => new Option(p, p)));
    defaultProject = data.projects[0] ?? '';
    if (!field('cwd').value) field('cwd').value = defaultProject;
    const focused = document.activeElement instanceof HTMLElement && list.contains(document.activeElement)
      ? document.activeElement : null;
    const focusedRowId = focused?.closest('article')?.id;
    list.replaceChildren();
    if (!data.schedules.length) {
      const empty = el('div', '', 'op-empty muted');
      empty.append(el('p', '还没有执行计划。创建计划后，Codex 会在指定时间自动执行。'));
      list.append(empty);
    }
    for (const job of data.schedules) {
      const row = el('article');
      row.id = 'plan-' + job.id;
      const running = ['running', 'starting', 'unconfirmed', 'approval', 'cancelling'].includes(job.status);
      const status = { pending: '待执行', starting: '启动中', unconfirmed: '待核对', ...labels }[job.status];
      const cadence = {
        once: '仅一次',
        hourly: '每小时',
        daily: '每天',
        weekly: '每周',
        interval: '每 ' + job.intervalMinutes + ' 分钟',
      }[job.cadence];
      const next = job.nextAt === null ? '暂无后续安排' : time(job.nextAt);
      const head = el('div', '', 'op-bar op-between');
      const badges = el('div', '', 'op-bar');
      if (job.enabled || job.status !== 'pending') badges.append(statusTag(status, job.status));
      if (!job.enabled && job.nextAt !== null) badges.append(el('span', '已暂停', 'tag'));
      const title = el('h3', job.name || job.prompt.slice(0, 70));
      title.id = row.id + '-title';
      title.tabIndex = -1;
      head.append(title, badges);
      row.append(head);
      if (job.prompt !== job.name) row.append(el('p', job.prompt, 'op-text'));
      row.append(el(
        'p',
        job.cwd +
          ' · ' +
          (job.permission === 'read-only' ? '只读' : '允许写入') +
          ' · ' +
          (job.model || '默认模型'),
        'small muted',
      ));
      const meta = el('p', '', 'schedule-meta small muted');
      meta.append(
        el('span', cadence), ' ',
        el('span', `每日最多 ${job.dailyLimit} 次`), ' ',
        el('span', `超时 ${job.timeoutMinutes} 分钟`), ' ',
        el('span', job.nextAt === null ? next : `下次执行 ${next}`),
        el('span', `计划时区 ${job.zone}`),
      );
      row.append(meta);
      if (job.note) row.append(el('p', job.note, 'small'));
      const actions = el('div', '', 'op-bar schedule-actions');
      function addAction(name: string, control: HTMLElement) {
        control.id = row.id + '-' + name;
        actions.append(control);
      }
      const change = (action: string) =>
        void act(async () => {
          await post({ action, id: job.id, cwd: job.cwd, enabled: !job.enabled, runId: job.runId });
        });
      if (job.nextAt) addAction('enable', button(job.enabled ? '暂停' : '启用', () => change('set-enabled')));
      const run = button('立即执行', async () => {
        if (await confirmDialog('现在执行一次？这将调用模型，可能产生费用。', { confirmLabel: '立即执行', danger: false })) change('run');
      });
      run.classList.add('schedule-run');
      run.disabled = running || !data.ready;
      addAction('run', run);
      addAction('records', link('执行记录', '/tasks?scheduleId=' + encodeURIComponent(job.id)));
      if (job.threadId) addAction('conversation', link('打开对话', '/codex?thread=' + encodeURIComponent(job.threadId)));
      if (job.status === 'unconfirmed')
        addAction('resolve',
          button('确认已结束', async () => {
            if (await confirmDialog('请先核实原对话已结束。此操作仅解除阻塞并暂停计划，不会停止实际执行。', { confirmLabel: '确认已结束' })) change('resolve');
          }),
        );
      if (!running) {
        addAction('edit', button('编辑', () => edit(job)));
        const remove = button('删除', async () => {
          if (await confirmDialog('删除此计划并保留已有执行记录？', { confirmLabel: '删除' })) change('remove');
        });
        remove.classList.add('schedule-remove');
        addAction('remove', remove);
      }
      row.append(actions);
      list.append(row);
    }
    if (focusedRowId) {
      const control = focused?.id ? document.getElementById(focused.id) : null;
      const target = control && !control.matches(':disabled') ? control : document.getElementById(focusedRowId + '-title');
      target?.focus({ preventScroll: true });
    }
  };
};
