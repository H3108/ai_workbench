import { toError } from '../common/errors.js';
import type { AgentData } from '../common/types';
import { accountRequest, startAccount, takeAccountResult } from './account-access.js';
import { safeAccountDestination } from '../common/account-navigation.js';
import { translate } from '../common/i18n.js';
import { mountFormValidation } from '../common/form-validation.js';
mountFormValidation((message, values) => translate(message, 'zh-CN', values));

type Control<S extends string> = S extends
  '#cloud-button' | 'button' | '#password-option' | '#password-submit' | '#retry' | '#toggle-password' | '#toggle-cloud' | '#cloud-option'
  ? HTMLElementTagNameMap['button']
  : S extends 'form' | '#password-form' | '#cloud-login'
    ? HTMLElementTagNameMap['form']
    : S extends '#confirm-password' | 'input' | '#instance-password' | '#cloud-username' | '#cloud-password'
      ? HTMLElementTagNameMap['input']
      : S extends 'label' | '#confirm-label'
        ? HTMLElementTagNameMap['label']
        : HTMLElement;
const find = <S extends string>(selector: S) => document.querySelector<Control<S>>(selector)!;
const feedback = find('#login-feedback');
const retry = find('#retry');
const loading = find('#loading');
const form = find('#password-form');
const password = find('#instance-password');
const confirmation = find('#confirm-password');
const submit = find('#password-submit');
const cloudForm = find('#cloud-login');
const cloud = find('#cloud-button');
const passwordOption = find('#password-option');
const cloudOption = find('#cloud-option');
const cloudUsername = find('#cloud-username');
const cloudPassword = find('#cloud-password');
const note = find('#provider-note');
const notice = find('#session-notice');
const methodsPanel = find('#login-methods');
const target = safeAccountDestination(new URLSearchParams(location.search).get('next'));
const result = takeAccountResult();

function showError(message: string) {
  feedback.textContent = message ? translate(message, 'zh-CN') : '';
  feedback.hidden = !message;
}

function passwordVisibility(input: HTMLInputElement, button: HTMLButtonElement) {
  function setVisible(visible: boolean) {
    input.type = visible ? 'text' : 'password';
    button.setAttribute('aria-pressed', String(visible));
    button.setAttribute('aria-label', visible ? '隐藏密码' : '显示密码');
  }
  button.onclick = () => setVisible(input.type === 'password');
  return () => setVisible(false);
}
const maskInstance = passwordVisibility(password, find('#toggle-password'));
const maskCloud = passwordVisibility(cloudPassword, find('#toggle-cloud'));

function switchForm(useCloud: boolean) {
  cloudForm.hidden = !useCloud;
  form.hidden = useCloud;
  cloudOption.setAttribute('aria-pressed', String(useCloud));
  passwordOption.setAttribute('aria-pressed', String(!useCloud));
  maskCloud();
  maskInstance();
  showError('');
  note.hidden = true;
  password.removeAttribute('aria-invalid');
  (useCloud ? cloudUsername : password).focus();
}
cloudOption.onclick = () => switchForm(true);
passwordOption.onclick = () => switchForm(false);

function setBusy(busy: boolean) {
  methodsPanel.setAttribute('aria-busy', String(busy));
  for (const control of methodsPanel.querySelectorAll<HTMLButtonElement>('button')) control.disabled = busy;
  if (busy) {
    note.hidden = true;
    notice.hidden = true;
  }
}

for (const field of [password, confirmation, cloudUsername, cloudPassword]) field.oninput = () => {
  field.removeAttribute('aria-invalid');
  showError('');
};

async function authorize(button: HTMLButtonElement, provider: string, credentials?: AgentData) {
  if (button.disabled) return;
  setBusy(true);
  const label = button.lastChild!;
  const original = label.textContent;
  label.textContent = provider === 'cloud' ? '正在登录…' : '正在跳转…';
  showError('');
  try {
    location.assign(await startAccount(provider, false, target, credentials));
  } catch (cause) {
    const error = toError(cause);
    showError(error.message);
    label.textContent = original;
    setBusy(false);
  }
}

async function render() {
  retry.hidden = true;
  showError('');
  loading.hidden = false;
  let status;
  try {
    status = await accountRequest('status');
    if (typeof status.authenticated !== 'boolean' || !Array.isArray(status.methods) ||
        !status.methods.every((method: AgentData) => typeof method?.provider === 'string' && typeof method.state === 'string'))
      throw new Error('登录状态异常，请重试。');
  } catch (cause) {
    const error = toError(cause);
    showError(error.message);
    retry.hidden = false;
    return;
  } finally {
    loading.hidden = true;
  }
  if (status.authenticated) {
    location.replace(target);
    return;
  }
  if (status.localDemo && location.hostname === 'localhost') {
    const local = new URL(location.href);
    local.hostname = '127.0.0.1';
    location.replace(local);
    return;
  }
  const needsSetup = status.setupRequired;
  try {
    notice.hidden = !!result || !sessionStorage.getItem('workbench.signedOut');
    sessionStorage.removeItem('workbench.signedOut');
  } catch { /* Session storage may be disabled. */ }
  const title = needsSetup ? '首次设置' : '登录';
  find('#login-title').textContent = title;
  document.title = title + ' · 云开发工作台';
  const description = find('#login-description');
  description.hidden = !needsSetup;
  description.textContent = needsSetup ? '设置实例密码，用于登录此工作台。' : '';
  methodsPanel.hidden = false;
  if (result && !result.success) showError(result.message);
  const methods = Object.fromEntries(status.methods.map((method: AgentData) => [method.provider, method.state]));
  const canUseCloud = !needsSetup && methods.cloud === 'ready';
  cloudForm.hidden = !canUseCloud;
  if (canUseCloud) {
    cloudUsername.value = 'demo';
    cloudPassword.value = 'workbench-demo';
    cloudForm.onsubmit = (event: Event) => {
      event.preventDefault();
      void authorize(cloud, 'cloud', { username: cloudUsername.value, password: cloudPassword.value });
    };
  }
  const canUsePassword = needsSetup || status.passwordRequired;
  form.hidden = !canUsePassword || canUseCloud;
  find('#login-switch').hidden = !canUseCloud || !canUsePassword;
  confirmation.required = needsSetup;
  confirmation.hidden = !needsSetup;
  find('#confirm-label').hidden = !needsSetup;
  find('#password-requirements').hidden = !needsSetup;
  password.minLength = needsSetup ? 12 : 0;
  password.autocomplete = needsSetup ? 'new-password' : 'current-password';
  password.setAttribute('aria-describedby', needsSetup ? 'password-requirements login-feedback' : 'login-feedback');
  const submitLabel = needsSetup ? '设置密码并登录' : '登录';
  submit.textContent = submitLabel;
  form.onsubmit = async (event: Event) => {
    event.preventDefault();
    if (submit.disabled) return;
    showError('');
    if (needsSetup && password.value !== confirmation.value) {
      showError('Passwords do not match');
      confirmation.setAttribute('aria-invalid', 'true');
      confirmation.focus();
      return;
    }
    setBusy(true);
    submit.textContent = needsSetup ? '正在设置密码…' : '正在登录…';
    form.setAttribute('aria-busy', 'true');
    try {
      await accountRequest(needsSetup ? 'setup' : 'login', { method: 'POST', body: { password: password.value } });
      location.replace(target);
    } catch (cause) {
      const error = toError(cause);
      showError(error.message);
      if (error.status === 401) {
        password.setAttribute('aria-invalid', 'true');
        password.focus();
        password.select();
      }
      if (error.status === 409 && needsSetup) {
        form.reset();
        void render();
      }
    } finally {
      setBusy(false);
      submit.textContent = submitLabel;
      form.removeAttribute('aria-busy');
    }
  };
  const canSignIn = canUsePassword || canUseCloud || methods.feishu === 'ready' || methods.dingtalk === 'ready';
  find('#login-unavailable').hidden = canSignIn;
  find('.platforms').hidden = needsSetup || !canSignIn;
  let showBindingHelp = false;
  for (const provider of ['feishu', 'dingtalk']) {
    const button = document.querySelector<HTMLButtonElement>(`[data-login-provider="${provider}"]`)!;
    const link = document.querySelector<HTMLAnchorElement>(`[data-bind-provider="${provider}"]`)!;
    const ready = methods[provider] === 'ready';
    const name = provider === 'feishu' ? '飞书' : '钉钉';
    button.hidden = !ready && !canUseCloud;
    button.onclick = () => {
      if (ready) return authorize(button, provider);
      showError('');
      notice.hidden = true;
      note.textContent = '本地演示暂不支持' + name + '授权。请使用云账号登录，或在 HTTPS 实例中绑定' + name + '。';
      note.hidden = false;
    };
    link.hidden = needsSetup || !canSignIn || !['unbound', 'unconfigured'].includes(methods[provider]);
    showBindingHelp ||= !link.hidden;
    link.onclick = target === link.getAttribute('href') ? (event: Event) => {
      event.preventDefault();
      if (canUseCloud) find('#cloud-username').focus();
      else if (canUsePassword) password.focus();
      else document.querySelector<HTMLButtonElement>('.platform-actions button:not([hidden])')?.focus();
    } : null;
  }
  find('#binding-help').hidden = !showBindingHelp;
  if (!document.querySelector('.platform-actions button:not([hidden])')) find('.platforms').hidden = true;
}

// Browser back from an OAuth provider can restore a disabled form from cache.
window.addEventListener('pageshow', event => {
  if (event.persisted) location.reload();
});
retry.onclick = render;
void render();
