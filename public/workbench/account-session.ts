import { accountRequest, endWorkbenchSession, sessionLabel, takeAccountResult } from './account-access.js';
import { watchLogout } from '../common/account-navigation.js';
import { setupLoginDialog } from './login-settings.js';
import { toError } from '../common/errors.js';
import { translate } from '../common/i18n.js';
import { find, view, notice } from './workbench-view.js';

export function mountAccountSession(beforeLogout: () => Promise<boolean> = async () => true) {
  const accountResult = takeAccountResult();
  const translateAccount = (message: string) => translate(message, 'zh-CN');
  const accountMenu = find('.account-menu');
  watchLogout();
  const accountSummary = accountMenu.querySelector('summary')!;
  document.addEventListener('click', (event) => {
    if (accountMenu.open && event.target instanceof Node && !accountMenu.contains(event.target))
      accountMenu.open = false;
  });
  accountMenu.addEventListener('focusout', (event) => {
    if (event.relatedTarget instanceof Node && !accountMenu.contains(event.relatedTarget))
      accountMenu.open = false;
  });
  accountMenu.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !accountMenu.open) return;
    event.preventDefault();
    accountMenu.open = false;
    accountSummary.focus();
  });
  const sessionLogout = view('session-logout');
  sessionLogout.onclick = async () => {
    if (!await beforeLogout()) return;
    sessionLogout.disabled = true;
    view('logout-label').textContent = '正在退出…';
    notice('session-feedback', '');
    try {
      await endWorkbenchSession();
    } catch (cause) {
      const error = toError(cause);
      notice('session-feedback', translateAccount(error.message), 'bad');
      sessionLogout.disabled = false;
      view('logout-label').textContent = '退出登录';
    }
  };
  void accountRequest('status')
    .then((status) => {
      view('session-navigation').hidden = false;
      view('login-page').hidden = status.authenticated;
      if (!status.authenticated) return;
      if (status.identity?.kind === 'local') {
        view('local-session').hidden = false;
        return;
      }
      const { name, method } = sessionLabel(status.identity);
      accountSummary.setAttribute('aria-label', name + '，账号菜单');
      view('account-label').textContent = name;
      view('account-name').textContent = name;
      view('account-method').textContent = method;
      sessionLogout.hidden = !status.canLogout;
      accountMenu.hidden = false;
      if (status.methods?.some((item: {provider: string; state: string}) =>
        ['feishu', 'dingtalk'].includes(item.provider) && item.state !== 'unavailable')) {
        setupLoginDialog(accountMenu, accountResult);
      }
    })
    .catch(() => {
      view('session-navigation').hidden = false;
      view('login-page').hidden = false;
    });
  return accountMenu;
}
