import type { VerificationDetails, WorkbenchStatus } from '../../shared/operations';
import { time } from './operations.js';
const durationSeconds = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
export function modelFailureHint(httpStatus: number | undefined, customApi: boolean, reason?: VerificationDetails['reason']) {
  if (reason === 'quota') return '当前账号的可用额度已用完。请检查服务商的用量和额度，待额度恢复后重新验证。';
  if (reason === 'rate_limit') return '模型请求过于频繁，请稍后重新验证。';
  if (httpStatus === 401) return '模型服务拒绝了当前凭据。请到模型设置中重新授权或更新 API Key。';
  if (httpStatus === 403) return '模型服务拒绝了访问。请检查账号或 API Key 是否有该模型的使用权限。';
  if (httpStatus === 404)
    return customApi
      ? '模型服务找不到请求的接口或模型。请核对 Base URL 和模型 ID。'
      : '模型服务找不到请求的模型。请检查账号的模型权限。';
  if (httpStatus === 429) return '模型服务限制了请求。请检查用量和额度，稍后重试。';
  if (httpStatus && httpStatus >= 500) return '模型服务暂时无法处理请求。请稍后重试。';
}

export function renderDiagnostics({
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
}: {
  busy: string | null;
  state: WorkbenchStatus;
  view: (name: string) => HTMLElement;
  control: (name: string) => HTMLButtonElement;
  accountLabels: Map<string, string>;
  verificationError: string;
  statusUnavailable: boolean;
  lastStatusRead: { at: number; durationMs: number } | null;
  setLabel: (element: HTMLElement, text: string, tone: string) => void;
  diagnosis: string;
  modelState: string;
  modelFailed: boolean;
  status: string;
  tone: string;
  canOpen: boolean;
}) {
  if (!state) return;
  const provider = accountLabels.get(state.account ?? '');
  const reachable = !statusUnavailable && state.appServer;
  const needsRefresh = !reachable || state.account == null;
  const checking = modelState === 'checking' && reachable;
  const lastCheck = !needsRefresh && !verificationError && !checking ? state.verification : null;
  const credentialLabel = needsRefresh ? '待确认' : provider || '未配置';
  setLabel(view('diagnostic-workbench'), statusUnavailable ? '读取失败' : '已响应', statusUnavailable ? 'bad' : 'good');
  const platform = state.runtime?.platform;
  const system = platform === 'linux' ? 'Linux' : platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : platform;
  setLabel(view('diagnostic-host'), statusUnavailable ? '待确认' : state.runtime ? [state.runtime.hostname, system].filter(Boolean).join(' · ') : '待确认', '');
  const build = !statusUnavailable ? state.build : undefined;
  setLabel(view('diagnostic-build'), build ? `${build.version} · ${build.id || '源码运行'}` : '待确认', '');
  const builtAt = view('diagnostic-built-at');
  const buildTime = build?.builtAt ? Date.parse(build.builtAt) : NaN;
  builtAt.parentElement!.hidden = !Number.isFinite(buildTime);
  builtAt.textContent = Number.isFinite(buildTime) ? time(buildTime) : '';
  const read = view('diagnostic-read');
  read.hidden = !lastStatusRead;
  read.textContent = lastStatusRead ? `${statusUnavailable ? '上次成功读取' : '状态更新'} ${time(lastStatusRead.at)} · ${lastStatusRead.durationMs} 毫秒` : '';
  setLabel(
    view('app-server'),
    statusUnavailable ? '待确认' : reachable ? '已连接' : '不可用',
    statusUnavailable ? '' : reachable ? 'good' : 'bad',
  );
  setLabel(view('diagnostic-provider'), credentialLabel, '');
  setLabel(view('diagnostic-model-status'), needsRefresh ? '待确认' : status, needsRefresh ? '' : tone);

  let title = status;
  let message = diagnosis;
  if (statusUnavailable) {
    title = '无法读取服务状态';
    message = '请检查浏览器与工作台的连接，再刷新服务状态。';
  } else if (!state.appServer) {
    title = 'Codex 服务不可用';
    message = '请稍后刷新。若仍不可用，请检查服务是否已启动。';
  } else if (state.account == null) {
    title = '连接方式待确认';
    message = '已连接 Codex 服务。请刷新状态以重新读取模型配置。';
  } else if (!provider) {
    title = state.loginError ? 'ChatGPT 授权未完成' : '尚未配置模型连接';
    message = state.loginError || '请在模型设置中选择连接方式，再验证模型响应。';
  } else if (canOpen) {
    title = '最近一次模型验证通过';
    message = 'Codex 服务已连接，可以打开编程工作台。';
  } else if (modelState === 'unchecked' && !modelFailed) {
    title = '模型连接待验证';
    message = '连接方式已保存。验证会向模型服务发送一次请求。';
  }
  setLabel(view('diagnostic-title'), title, '');
  setLabel(view('diagnostic-message'), message, '');

  const verify = control('verify-diagnostics');
  const setup = view('diagnostic-setup');
  const refreshControl = control('refresh-diagnostics');
  refreshControl.hidden = false;
  refreshControl.classList.toggle('primary', needsRefresh);
  refreshControl.classList.toggle('outline', !needsRefresh);
  refreshControl.disabled = Boolean(busy);
  refreshControl.textContent = busy === 'diagnostics/refresh' ? '正在刷新…' : '刷新服务状态';
  control('open-diagnostics-codex').hidden = needsRefresh || !canOpen;
  verify.hidden = needsRefresh || !provider;
  verify.classList.toggle('primary', !canOpen);
  verify.classList.toggle('outline', canOpen);
  setup.hidden = needsRefresh || Boolean(provider && !modelFailed);
  setup.classList.toggle('primary', !provider);
  setup.classList.toggle('outline', Boolean(provider));

  const lastTime = view('diagnostic-time');
  setLabel(lastTime, lastCheck ? time(Date.parse(lastCheck.finishedAt))
    : checking ? '正在验证' : needsRefresh || verificationError ? '待确认' : '暂无验证记录', '');
  const details = {
    'diagnostic-model-id': lastCheck ? lastCheck.modelId || state.gateway?.model || '' : '',
    'diagnostic-duration': lastCheck
      ? lastCheck.durationMs < 1000
        ? `${lastCheck.durationMs} 毫秒`
        : `${durationSeconds.format(lastCheck.durationMs / 1000)} 秒`
      : '',
    'diagnostic-http': lastCheck?.httpStatus ? `HTTP ${lastCheck.httpStatus}` : '',
  };
  view('diagnostic-details').hidden = !Object.values(details).some(Boolean);
  for (const [name, value] of Object.entries(details)) {
    const element = view(name);
    setLabel(element, value, '');
    element.parentElement!.hidden = !value;
  }
}
