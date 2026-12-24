import type { AgentData } from '../common/types';
import { announceLogout, loginPageUrl } from '../common/account-navigation.js';
import { workbenchRequest } from './request.js';

const sessionLabels = {
  cloud: { name: '演示账号', method: '演示账号登录' },
  feishu: { name: '飞书账号', method: '飞书登录' },
  dingtalk: { name: '钉钉账号', method: '钉钉登录' },
  password: { name: '实例管理员', method: '实例密码登录' },
  local: { name: '本机访问', method: '本机免密访问' },
  access: { name: '工作台用户', method: '凭据访问' },
};

export function sessionLabel(identity: { kind: keyof typeof sessionLabels; displayName?: string | null } | null) {
  const label = identity ? sessionLabels[identity.kind] : null;
  return {
    name: identity?.displayName?.trim() || label?.name || '工作台用户',
    method: label?.method || '已验证访问',
  };
}

const accountResults: Record<string, string> = {
  bound: 'Account linked.',
  cancelled: 'Authorization was cancelled. Please try again.',
  changed: 'The application or binding changed. Please start again.',
  failed: 'Authorization failed. Check the application settings and try again.',
  owner: 'This account is not linked to the VPS owner.',
};

export function takeAccountResult() {
  const url = new URL(location.href);
  const result = url.searchParams.get('accountResult');
  if (!result || !Object.hasOwn(accountResults, result)) return null;
  url.searchParams.delete('accountResult');
  history.replaceState(history.state, '', url);
  return { message: accountResults[result], success: result === 'bound' };
}

export async function accountRequest(
  path: string,
  { method = 'GET', body }: { method?: string; body?: unknown } = {},
) {
  return workbenchRequest(`/api/auth/${path}`, {
    method,
    signal: AbortSignal.timeout(method === 'GET' ? 8000 : 20000),
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  }, {
    network: '无法连接工作台。请检查网络后重试。',
    failure: () => 'Account request failed. Please try again.',
  });
}

export async function startAccount(
  provider: string,
  bind = false,
  returnTo = location.pathname,
  credentials?: AgentData,
) {
  const { url } = await accountRequest(`${provider}/start`, {
    method: 'POST',
    body: { bind, returnTo, ...credentials },
  });
  return url as string;
}

export async function endWorkbenchSession(returnTo = '/') {
  await accountRequest('logout', { method: 'POST', body: {} });
  announceLogout();
  try {
    sessionStorage.setItem('workbench.signedOut', '1');
  } catch { /* Redirect even when browser storage is disabled. */ }
  location.replace(loginPageUrl(returnTo));
}
