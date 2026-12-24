import { createI18n, createDomI18n } from '../../common/i18n.ts';
import { confirmDialog } from '../../common/confirm-dialog.ts';
import { createAppState } from './state.ts';
import { codexIcon } from './codex-icons.ts';

type Control<S extends string> = S extends
  '#passwordLoginForm' | '#composer' | '#browserAddressForm' | '#projectCreateForm'
  ? HTMLElementTagNameMap['form']
  : S extends
        | '#passwordInput'
        | '#passwordConfirmInput'
        | '#threadSearch'
        | '#composerProjectSearch'
        | '#composerFileInput'
        | '#browserUrl'
        | '#settingsBrowserUrl'
        | '#projectCreateName'
        | '#folderPathInput'
        | '#folderNameInput'
        | '#cloneUrl'
        | '#settingsSearch'
        | '#settingsAutoReviewToggle'
        | '#settingsFullAccessToggle'
        | '#settingsTaskNotifyToggle'
    ? HTMLElementTagNameMap['input']
    : S extends
          | '#passwordLoginButton'
          | '#toggleSidebar'
          | '#productModeButton'
          | '#sidebarSearchButton'
          | '#sidebarSearchClose'
          | '#toggleBottomPanel'
          | '#toggleSummaryPanel'
          | '#toggleSidePanel'
          | '#newTask'
          | '#threadListMore'
        | '#accountProfile'
        | '#threadPath'
          | '#accountUsage'
          | '#accountSettings'
          | '#accountShortcuts'
          | '#accountLogout'
          | '#accountButton'
          | '#sidebarHelpButton'
          | '#sidebarHelpSettings'
          | '#sidebarHelpShortcuts'
          | '#composerProjectButton'
          | '#composerAddProject'
          | '#composerOpenFolder'
          | '#composerClone'
          | '#projectlessOption'
          | '#modeButton'
          | '#modelButton'
          | '#sendButton'
          | '#newTab'
          | '#reviewTab'
          | '#utilityTab'
          | '#openSidePanelTab'
          | '#closeSidePanel'
          | '#reviewWrap'
          | '#reviewExpand'
          | '#reviewMode'
          | '#reviewPatch'
          | '#browserBack'
          | '#browserForward'
          | '#browserRefresh'
          | '#closeSummaryPanel'
          | '#bottomPanelTab'
          | '#closeBottomPanel'
          | '#bottomPanelAction'
          | '#sidebarProjectDetailsPin'
          | '#sidebarProjectDetailsFolder'
          | '#sidebarProjectDetailsEdit'
          | '#projectCreateClose'
          | '#projectSourceAddFirst'
          | '#projectSourceAddMore'
          | '#projectEditRemove'
          | '#projectCreateCancel'
          | '#projectCreateSubmit'
          | '#folderUp'
          | '#folderSelectCurrent'
          | '#folderCreateCancel'
          | '#folderCreateConfirm'
          | '#folderCreateOpen'
          | '#folderCancel'
          | '#folderConfirm'
          | '#closeSettingsNav'
          | '#clearSettingsSearch'
          | '#settingsMobileBack'
          | '#startWorkspaceReview'
          | '#archivedMore'
          | '#integrationReloadMcp'
          | '#integrationRefresh'
          | '#integrationMore'
          | '#confirmFullAccess'
          | '#closeImageViewer'
      ? HTMLElementTagNameMap['button']
      : S extends '#prompt'
        ? HTMLElementTagNameMap['textarea']
        : S extends '#settingsModel' | '#settingsEffort' | '#effortSelect' | '#languageSelect' | '#appearanceTheme' | '#appearanceTextSize'
          ? HTMLElementTagNameMap['select']
          : S extends
                '#browserOpenExternal' | '#browserNoticeExternal' | '#imageViewerOriginal' | '#filePreviewDownload'
            ? HTMLElementTagNameMap['a']
            : S extends '#browserFrame'
              ? HTMLElementTagNameMap['iframe']
              : S extends
                    | '#projectCreateDialog'
                    | '#folderDialog'
                    | '#settingsDialog'
                    | '#fullAccessDialog'
                    | '#imageViewer'
                    | '#filePreview'
                ? HTMLElementTagNameMap['dialog']
                : S extends '#imageViewerImage'
                  ? HTMLElementTagNameMap['img']
                  : HTMLElement;
export function $<S extends string>(selector: S): Control<S> {
  return document.querySelector<Control<S>>(selector)!;
}
export const i18n = globalThis.__codexWebuiI18n || createI18n();
globalThis.__codexWebuiI18n = i18n;
globalThis.__codexWebuiDomI18n = globalThis.__codexWebuiDomI18n || createDomI18n(i18n);
export const t = (message: string, values?: Record<string, unknown>) => i18n.t(message, values);
export function confirmAction(message: string, label = 'Confirm', danger = true) {
  return confirmDialog(message, {
    title: t('Confirm action'), confirmLabel: t(label), cancelLabel: t('Cancel'), danger,
  });
}
export const state = createAppState();
export const ACTIVE_THREAD_STORAGE_KEY = 'ai-workbench-active-thread';
const LEGACY_ACTIVE_THREAD_STORAGE_KEY = 'codex-webui-active-thread';
export function readActiveThreadId() {
  // An empty string means this tab intentionally has a new, unsent chat.
  const saved = sessionStorage.getItem(ACTIVE_THREAD_STORAGE_KEY);
  if (saved !== null) return saved || null;
  const initial = localStorage.getItem(ACTIVE_THREAD_STORAGE_KEY) || localStorage.getItem(LEGACY_ACTIVE_THREAD_STORAGE_KEY);
  sessionStorage.setItem(ACTIVE_THREAD_STORAGE_KEY, initial ?? '');
  return initial;
}
export function writeActiveThreadId(id?: string | null) {
  const previous = sessionStorage.getItem(ACTIVE_THREAD_STORAGE_KEY);
  sessionStorage.setItem(ACTIVE_THREAD_STORAGE_KEY, id ?? '');
  if (id) {
    localStorage.setItem(ACTIVE_THREAD_STORAGE_KEY, String(id));
    localStorage.setItem(LEGACY_ACTIVE_THREAD_STORAGE_KEY, String(id));
  } else if (previous && localStorage.getItem(ACTIVE_THREAD_STORAGE_KEY) === previous) {
    localStorage.removeItem(ACTIVE_THREAD_STORAGE_KEY);
    localStorage.removeItem(LEGACY_ACTIVE_THREAD_STORAGE_KEY);
  }
}
export const icons = {
  chevron: codexIcon('chevronRight', 'activity-chevron'),
  file: codexIcon('file'),
  search: codexIcon('search'),
  tool: codexIcon('wrench'),
  check: codexIcon('check'),
};
export function shortPath(path = '') {
  const home = state.config.home;
  return home && path.startsWith(home) ? '~' + path.slice(home.length) : path;
}
export function currentComposerCwd() {
  return state.projectless && !state.active
    ? ''
    : state.active?.cwd || state.workspaceContext?.cwd || state.config.defaultCwd || '';
}
export function activeTurnId() {
  return $('#sendButton')?.dataset.turnId || '';
}
export function escapeHtml(v: unknown = '') {
  return String(v).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
}
let toastTimer: ReturnType<typeof setTimeout>;
let toastDialog: HTMLDialogElement | null = null;
function hideToast() {
  const e = $('#toast');
  clearTimeout(toastTimer);
  if (typeof e.hidePopover === 'function' && e.matches(':popover-open')) e.hidePopover();
  e.classList.remove('show');
  toastDialog?.removeEventListener('close', hideToast);
  toastDialog = null;
  if (e.parentElement !== document.body) document.body.append(e);
}
export function toast(text: string, duration = 2200) {
  const e = $('#toast');
  const dialog = document.activeElement?.closest<HTMLDialogElement>('dialog:modal') ??
    [...document.querySelectorAll<HTMLDialogElement>('dialog:modal')].at(-1) ?? null;
  hideToast();
  if (dialog) {
    toastDialog = dialog;
    dialog.append(e);
    dialog.addEventListener('close', hideToast, { once: true });
  }
  e.textContent = '';
  if (typeof e.showPopover === 'function') {
    e.setAttribute('popover', 'manual');
    e.showPopover();
  }
  e.classList.add('show');
  e.textContent = t(text);
  toastTimer = setTimeout(hideToast, duration);
}
