import { codexInterfaceMark } from '../common/codex-brand.js';
import { createDomI18n, createI18n } from '../common/i18n.js';
import { loginPageUrl, watchLogout } from '../common/account-navigation.js';
import { mountFormValidation } from '../common/form-validation.js';

type Control<S extends string> = S extends
  '#browserAddressForm' | '#composer' | 'form' | '#passwordLoginForm' | '#projectCreateForm'
  ? HTMLElementTagNameMap['form']
  : S extends
        | 'input'
        | '#passwordConfirmInput'
        | '#passwordInput'
        | '#composerProjectSearch'
        | '#threadSearch'
        | '#folderNameInput'
        | '#settingsAutoReviewToggle'
        | '#projectCreateName'
        | '#folderPathInput'
        | '#settingsSearch'
        | '#settingsFullAccessToggle'
        | '#composerFileInput'
        | '#browserUrl'
        | '#settingsTaskNotifyToggle'
    ? HTMLElementTagNameMap['input']
    : S extends
          | '#sidebarProjectDetailsEdit'
          | '#bottomPanelAction'
          | '#projectEditRemove'
          | '#sidebarHelpSettings'
          | '#closeSettingsNav'
          | '#integrationReloadMcp'
          | '#reviewPatch'
          | '#passwordLoginButton'
          | '#codexStartupRetry'
          | '#projectCreateSubmit'
          | '#closeSummaryPanel'
          | '#sendButton'
          | '#archivedMore'
          | '#integrationRefresh'
          | '#closeBottomPanel'
          | '#folderConfirm'
          | '#folderCreateConfirm'
          | '#reviewTab'
          | '#projectlessOption'
          | '#toggleSummaryPanel'
          | '#folderCreateOpen'
          | '#browserBack'
          | '#reviewWrap'
          | '#bottomPanelTab'
          | '#accountSettings'
          | '#sidebarProjectDetailsFolder'
          | '#integrationMore'
          | '#folderUp'
          | '#startWorkspaceReview'
          | '#accountUsage'
          | '#modeButton'
          | '#openSidePanelTab'
          | '#projectCreateClose'
          | '#browserRefresh'
          | '#projectSourceAddMore'
          | '#folderCreateCancel'
          | '#folderCancel'
          | '#confirmFullAccess'
          | 'button'
          | '#toggleSidebar'
          | '#toggleSidePanel'
          | '#accountLogout'
          | '#clearSettingsSearch'
          | '#threadListMore'
          | '#accountProfile'
          | '#folderSelectCurrent'
          | '#browserForward'
          | '#projectSourceAddFirst'
          | '#sidebarHelpShortcuts'
          | '#settingsMobileBack'
          | '#closeImageViewer'
          | '#composerProjectButton'
          | '#newTab'
          | '#reviewExpand'
          | '#productModeButton'
          | '#toggleBottomPanel'
          | '#composerAddProject'
          | '#sidebarProjectDetailsPin'
          | '#modelButton'
          | '#closeSidePanel'
          | '#sidebarSearchButton'
          | '#accountShortcuts'
          | '#sidebarSearchClose'
          | '#newTask'
          | '#sidebarHelpButton'
          | '#utilityTab'
          | '#accountButton'
          | '#projectCreateCancel'
          | '#reviewMode'
      ? HTMLElementTagNameMap['button']
      : S extends '#prompt' | 'textarea'
        ? HTMLElementTagNameMap['textarea']
        : S extends '#languageSelect' | 'select' | '#appearanceTextSize' | '#effortSelect' | '#appearanceTheme'
          ? HTMLElementTagNameMap['select']
          : S extends
                | '#browserOpenExternal'
                | '#imageViewerOriginal'
                | '#browserNoticeExternal'
                | '#filePreviewDownload'
                | 'a'
            ? HTMLElementTagNameMap['a']
            : S extends 'iframe' | '#browserFrame'
              ? HTMLElementTagNameMap['iframe']
              : S extends
                    | '#fullAccessDialog'
                    | '#filePreview'
                    | '#folderDialog'
                    | '#projectCreateDialog'
                    | '#settingsDialog'
                    | '#imageViewer'
                    | 'dialog'
                ? HTMLElementTagNameMap['dialog']
                : S extends
                      '#settingsAutoReviewRow' | '#settingsFullAccessRow' | '#settingsTaskNotifyRow' | 'label'
                  ? HTMLElementTagNameMap['label']
                  : S extends 'img' | '#imageViewerImage'
                    ? HTMLElementTagNameMap['img']
                    : HTMLElement;
const $ = <S extends string>(selector: S) => document.querySelector<Control<S>>(selector)!;
const i18n = globalThis.__codexWebuiI18n || createI18n();
globalThis.__codexWebuiI18n = i18n;
globalThis.__codexWebuiDomI18n = globalThis.__codexWebuiDomI18n || createDomI18n(i18n);
const t = (message: string) => i18n.t(message);
mountFormValidation((message, values) => i18n.t(message, values));
const app = $('#app');
const startup = $('#codexStartup');
const startupStatus = $('#codexStartupStatus');
const startupError = $('#codexStartupError');
const retry = $('#codexStartupRetry');
$('#codexStartupMark').innerHTML = codexInterfaceMark('password-codex-mark');

function showStartupError(message: string, retryAction: () => void) {
  startup.hidden = false;
  startupStatus.hidden = true;
  startupError.textContent = t(message);
  startupError.hidden = false;
  retry.onclick = retryAction;
  retry.hidden = false;
  retry.focus();
}

async function loadApp() {
  globalThis.__codexInitialConfig = fetch('/api/config', { cache: 'no-store', signal: AbortSignal.timeout(15000) })
    .then(response => response.ok ? response.json() : null).catch(() => null);
  const entry = '/app.bundle.js' + new URL(import.meta.url).search;
  await import(entry);
}

async function start() {
  retry.hidden = true;
  startupError.hidden = true;
  startupStatus.hidden = false;
  let status;
  try {
    const response = await fetch('/api/auth/status', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error(`Authentication status failed (${response.status})`);
    status = await response.json();
  } catch (reason) {
    console.error('[ai-workbench] authentication status failed', reason);
    showStartupError('Could not check login status. Please try again.', runStartup);
    return;
  }
  if (status.authenticated || (!status.loginPage && !status.setupRequired && !status.passwordRequired)) {
    startup.hidden = true;
    app.hidden = false;
    await loadApp();
    return;
  }
  if (status.loginPage) {
    location.replace(loginPageUrl(location.pathname + location.search));
    return;
  }
  const gate = $('#passwordGate'),
    input = $('#passwordInput'),
    confirmInput = $('#passwordConfirmInput'),
    form = $('#passwordLoginForm'),
    button = $('#passwordLoginButton'),
    error = $('#passwordError'),
    title = $('#passwordTitle');
  let mode = status.setupRequired ? 'setup' : 'login';
  $('#passwordCodexMark').innerHTML = codexInterfaceMark('password-codex-mark');
  const configure = () => {
    const setup = mode === 'setup';
    title.textContent = t(setup ? 'Set a LAN password' : 'Log in');
    gate.setAttribute('aria-label', t(setup ? 'Workbench password setup' : 'Workbench login'));
    input.placeholder = t(setup ? 'New password' : 'Password');
    input.autocomplete = setup ? 'new-password' : 'current-password';
    input.minLength = setup ? 12 : 0;
    input.maxLength = 256;
    confirmInput.hidden = !setup;
    confirmInput.required = setup;
    confirmInput.value = '';
    button.textContent = t(setup ? 'Set password' : 'Log in');
  };
  configure();
  startup.hidden = true;
  gate.hidden = false;
  requestAnimationFrame(() => input.focus());
  form.onsubmit = async (event: Event) => {
    event.preventDefault();
    error.hidden = true;
    if (mode === 'setup' && input.value.length < 12) {
      error.textContent = t('Password must be at least 12 characters');
      error.hidden = false;
      input.focus();
      return;
    }
    if (mode === 'setup' && input.value !== confirmInput.value) {
      error.textContent = t('Passwords do not match');
      error.hidden = false;
      confirmInput.select();
      return;
    }
    const endpoint = mode === 'setup' ? '/api/auth/setup' : '/api/auth/login';
    button.disabled = true;
    button.textContent = t(mode === 'setup' ? 'Setting password…' : 'Logging in…');
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: input.value }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (mode === 'setup' && response.status === 409) {
          mode = 'login';
          input.value = '';
          configure();
          throw new Error(t('A password was already set. Log in to continue.'));
        }
        throw new Error(t(data.error || (mode === 'setup' ? 'Unable to set the password' : 'Unable to log in')));
      }
      location.reload();
    } catch (reason) {
      error.textContent = reason instanceof Error ? reason.message : String(reason);
      error.hidden = false;
      input.select();
    } finally {
      button.disabled = false;
      button.textContent = t(mode === 'setup' ? 'Set password' : 'Log in');
    }
  };
}

function runStartup() {
  void start().catch((error) => {
    console.error('[ai-workbench] authentication bootstrap failed', error);
    app.hidden = true;
    showStartupError('Could not open Codex. Please try again.', () => location.reload());
  });
}
watchLogout();
runStartup();
