import { el } from './operations.js';
import { notify } from './notifications.js';
import { copyText } from './clipboard.js';

interface Group {
  chatId: string;
  label: string;
  confirmed: boolean | number;
  cwd?: string;
}

export type ImProject = { cwd: string; name: string };

export interface BotGroups {
  platform: string;
  state: string;
  ownerBound: boolean;
  groups: Group[];
  projects?: ImProject[];
  projectless?: boolean;
}

export function mountImGroups(
  dialog: HTMLDialogElement,
  change: (button: HTMLButtonElement, platform: string, method: 'PUT' | 'DELETE',
    data: { chatId: string; label?: string; cwd?: string }) => Promise<void>,
) {
  const find = <T extends HTMLElement = HTMLElement>(selector: string) => dialog.querySelector<T>(selector)!;
  const title = find('[data-im-group-title]');
  const progress = find('[data-im-group-progress]');
  const command = find('[data-im-group-command]');
  const copy = find<HTMLButtonElement>('[data-im-group-copy]');
  const pendingList = find('[data-im-group-pending-list]');
  const boundList = find('[data-im-group-bound-list]');
  const pendingSection = find('[data-im-group-pending]');
  const empty = find('[data-im-group-empty]');
  const close = find<HTMLButtonElement>('[data-im-group-close]');
  let current: BotGroups | undefined;
  let signature = '';
  let removing = '';
  let editingProject = '';

  function action(label: string, control: string, style: string) {
    const button = el('button', label, style);
    button.type = 'button';
    button.dataset.groupControl = control;
    return button;
  }

  function setRemoving(chatId: string) {
    removing = chatId;
    if (current) update(current);
  }

  function renderList(bot: BotGroups) {
    const drafts = new Map(
      [...pendingList.querySelectorAll('input')].map(input => [input.closest('li')?.dataset.groupId, input.value]),
    );
    const projectDrafts = new Map(
      [...boundList.querySelectorAll('select')].map(select => [select.closest('li')?.dataset.groupId, select.value]),
    );
    pendingList.replaceChildren();
    boundList.replaceChildren();
    for (const group of bot.groups) {
      const row = el('li', '', 'im-group-row');
      row.dataset.groupId = group.chatId;
      const heading = el('div', '', 'im-group-identity');
      const name = group.label && group.label !== group.chatId ? group.label : '';
      heading.append(el('strong', name || '未命名群聊'), el('code', group.chatId));
      const projects = bot.projects ?? [];
      if (group.confirmed && (group.cwd || bot.projectless)) {
        heading.append(el('span', group.cwd ? projects.find(project => project.cwd === group.cwd)?.name ?? group.cwd : '无项目', 'small muted'));
      }
      row.append(heading);
      if (!group.confirmed) {
        const form = el('form', '', 'im-group-bind');
        const alias = el('label', '群名称（选填）', 'small');
        const input = el('input');
        input.type = 'text';
        input.maxLength = 80;
        input.dataset.groupControl = 'name';
        input.value = drafts.get(group.chatId) ?? name;
        alias.append(input);
        const button = action('确认绑定', 'bind', 'primary');
        button.type = 'submit';
        form.onsubmit = event => {
          event.preventDefault();
          void change(button, bot.platform, 'PUT', { chatId: group.chatId, label: input.value.trim() });
        };
        form.append(alias, button);
        row.append(form);
      } else if (removing === group.chatId) {
        const confirmation = el('div', '', 'im-group-release');
        const actions = el('div', '', 'actions');
        const cancel = action('取消', 'cancel', 'im-group-quiet');
        const confirm = action('确认解除', 'confirm-release', 'im-group-danger');
        cancel.onclick = () => setRemoving('');
        confirm.onclick = () => {
          void change(confirm, bot.platform, 'DELETE', { chatId: group.chatId });
        };
        actions.append(cancel, confirm);
        confirmation.append(el('p', '解除后，机器人将停止受理这个群的新任务。', 'small muted'), actions);
        row.append(confirmation);
      } else {
        const button = action('解除绑定', 'release', 'im-group-quiet');
        button.onclick = () => setRemoving(group.chatId);
        const actions = el('div', '', 'actions im-group-actions');
        if ((bot.projectless && projects.length > 0) || projects.length > 1 || (group.cwd && !projects.some(project => project.cwd === group.cwd))) {
          const edit = action('项目', 'project', 'im-group-quiet');
          edit.onclick = () => {
            editingProject = editingProject === group.chatId ? '' : group.chatId;
            if (current) update(current);
          };
          actions.append(edit);
        }
        actions.append(button);
        row.append(actions);
        if (editingProject === group.chatId) {
          const form = el('form', '', 'im-group-bind');
          const label = el('label', '执行项目', 'small');
          const select = el('select');
          select.dataset.groupControl = 'project-select';
          if (bot.projectless) select.append(new Option('无项目', ''));
          for (const project of projects) {
            const option = el('option', `${project.name} · ${project.cwd}`);
            option.value = project.cwd;
            select.append(option);
          }
          if (group.cwd && projects.some(project => project.cwd === group.cwd)) select.value = group.cwd;
          const draft = projectDrafts.get(group.chatId);
          if (draft !== undefined && [...select.options].some(option => option.value === draft)) select.value = draft;
          label.append(select);
          const save = action('保存项目', 'save-project', 'primary');
          save.type = 'submit';
          form.onsubmit = event => {
            event.preventDefault();
            void change(save, bot.platform, 'PUT', { chatId: group.chatId, cwd: select.value });
          };
          form.append(label, save);
          row.append(form);
        }
      }
      (group.confirmed ? boundList : pendingList).append(row);
    }
    pendingSection.hidden = !pendingList.childElementCount;
    empty.hidden = Boolean(boundList.childElementCount);
  }

  function update(bot: BotGroups) {
    if (!dialog.open || current?.platform !== bot.platform) return;
    if (!bot.ownerBound) {
      dialog.close();
      return;
    }
    current = bot;
    if (removing && !bot.groups.some(group => group.confirmed && group.chatId === removing)) removing = '';
    const count = bot.groups.filter(group => !group.confirmed).length;
    const message = count
      ? `收到 ${count} 个群聊请求，请在下方确认。`
      : bot.state === 'online' ? '等待新的群聊请求，收到后会自动显示。' : '机器人重新连接后即可接收群聊请求。';
    if (progress.textContent !== message) progress.textContent = message;
    const next = JSON.stringify([bot.groups, bot.projects, bot.projectless, removing, editingProject]);
    if (signature === next) return;
    signature = next;
    const focus = document.activeElement as HTMLElement | null;
    const focusedRow = focus?.closest<HTMLElement>('.im-group-row');
    renderList(bot);
    if (focusedRow && !focusedRow.isConnected) {
      const row = Array.from(pendingList.children).concat(Array.from(boundList.children))
        .find(child => (child as HTMLElement).dataset.groupId === focusedRow.dataset.groupId);
      const controls = [...(row?.querySelectorAll<HTMLElement>('[data-group-control]') ?? [])];
      const nextControl = controls.find(control => control.dataset.groupControl === focus?.dataset.groupControl)
        ?? controls[0] ?? close;
      nextControl.focus({ preventScroll: true });
      if (focus instanceof HTMLInputElement && nextControl instanceof HTMLInputElement) {
        nextControl.setSelectionRange(focus.selectionStart, focus.selectionEnd);
      }
    }
  }

  close.onclick = () => dialog.close();
  dialog.addEventListener('close', () => { current = undefined; removing = ''; editingProject = ''; });
  copy.onclick = async () => {
    try {
      await copyText(command.textContent ?? '');
      notify('指令已复制。');
    } catch {
      const selection = window.getSelection();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(command);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      notify(selection ? '指令已选中，可手动复制。' : '可手动复制「绑定此群」。', 'info');
    }
  };
  return {
    update,
    open(bot: BotGroups, name: string) {
      current = bot;
      removing = '';
      editingProject = '';
      signature = '';
      pendingList.replaceChildren();
      boundList.replaceChildren();
      title.textContent = `${name}群聊`;
      dialog.showModal();
      update(bot);
    },
  };
}
