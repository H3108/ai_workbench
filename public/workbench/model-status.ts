import type { WorkbenchStatus } from '../../shared/operations';
import { renderDiagnostics, modelFailureHint } from './diagnostics.js';
import { root, find, view, control, setLabel, notice } from './workbench-view.js';
import { time } from './operations.js';

type ModelViewState = {
  state: WorkbenchStatus | null;
  busy: string | null;
  apiFormMode: string | null;
  verificationError: string;
  statusUnavailable: boolean;
  lastStatusRead: { at: number; durationMs: number } | null;
};

const statuses: Record<string, string[]> = {
  unchecked: ['待验证', '发送一次模型请求，确认当前连接可用。'],
  checking: ['正在验证', '正在等待模型响应。'],
  ready: ['验证通过', '模型已响应，可以打开 Codex。'],
  timeout: ['验证超时', '模型响应超时。请检查网络后重试。'],
  failed: ['验证失败', '请检查服务器能否访问 OpenAI，并确认 ChatGPT 账号可使用 Codex。'],
};
export const accountLabels = new Map([
  ['chatgpt', 'ChatGPT 账号'],
  ['apiKey', 'OpenAI API Key'],
  ['customApi', '第三方 API'],
]);

export function canOpenCodex({ state, busy, verificationError, statusUnavailable }: ModelViewState) {
  return Boolean(
    state?.appServer &&
    accountLabels.has(state.account ?? '') &&
    state.model === 'ready' &&
    !busy &&
    !verificationError &&
    !statusUnavailable,
  );
}

export function renderModelStatus(modelView: ModelViewState, renderCustomApi: () => void) {
  const { state, busy, apiFormMode, verificationError, statusUnavailable, lastStatusRead } = modelView;
  if (!state) return;
  const usesApiKey = state.account === 'apiKey';
  const usesCustomApi = state.account === 'customApi';
  const authorized = accountLabels.has(state.account ?? '');
  const modelState = busy === 'verify' ? 'checking' : state.model;
  const reachable = state.appServer && !statusUnavailable;
  const modelReady = authorized && modelState === 'ready';
  const modelFailed = ['timeout', 'failed'].includes(modelState) || Boolean(verificationError);
  const [label, defaultDiagnosis] = statuses[modelState] || statuses.unchecked;
  const providerDiagnosis =
    usesCustomApi && modelState === 'failed'
      ? '请检查填写的 Base URL、API Key 和模型 ID，并确认服务商支持 Responses API。'
      : usesApiKey && modelState === 'failed'
        ? '请检查 API Key 的模型权限和账户额度。'
        : defaultDiagnosis;
  const diagnosis =
    verificationError || modelFailureHint(state.verification?.httpStatus, usesCustomApi, state.verification?.reason) || providerDiagnosis;
  const status = statusUnavailable
    ? '状态待确认'
    : !reachable
      ? '服务不可用'
      : !authorized
        ? '未配置'
        : verificationError
          ? '验证失败'
          : label;
  const tone = statusUnavailable
    ? 'warn'
    : !reachable || modelFailed
      ? 'bad'
      : modelReady
        ? 'good'
        : modelState === 'checking'
          ? 'warn'
          : '';
  for (const item of root.querySelectorAll<HTMLElement>('[data-model-status]')) setLabel(item, status, tone);

  const canOpen = canOpenCodex(modelView);
  control('open-codex').disabled = !canOpen;
  view('next-panel').hidden = canOpen;
  find('[data-go="coding"]').hidden = !canOpen;
  view('setup-actions').hidden = !canOpen;
  let next = ['连接 Codex', '配置并验证模型连接后，即可打开网页版。', '前往模型设置'];
  if (statusUnavailable) next = ['无法读取连接状态', '请在连接诊断中重新获取服务状态。', '查看连接诊断'];
  else if (!reachable) next = ['Codex 服务暂时不可用', '请在连接诊断中查看服务状态。', '查看连接诊断'];
  else if (state.account == null)
    next = ['模型连接状态待确认', '请在连接诊断中重新读取模型配置。', '查看连接诊断'];
  else if (modelFailed) {
    const title = modelState === 'timeout' ? '模型连接验证超时' : '模型连接验证失败';
    next = [title, '连接诊断会显示问题原因和处理建议。', '查看连接诊断'];
  } else if (modelState === 'checking') next = ['正在验证模型连接', statuses.checking[1], '正在验证…'];
  else if (authorized) next = ['模型连接待验证', statuses.unchecked[1], '验证模型连接'];
  const nextButton = control('next');
  setLabel(view('next-title'), next[0], '');
  setLabel(view('next-description'), next[1], '');
  nextButton.textContent = next[2];
  nextButton.disabled = Boolean(busy) || (reachable && modelState === 'checking');
  const currentConnection = [accountLabels.get(state.account ?? ''), usesCustomApi && state.gateway?.model]
    .filter(Boolean)
    .join(' · ');
  setLabel(view('auth-mode'), authorized ? `当前使用 ${currentConnection}` : '尚未配置连接', '');
  const platform = state.runtime?.platform;
  const system = platform === 'linux' ? 'Linux' : platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : platform;
  setLabel(view('home-host'), statusUnavailable ? '待确认' : [state.runtime?.hostname, system].filter(Boolean).join(' · ') || '待确认', '');
  setLabel(view('home-provider'), statusUnavailable ? '待确认' : currentConnection || '尚未配置', '');
  setLabel(view('home-verified'), statusUnavailable ? '待确认' :
    modelState === 'checking' ? '正在验证' : state.verification ? time(Date.parse(state.verification.finishedAt)) : '暂无记录', '');
  const selected =
    apiFormMode ||
    (state.login || (!authorized && state.loginError) || busy === 'login'
      ? 'chatgpt'
      : usesCustomApi
        ? 'custom'
        : usesApiKey
          ? 'openai'
          : state.account);
  for (const [method, action] of [
    ['chatgpt', 'authorize'],
    ['openai', 'show-api-key'],
    ['custom', 'show-custom-api'],
  ]) {
    const button = control(action);
    button.disabled = !reachable || Boolean(busy);
    button.dataset.selected = String(selected === method);
  }
  renderCustomApi();
  const authorizationOpen = Boolean(state.login) && !apiFormMode;
  view('authorization').hidden = !authorizationOpen;
  control('authorize').setAttribute('aria-expanded', String(authorizationOpen));
  if (state.login) {
    if (view('device-code').textContent !== state.login.code) {
      view('device-code').textContent = state.login.code;
      notice('device-copy-status', '');
    }
    view('device-url').href = state.login.url;
  } else {
    view('device-code').textContent = '';
    view('device-url').removeAttribute('href');
  }
  control('cancel-auth').disabled = Boolean(busy);
  const loginPending = busy === 'login' || busy === 'login/cancel';
  const loginText =
    busy === 'login' ? '正在获取 ChatGPT 设备码…' : busy === 'login/cancel' ? '正在取消授权…' : state.loginError;
  notice('login-feedback', apiFormMode ? '' : loginText, loginPending ? '' : 'bad');
  view('verify-actions').hidden = reachable && !authorized;
  const connectionText = statusUnavailable
    ? '无法读取服务状态。请在连接诊断中刷新后重试。'
    : !reachable
      ? 'Codex 服务暂时不可用。请在连接诊断中查看状态。'
      : diagnosis;
  notice('setup-feedback', connectionText, tone);
  control('verify-setup').hidden = !authorized || !reachable;
  for (const action of ['verify-setup', 'verify-diagnostics']) {
    control(action).disabled = !reachable || !authorized || Boolean(busy) || modelState === 'checking';
    control(action).textContent =
      modelState === 'checking' ? '正在验证…' : !modelReady && !modelFailed ? '验证模型连接' : '重新验证模型';
  }
  view('setup-error').hidden = reachable && !modelFailed;
  renderDiagnostics({
    busy,
    state,
    view,
    control,
    accountLabels,
    verificationError,
    statusUnavailable,
    lastStatusRead,
    setLabel,
    diagnosis,
    modelState,
    modelFailed,
    status,
    tone,
    canOpen,
  });
}
