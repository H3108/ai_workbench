import { createModelForm } from './model-form.js';
import { activatePage, browserZone, type PageFactory } from './operations.js';
import { tasksPage } from './tasks.js';
import { monitoringPage } from './monitoring.js';
import { automationPage } from './automation.js';
import { toError } from '../common/errors.js';
import type { WorkbenchStatus } from '../../shared/operations';
import type { Timer } from '../common/types';
import { loginPageUrl } from '../common/account-navigation.js';
import { mountImSettings } from './im-settings.js';
import { translate } from '../common/i18n.js';
import { codexInterfaceMark } from '../common/codex-brand.js';
import { mountFormValidation } from '../common/form-validation.js';
import { workbenchRequest } from './request.js';
import { root, find, view, control, setLabel, notice } from './workbench-view.js';
import { openDesktop, closeDesktop, copyDesktopField } from './desktop-connection.js';
import { mountAccountSession } from './account-session.js';
import { accountLabels, canOpenCodex as modelCanOpen, renderModelStatus } from './model-status.js';
import { confirmDialog } from '../common/confirm-dialog.js';
import { notify } from './notifications.js';
import { copyText } from './clipboard.js';

mountFormValidation((message, values) => translate(message, 'zh-CN', values));
for (const label of root.querySelectorAll('[data-time-zone]')) label.textContent = '时间以浏览器时区显示 · ' + browserZone;

view('codex-card-icon').innerHTML = codexInterfaceMark();
const apiKeyForm = view('api-key-form');
const apiKeyInput = find('#openai-api-key');
const customUrl = find('#custom-api-url');
const customModel = find('#custom-api-model');
const manualModel = find('#custom-api-manual-model');
const extraModels = find('#custom-api-extra-models');
const operationPages: Record<string, PageFactory> = {
  automation: automationPage,
  monitoring: monitoringPage,
  tasks: tasksPage,
};
const routePages: Record<string, string> = {
  '/': 'home',
  '/automation': 'automation',
  '/monitoring': 'monitoring',
  '/tasks': 'tasks',
  '/setup': 'setup',
  '/diagnostics': 'diagnostics',
  '/accounts': 'accounts',
};
const pageRoutes: Record<string, string> = {
  home: '/',
  automation: '/automation',
  monitoring: '/monitoring',
  tasks: '/tasks',
  setup: '/setup',
  diagnostics: '/diagnostics',
  accounts: '/accounts',
};
let setRobotsActive: ReturnType<typeof mountImSettings> | undefined;
let state: WorkbenchStatus | null = null;
let busy: string | null = null;
let pollTimer: Timer | undefined;
let actionVersion = 0;
let refreshVersion = 0;
let apiFormMode: string | null = null;
let modelFormDirty = false;
let verificationError = '';
let statusUnavailable = false;
let lastStatusRead: { at: number; durationMs: number } | null = null;
let renderedPath = '';

function api(path: string, options: RequestInit = {}) {
  return workbenchRequest(path, options, {
    network: '无法连接工作台。请检查网络后重试。',
    failure: status => status >= 500 ? '工作台服务暂时不可用。请稍后重试。' : '操作未完成。请重试。',
    invalid: '无法读取工作台响应。请刷新页面后重试。',
  });
}

function currentLocation() {
  return location.pathname + location.search + location.hash;
}

function notifyModelDraft(nextPath: string) {
  if (renderedPath.split(/[?#]/)[0] === '/setup' && nextPath.split(/[?#]/)[0] !== '/setup' && modelFormDirty)
    notify('未保存的模型设置已保留，返回模型设置即可继续编辑。', 'info');
}

function navigate(page: string, path = pageRoutes[page]) {
  if (currentLocation() !== path) {
    notifyModelDraft(path);
    history.pushState(null, '', path);
    render();
    if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
    else focusPage();
  }
}

function focusPage() {
  const heading = find('[data-page]:not([hidden]) h1');
  if (!heading) return;
  window.scrollTo({ top: 0 });
  heading.focus({ preventScroll: true });
}

const {customApiFeedback, setCustomApiModels, selectedCustomModel, renderCustomApi} = createModelForm({
  customUrl,customModel,manualModel,apiKeyInput,extraModels,control,view,notice,
  getState:()=>({gateway:state?.gateway,appServer:state?.appServer, busy,apiFormMode,statusUnavailable})
});
function showApiKeyForm(mode: string | null = null) {
  apiFormMode = mode;
  modelFormDirty = false;
  apiKeyForm.reset();
  notice('api-key-feedback', '');
  apiKeyForm.hidden = !mode;
  const custom = mode === 'custom';
  view('custom-api-fields').hidden = !custom;
  view('custom-model-fields').hidden = !custom;
  customUrl.required = custom;
  control('show-api-key').setAttribute('aria-expanded', String(mode === 'openai'));
  control('show-custom-api').setAttribute('aria-expanded', String(custom));
  view('api-key-label').textContent = custom ? '服务商 API Key' : 'OpenAI API Key';
  setCustomApiModels(null, custom ? state?.gateway?.model : '');
  customApiFeedback('');
  if (custom) {
    customUrl.value = state?.gateway?.baseUrl || '';
    extraModels.value = (state?.gateway?.extraModels ?? []).join('\n');
    customUrl.focus();
  } else if (mode) apiKeyInput.focus();
  render();
}

async function discardModelDraft() {
  return !modelFormDirty || await confirmDialog('模型设置有未保存的更改，确认放弃这些内容？', {
    title: '放弃未保存的设置', confirmLabel: '放弃更改', cancelLabel: '继续编辑',
  });
}

function render() {
  renderedPath = currentLocation();
  const page = routePages[location.pathname] || 'home';
  const heading = root.querySelector(`[data-page="${page}"] h1`);
  document.title = page === 'home' ? '云开发工作台' : `${heading?.textContent} · 云开发工作台`;
  find('.navigation').hidden = !state;
  view('login-page').href = loginPageUrl(location.pathname + location.search);
  view('boot').hidden = Boolean(state);
  for (const panel of root.querySelectorAll<HTMLElement>('[data-page]'))
    panel.hidden = !state || panel.dataset.page !== page;
  for (const button of root.querySelectorAll<HTMLElement>('.navigation [data-go]')) {
    if (button.dataset.go === page) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  activatePage(state ? operationPages[page] : undefined, find(`[data-page="${page}"]`), api, location.pathname + location.search);
  const showRobots = Boolean(state) && page === 'accounts';
  if (showRobots) setRobotsActive ??= mountImSettings(find('#chat-robots'));
  setRobotsActive?.(showRobots);
  if (!state) return;

  renderModelStatus(modelViewState(), renderCustomApi);
}

function modelViewState() {
  return { state, busy, apiFormMode, verificationError, statusUnavailable, lastStatusRead };
}

async function refresh({ initial = false } = {}) {
  const version = actionVersion;
  const request = ++refreshVersion;
  const started = performance.now();
  try {
    const result = await api('/api/workbench/status', { signal: AbortSignal.timeout(8000) });
    if (version !== actionVersion || request !== refreshVersion) return;
    if (state?.account !== result.account || result.model === 'ready') verificationError = '';
    state = result;
    lastStatusRead = { at: Date.now(), durationMs: Math.round(performance.now() - started) };
    statusUnavailable = false;
  } catch (cause) {
    const error = toError(cause);
    if (version !== actionVersion || request !== refreshVersion) return;
    if (error.status === 401) {
      state = null;
      location.replace(loginPageUrl(location.pathname + location.search));
      return;
    } else {
      statusUnavailable = true;
      if (initial) {
        setLabel(view('boot-message'), error.message, '');
        control('retry-status').hidden = false;
      }
    }
  }
  render();
}

function poll() {
  clearTimeout(pollTimer);
  if (document.hidden) return;
  const delay = state?.login || !state?.appServer || statusUnavailable ? 2000 : 15000;
  pollTimer = setTimeout(async () => {
    if (!busy && !document.hidden) await refresh({ initial: !state });
    poll();
  }, delay);
}

async function runAction(
  action: string,
  payload: Record<string,unknown> | undefined = undefined,
  { updateState = true, inline = false } = {},
) {
  if (busy) return;
  actionVersion += 1;
  if (action === 'verify') verificationError = '';
  if (action === 'login/api-key' || action === 'login/custom-api') notice('api-key-feedback', '');
  busy = action;
  render();
  try {
    const options: RequestInit = { method: 'POST' };
    if (payload) {
      options.headers = { 'content-type': 'application/json' };
      options.body = JSON.stringify(payload);
    }
    const result = await api(`/api/workbench/${action}`, options);
    if (updateState) {
      if (action === 'login' || action === 'login/api-key' || action === 'login/custom-api')
        verificationError = '';
      state = result;
      statusUnavailable = false;
    }
    return result;
  } catch (cause) {
    const error = toError(cause);
    if (error.status === 401) await refresh();
    else if ((action === 'login' || action === 'login/cancel') && state)
      state = { ...state, loginError: error.message };
    else if (action === 'login/custom-api/models' && error.status === 404) {
      customApiFeedback('当前版本无法获取模型列表。请更新工作台服务后重试。', 'bad');
    } else if (inline) customApiFeedback(error.message, 'bad');
    else if (action === 'verify') verificationError = error.message;
    else if (action === 'login/api-key' || action === 'login/custom-api')
      notice('api-key-feedback', error.message, 'bad');
  } finally {
    busy = null;
    render();
    poll();
  }
}

async function testCustomApi() {
  if (busy || !customUrl.reportValidity() || !apiKeyInput.reportValidity()) return;
  const preferred = selectedCustomModel() || state?.gateway?.model || '';
  customApiFeedback('正在获取模型列表…');
  const result = await runAction(
    'login/custom-api/models',
    {
      baseUrl: customUrl.value.trim(),
      apiKey: apiKeyInput.value.trim(),
    },
    { updateState: false, inline: true },
  );
  if (!result || apiFormMode !== 'custom') return;
  const normalizedInput = new URL(customUrl.value.trim()).href.replace(/\/+$/, '');
  const addedVersion = result.baseUrl === normalizedInput + '/v1';
  customUrl.value = result.baseUrl;
  setCustomApiModels(result.models, preferred);
  const message = result.models.length
    ? `已获取 ${result.models.length} 个模型，可从中选择默认模型。`
    : '服务商未返回可选模型。可手动填写默认模型和附加模型。';
  customApiFeedback(addedVersion ? `已为 Base URL 补全 /v1。 ${message}` : message);
  renderCustomApi();
}

function canOpenCodex() {
  return modelCanOpen(modelViewState());
}

function openCodex() {
  if (canOpenCodex()) location.assign('/codex');
}

const actions = {
  next: async () => {
    if (!state) return;
    if (
      statusUnavailable ||
      !state.appServer ||
      state.account == null ||
      ['timeout', 'failed'].includes(state.model) ||
      verificationError
    ) {
      navigate('diagnostics');
    } else if (accountLabels.has(state.account ?? '')) {
      await runAction('verify');
      if (location.pathname === '/' && document.activeElement === document.body) {
        control(canOpenCodex() ? 'open-codex' : 'next').focus();
      }
    } else {
      navigate('setup');
    }
  },
  'open-codex': openCodex,
  'retry-status': async () => {
    control('retry-status').hidden = true;
    setLabel(view('boot-message'), '正在加载工作台…', '');
    await refresh({ initial: true });
    poll();
  },
  start: openCodex,
  authorize: async () => {
    if (!await discardModelDraft()) return;
    showApiKeyForm();
    if (state && !state.login && state.account !== 'chatgpt') return runAction('login');
  },
  'show-api-key': async () => {
    if (await discardModelDraft()) showApiKeyForm(apiFormMode === 'openai' ? null : 'openai');
  },
  'show-custom-api': async () => {
    if (await discardModelDraft()) showApiKeyForm(apiFormMode === 'custom' ? null : 'custom');
  },
  'test-custom-api': testCustomApi,
  'hide-api-key': async () => {
    if (!await discardModelDraft()) return;
    const trigger = apiFormMode === 'custom' ? 'show-custom-api' : 'show-api-key';
    showApiKeyForm();
    control(trigger).focus();
  },
  'cancel-auth': () => runAction('login/cancel'),
  'copy-code': async () => {
    const code = view('device-code');
    try {
      await copyText(code.textContent);
      notice('device-copy-status', '设备码已复制。');
    } catch {
      const selection = getSelection();
      selection?.selectAllChildren(code);
      notice('device-copy-status', '设备码已选中，可手动复制。');
    }
  },
  'verify-setup': () => runAction('verify'),
  'verify-diagnostics': () => runAction('verify'),
  'open-diagnostics-codex': openCodex,
  'refresh-diagnostics': async () => {
    if (busy) return;
    actionVersion += 1;
    busy = 'diagnostics/refresh';
    render();
    await refresh();
    busy = null;
    render();
    poll();
  },
  'close-desktop': closeDesktop,
};

root.addEventListener('click', async (event) => {
  const target = event.target as Element;
  const link = target.closest<HTMLAnchorElement>('a[href]');
  const destination = link && new URL(link.href);
  if (link && destination?.origin === location.origin && routePages[destination.pathname]) {
    if (link.target || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    accountMenu.open = false;
    navigate(routePages[destination.pathname], destination.pathname + destination.search + destination.hash);
    return;
  }
  const button = target.closest('button');
  if (!button || button.disabled) return;
  const { action, go, desktop, copy } = button.dataset;
  if (go) navigate(go);
  else if (desktop) openDesktop(desktop, state?.desktop);
  else if (copy) await copyDesktopField(copy);
  else if (action) actions[action as keyof typeof actions]();
});
apiKeyForm.addEventListener('submit', async (event: Event) => {
  event.preventDefault();
  if (busy) return;
  const payload: { apiKey: string; model?: string; baseUrl?: string; extraModels?: string[] } = {
    apiKey: apiKeyInput.value.trim(),
  };
  const custom = apiFormMode === 'custom';
  if (custom) {
    const model = selectedCustomModel();
    if (!model) return;
    payload.baseUrl = customUrl.value.trim();
    payload.model = model;
    payload.extraModels = extraModels.value
      .split(/\r?\n/)
      .map((id: string) => id.trim())
      .filter(Boolean);
    const saved = await runAction('login/custom-api', payload);
    if (saved && apiFormMode === 'custom') {
      modelFormDirty = false;
      apiKeyInput.value = '';
      extraModels.value = (saved.gateway?.extraModels ?? []).join('\n');
      notice(
        'api-key-feedback',
        saved.model === 'ready'
          ? '第三方 API 配置已保存，可以打开 Codex。'
          : '第三方 API 配置已保存。下一步请验证模型连接。',
        'good',
      );
      renderCustomApi();
    }
    return;
  }
  if (await runAction('login/api-key', payload)) {
    showApiKeyForm();
    control('verify-setup').focus({ preventScroll: true });
  }
});
for (const field of [customUrl, apiKeyInput]) {
  field.addEventListener('input', () => {
    modelFormDirty = true;
    if (apiFormMode !== 'custom') return;
    setCustomApiModels(null, selectedCustomModel());
    customApiFeedback('');
    notice('api-key-feedback', '');
    renderCustomApi();
  });
}
for (const [field, event] of [
  [customModel, 'change'],
  [manualModel, 'input'],
  [extraModels, 'input'],
] as const) {
  field.addEventListener(event, () => {
    modelFormDirty = true;
    notice('api-key-feedback', '');
    renderCustomApi();
  });
}
const accountMenu = mountAccountSession(async () => {
  if (!await discardModelDraft()) return false;
  if (modelFormDirty) showApiKeyForm();
  return true;
});
window.addEventListener('popstate', () => {
  if (renderedPath === currentLocation()) return;
  notifyModelDraft(currentLocation());
  render();
  if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
  else focusPage();
});
window.addEventListener('beforeunload', (event) => {
  if (!modelFormDirty) return;
  event.preventDefault();
  event.returnValue = '';
});
document.addEventListener('visibilitychange', () => {
  clearTimeout(pollTimer);
  if (!document.hidden && !busy) void refresh({ initial: !state }).finally(poll);
});
document.querySelector('[data-boot-recovery]')?.remove();
await refresh({ initial: true });
poll();
