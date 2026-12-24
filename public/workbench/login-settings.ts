import { confirmDialog } from '../common/confirm-dialog.js';
import { toError } from '../common/errors.js';
import { translate } from '../common/i18n.js';
import { loginPageUrl } from '../common/account-navigation.js';
import { accountRequest, startAccount, type takeAccountResult } from './account-access.js';
import { platforms } from './platforms.js';
import { copyText } from './clipboard.js';

type Provider = keyof typeof platforms;
type LoginApp = {
  provider: string; editable: boolean; callback: string | null; clientId: string | null;
  configured: boolean; bound: boolean; name: string;
};

export function setupLoginDialog(menu: HTMLDetailsElement, result: ReturnType<typeof takeAccountResult>) {
  const button = menu.querySelector<HTMLButtonElement>('#login-settings')!;
  const template = document.querySelector<HTMLTemplateElement>('#login-settings-template')!;
  const dialog = template.content.querySelector('dialog')!;
  template.replaceWith(dialog);
  const form = dialog.querySelector('form')!;
  const status = dialog.querySelector('[role=status]')!;
  const action = (name: string) => dialog.querySelector<HTMLButtonElement>(`button[name="${name}"]`)!;
  const retry = action('retry');
  const provider = form.querySelector('select')!;
  const input = (name: string) => form.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  const id = input('clientId'), secret = input('clientSecret'), callback = input('callback');
  const selected = () => provider.value as Provider;
  let apps: LoginApp[] = [];
  let revision = 0;

  const currentApp = () => apps.find(item => item.provider === selected());

  function render() {
    const app = currentApp();
    if (!app?.editable || !app.callback) throw new Error('此地址无法配置第三方登录。');
    const platform = platforms[selected()];
    const link = form.querySelector('a')!;
    link.href = platform.guide;
    link.textContent = platform.name + '开放平台';
    form.querySelector('.tag')!.textContent = app.bound ? '已绑定 ' + app.name : app.configured ? '待绑定' : '未配置';
    id.labels![0].querySelector('span')!.textContent = platform.app;
    secret.labels![0].querySelector('span')!.textContent = platform.secret;
    id.value = app.clientId || '';
    secret.value = '';
    secret.placeholder = app.configured ? '输入新密钥以更新应用' : '';
    callback.value = app.callback;
    action('bind').hidden = !app.configured || app.bound;
    action('unlink').hidden = !app.bound;
    action('remove').hidden = !app.configured;
    form.hidden = false;
  }

  async function run(operation: () => Promise<{ providers: LoginApp[] } | void>, message = '') {
    if (dialog.getAttribute('aria-busy') === 'true') return;
    const current = revision;
    dialog.setAttribute('aria-busy', 'true');
    retry.hidden = true;
    form.inert = true;
    status.textContent = form.hidden ? '正在读取设置…' : '';
    try {
      const settings = await operation();
      if (current !== revision || !dialog.open) return;
      if (settings) {
        apps = settings.providers;
        render();
      }
      status.textContent = message;
    } catch (cause) {
      if (current !== revision || !dialog.open) return;
      const error = toError(cause);
      if (error.status === 401) location.replace(loginPageUrl(location.pathname + location.search));
      status.textContent = translate(error.message, 'zh-CN');
      retry.hidden = !form.hidden;
    } finally {
      if (current === revision) {
        dialog.removeAttribute('aria-busy');
        form.inert = false;
      }
    }
  }

  function open(message = '') {
    menu.open = false;
    dialog.showModal();
    void run(() => accountRequest('accounts'), message);
  }
  button.hidden = false;
  button.onclick = () => open();
  retry.onclick = () => run(() => accountRequest('accounts'));
  dialog.querySelector<HTMLButtonElement>('.dialog-close')!.onclick = () => dialog.close();
  dialog.onclose = () => {
    revision++;
    dialog.removeAttribute('aria-busy');
    form.reset();
    form.hidden = true;
    apps = [];
    menu.querySelector('summary')?.focus();
  };
  provider.onchange = () => { status.textContent = ''; render(); };
  action('copy').onclick = async () => {
    try {
      await copyText(callback.value);
      status.textContent = '回调地址已复制。';
    } catch {
      callback.select();
      status.textContent = '回调地址已选中，可手动复制。';
    }
  };
  async function update(path: string, method: 'PUT' | 'DELETE', body?: unknown) {
    const bound = currentApp()?.bound;
    const settings = await accountRequest(selected() + '/' + path, { method, body });
    if (bound && !(await accountRequest('status')).authenticated) {
      location.replace(loginPageUrl('/'));
    }
    return settings;
  }

  form.onsubmit = async event => {
    event.preventDefault();
    const app = currentApp();
    if (app?.bound && id.value.trim() !== app.clientId &&
        !await confirmDialog('更换应用 ID 会解除当前账号绑定并结束相关登录会话。确定更换吗？')) return;
    void run(() => update('app', 'PUT', { clientId: id.value, clientSecret: secret.value }), '应用配置已保存。');
  };
  action('bind').onclick = () => run(async () => {
    const current = revision;
    const url = await startAccount(selected(), true);
    if (dialog.open && current === revision) location.assign(url);
  });
  for (const [name, path, label] of [['remove', 'app', '移除应用'], ['unlink', 'binding', '解除账号绑定']]) {
    action(name).onclick = async () => {
      const key = selected();
      if (!await confirmDialog(`确定为${platforms[key].name}${label}并结束相关登录会话吗？`)) return;
      void run(() => update(path, 'DELETE'), '登录设置已更新。');
    };
  }

  // Keep existing owner-binding callbacks and saved links working.
  const url = new URL(location.href);
  const key = url.searchParams.get('provider');
  if (url.pathname === '/accounts' && key && Object.hasOwn(platforms, key)) {
    provider.value = key;
    url.searchParams.delete('provider');
    history.replaceState(history.state, '', url);
    open(result ? translate(result.message, 'zh-CN') : '');
  }
}
