import { toError } from '../common/errors.js';
import { confirmDialog } from '../common/confirm-dialog.js';
import type { AgentData } from '../common/types';
import { mountImGroups, type BotGroups, type ImProject } from './im-groups.js';
import { notify } from './notifications.js';
import { copyText } from './clipboard.js';
import { mountImConversations } from './im-conversations.js';
import { platforms } from './platforms.js';
import { workbenchRequest } from './request.js';
import { modelStatuses, time } from './operations.js';
import type { ScheduleModelState } from '../../shared/operations';
import { translate } from '../common/i18n.js';

const states: Record<string, string> = {
  unconfigured: '未配置',
  paused: '已暂停',
  connecting: '连接中',
  online: '已连接',
  waiting: '等待重连',
};

async function request(path = '', method = 'GET', data?: AgentData) {
  return workbenchRequest(`/api/im${path}`, {
    method,
    signal: AbortSignal.timeout(method === 'GET' ? 8000 : 20000),
    ...(data ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) } : {}),
  }, {
    network: '无法连接机器人服务。请检查网络后重试。',
    failure: () => '机器人服务暂时不可用。请重试。',
  });
}

export function mountImSettings(section: HTMLElement) {
  const find = (selector: string) => section.querySelector<HTMLElement>(selector)!;
  const cards = new Map<string, ReturnType<typeof createCard>>();
  const conversations = mountImConversations(find('[data-im-tasks]'), find('[data-im-empty]'));
  const feedback = find('[data-im-feedback]');
  const updated = find('[data-im-updated]');
  const workspace = find('[data-im-workspace]');
  const workspaceName = find('[data-im-project-name]');
  const projectPath = find('[data-im-project]');
  const unassigned = find('[data-im-unassigned]');
  let busy = false;
  let refreshing = false;
  let refreshVersion = 0;
  let refreshFailed = false;
  let lastSnapshot = '';
  let unchangedReads = 0;
  let lastRead: number | null = null;
  const groups = mountImGroups(section.querySelector<HTMLDialogElement>('#im-group-dialog')!,
    (button, platform, method, data) => update(button, async () => {
      render(await request(`/${platform}/group`, method, data));
      notify(method === 'PUT' ? (data.cwd !== undefined ? '群聊执行项目已更新。' : '群聊已绑定，可以发送任务。') : '群聊绑定已解除。');
    }),
  );

  function showRefreshError(message: string) {
    feedback.textContent = message;
    feedback.dataset.tone = 'bad';
    feedback.hidden = !message;
    if (message) updated.textContent = lastRead
      ? '更新失败 · 上次成功读取 ' + time(lastRead)
      : '暂时无法读取机器人状态，请刷新。';
  }

  function createCard(platform: string, info: AgentData) {
    const card = section.querySelector('template')!.content.firstElementChild!.cloneNode(true) as HTMLElement;
    card.dataset.imPlatform = platform;
    const field = <S extends string>(name: S) =>
      card.querySelector<
        S extends 'guide'
          ? HTMLAnchorElement
          : S extends 'pair' | 'copy-code' | 'remove' | 'manage-groups'
            ? HTMLButtonElement
            : S extends 'code'
              ? HTMLInputElement
              : S extends 'code-label' ? HTMLLabelElement : HTMLElement
      >(`[data-im-field="${name}"]`)!;
    const form = card.querySelector<HTMLFormElement>('form')!;
    const save = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
    let expiry: number | undefined;
    function clearPairing(expired = false) {
      window.clearInterval(expiry);
      field('code').value = '';
      field('code-block').hidden = true;
      field('code-expired').hidden = !expired;
      field('pair').textContent = expired ? '重新生成绑定指令' : '生成绑定指令';
    }
    field('title').textContent = info.name;
    field('app-label').textContent = info.app;
    field('secret-label').textContent = info.secret;
    field('code').id = `im-${platform}-pairing-code`;
    field('code-label').htmlFor = field('code').id;
    field('guide').href = info.guide;
    field('guide').textContent = `${info.name}开放平台`;
    form.onsubmit = (event: Event) => {
      event.preventDefault();
      void update(save, async () => {
        const config = {
          appId: (form.elements.namedItem('appId') as HTMLInputElement).value,
          secret: (form.elements.namedItem('secret') as HTMLInputElement).value,
        };
        render(await request(`/${platform}`, 'PUT', config));
        (form.elements.namedItem('secret') as HTMLInputElement).value = '';
        notify('机器人设置已保存。');
      });
    };
    field('remove').onclick = async () => {
      if (!await confirmDialog('断开机器人并解除该机器人的所有者和群聊绑定？', { confirmLabel: '断开机器人' })) return;
      void update(field('remove') as HTMLButtonElement, async () => {
        render(await request(`/${platform}`, 'DELETE'));
        form.reset();
        clearPairing();
        notify('机器人已断开。');
      });
    };
    field('pair').onclick = () =>
      void update(field('pair') as HTMLButtonElement, async () => {
        const { command, expiresIn = 600 } = await request(`/${platform}/pairing`, 'POST');
        clearPairing();
        if (section.closest('[hidden]')) return;
        const code = field('code');
        code.value = command;
        field('code-block').hidden = false;
        field('pair').textContent = '重新生成绑定指令';
        const expiresAt = Date.now() + expiresIn * 1000;
        const tick = () => {
          const remaining = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
          if (!remaining) {
            clearPairing(true);
            return;
          }
          field('code-clock').textContent = '剩余有效时间 ' + Math.floor(remaining / 60) + ':' + String(remaining % 60).padStart(2, '0');
        };
        expiry = window.setInterval(tick, 1000);
        tick();
        code.focus();
        code.select();
      });
    field('copy-code').onclick = async () => {
      const code = field('code');
      try {
        await copyText(code.value);
        notify('绑定指令已复制。请将指令发给机器人。');
      } catch {
        code.focus();
        code.select();
        notify('绑定指令已选中，可手动复制。', 'info');
      }
    };
    find('[data-im-bots]').append(card);
    return { field, form, save, clearPairing, storedId: null as string | null };
  }

  function updateBot(bot: BotGroups & { appId: string; message: string; delivery?: { pending: number; retrying: number } }, modelState?: ScheduleModelState) {
    const card = cards.get(bot.platform);
    if (!card) return;
    const { field, form } = card;
    const unbound = bot.state === 'online' && !bot.ownerBound;
    field('state').textContent = unbound ? '已连接，待绑定' : states[bot.state];
    field('state').dataset.tone = unbound ? 'warn' : bot.state === 'online' ? 'good' : '';
    field('owner-state').textContent = bot.ownerBound ? '已绑定' : '未绑定';
    field('owner-state').dataset.tone = bot.ownerBound ? 'good' : '';
    const model = modelState ? modelStatuses[modelState] : undefined;
    field('model-state').textContent = model?.[0] ?? '待确认';
    field('model-state').dataset.tone = model?.[1] ?? '';
    const hint = bot.state === 'online' && bot.ownerBound
      ? modelState === 'ready' ? '连接与绑定已就绪，可以通过机器人提交任务。' : '请在模型设置中确认模型连接后提交任务。'
      : '';
    field('readiness-hint').textContent = hint;
    field('readiness-hint').hidden = !hint;
    const message = translate(bot.message || '', 'zh-CN') || (unbound
      ? '请私聊机器人发送最新生成的完整绑定指令。同一应用请只在一个工作台保持连接。' : '');
    field('message').textContent = message;
    field('message').hidden = !message;
    card.save.hidden = bot.state === 'paused';
    const delivery = field('delivery');
    const pending = bot.delivery?.pending ?? 0;
    const retries = bot.delivery?.retrying ?? 0;
    delivery.textContent = pending ? `${pending} 条通知待发送${retries ? ` · ${retries} 条正在重试` : ''}` : '';
    delivery.hidden = !pending;
    field('remove').hidden = !bot.appId;
    field('pairing').hidden = !bot.appId || bot.ownerBound || bot.state === 'paused';
    field('pair').disabled = !unbound;
    field('group-summary').hidden = !bot.ownerBound;
    if (bot.ownerBound || card.storedId !== bot.appId || bot.state === 'paused')
      card.clearPairing();
    if (card.storedId !== bot.appId) {
      (form.elements.namedItem('appId') as HTMLInputElement).value = bot.appId;
      card.storedId = bot.appId;
    }
    const bound = bot.groups.filter(group => group.confirmed).length;
    const pendingGroups = bot.groups.length - bound;
    field('group-count').textContent = pendingGroups ? `已绑定 ${bound} 个 · ${pendingGroups} 个待确认` : `已绑定 ${bound} 个群聊`;
    field('manage-groups').textContent = bot.groups.length ? '管理群聊' : '绑定群聊';
    field('manage-groups').onclick = () => groups.open(bot, platforms[bot.platform as keyof typeof platforms].name);
    groups.update(bot);
  }

  function render(snapshot: AgentData) {
    if (projectPath.textContent !== snapshot.project) {
      projectPath.textContent = snapshot.project;
      workspaceName.textContent = snapshot.project?.split(/[/\\]/).filter(Boolean).at(-1) || snapshot.project;
    }
    workspace.hidden = !snapshot.project;
    unassigned.hidden = !snapshot.unassigned;
    unassigned.textContent = snapshot.unassigned
      ? `${snapshot.unassigned} 条旧任务缺少项目归属，请核对后重新提交。`
      : '';
    lastRead = Date.now();
    updated.textContent = '更新于 ' + time(lastRead);
    for (const bot of snapshot.bots) updateBot({ ...bot, projects: snapshot.projects as ImProject[] | undefined, projectless: snapshot.projectless === true }, snapshot.modelState);
    conversations(snapshot.conversations ?? [], snapshot.projects ?? []);
  }

  async function update(button: HTMLButtonElement, run: () => Promise<unknown>) {
    if (busy) {
      notify('另一项机器人操作正在处理，请稍后重试。', 'info');
      return;
    }
    busy = true;
    const wasDisabled = button.disabled;
    refreshVersion++;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    try {
      await run();
    } catch (cause) {
      const error = toError(cause);
      notify(error.message, 'bad');
    } finally {
      busy = false;
      button.removeAttribute('aria-busy');
      button.disabled = wasDisabled;
    }
  }

  const refreshButton = find('[data-im-refresh]') as HTMLButtonElement;
  async function refresh(manual = false) {
    if (busy || refreshing) return;
    const version = ++refreshVersion;
    refreshing = true;
    if (manual) {
      refreshButton.disabled = true;
      refreshButton.textContent = '正在刷新…';
    }
    try {
      const snapshot = await request();
      if (version !== refreshVersion) return;
      const signature = JSON.stringify(snapshot);
      unchangedReads = signature === lastSnapshot ? Math.min(unchangedReads + 1, 2) : 0;
      lastSnapshot = signature;
      render(snapshot);
      if (refreshFailed) showRefreshError('');
      if (manual) notify('机器人状态已刷新。');
      refreshFailed = false;
    } catch (cause) {
      if (version !== refreshVersion) return;
      const error = toError(cause);
      refreshFailed = true;
      showRefreshError(error.message);
      if (manual) notify(error.message, 'bad');
    } finally {
      refreshing = false;
      refreshButton.disabled = false;
      refreshButton.textContent = '刷新状态';
    }
  }
  for (const [platform, info] of Object.entries(platforms)) cards.set(platform, createCard(platform, info));
  refreshButton.onclick = () => {
    if (busy || refreshing) notify('正在更新机器人状态，请稍候。', 'info');
    else void refresh(true);
  };
  let timer: number | undefined;
  let active = false;
  let pollRevision = 0;
  function syncPolling() {
    const version = ++pollRevision;
    window.clearTimeout(timer);
    if (!active || document.hidden) return;
    void refresh().finally(() => {
      if (version === pollRevision && active && !document.hidden)
        timer = window.setTimeout(syncPolling, refreshFailed ? 4000 : 4000 * 2 ** unchangedReads);
    });
  }
  document.addEventListener('visibilitychange', syncPolling);
  return (visible: boolean) => {
    if (active === visible) return;
    active = visible;
    if (!active) {
      for (const card of cards.values()) {
        card.clearPairing();
        (card.form.elements.namedItem('secret') as HTMLInputElement).value = '';
      }
    }
    syncPolling();
  };
}
