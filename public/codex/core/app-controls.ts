import { $, state, t, toast, i18n, confirmAction } from './runtime.ts';
import { fitComposerPopup } from './ui-core.ts';
import { toError } from '../../common/errors.js';
import type { Rpc } from '../types';
import type { createPanels } from '../panels/panels';
import type { createTerminal } from '../panels/terminal';
import type { createThreads } from '../conversation/threads';
import type { createModels } from '../settings/models';
import type { createSettings } from '../settings/settings';
import type { createProjects } from '../projects/projects';
import type { createReview } from '../panels/review';
import type { createComposer } from '../composer/composer';
import type { createThreadSync } from '../conversation/thread-sync';
import type { mountPreview } from '../panels/preview';

type Dependencies = Pick<ReturnType<typeof createPanels>, 'setOverlayBackgroundInert' | 'overlayPanelsEnabled' | 'setSummaryPanelOpen' | 'setSidePanelOpen' | 'syncOverlayPanelMode'> &
  Pick<ReturnType<typeof createTerminal>, 'setBottomPanelView' | 'setBottomPanelOpen' | 'terminalStates' | 'fitTerminal'> &
  Pick<ReturnType<typeof createThreads>, 'scheduleSidebarSearch'> &
  Pick<ReturnType<typeof createModels>, 'toggleModelMenu' | 'togglePermissionMenu' | 'setPermissionVisibility' | 'setPermissionMode' | 'syncPermissionSettings' | 'syncPermissionControl' | 'syncModelLabel' | 'renderContextUsage' | 'renderModelMenuMain' | 'closeModelMenu' | 'closePermissionMenu'> &
  Pick<ReturnType<typeof createSettings>, 'toggleAccountMenu' | 'openSettings' | 'loadAccount' | 'closeSettings' | 'renderAccount' | 'settingsRoutePage' | 'setSettingsPage' | 'filterSettingsNavigation' | 'renderAccountUsage' | 'scheduleAccountUsageRefresh'> &
  Pick<ReturnType<typeof createProjects>, 'toggleProjectMenu' | 'useProjectless'> &
  Pick<ReturnType<typeof createReview>, 'renderChanges'> &
  Pick<ReturnType<typeof createComposer>, 'syncComposerSubmitState'> &
  Pick<ReturnType<typeof createThreadSync>, 'scheduleThreadListRefresh' | 'scheduleActiveThreadSync'> &
  Pick<ReturnType<typeof mountPreview>, 'openImageViewer' | 'openFilePreview' | 'closeImageViewer'> & {
  rpc: Rpc;
  startNewTask: () => void;
  refreshComposerPlaceholder: () => void;
};

export function mountAppControls({
  setOverlayBackgroundInert,
  overlayPanelsEnabled,
  setSummaryPanelOpen,
  setSidePanelOpen,
  syncOverlayPanelMode,
  setBottomPanelView,
  setBottomPanelOpen,
  terminalStates,
  fitTerminal,
  scheduleSidebarSearch,
  toggleModelMenu,
  togglePermissionMenu,
  setPermissionVisibility,
  setPermissionMode,
  syncPermissionSettings,
  syncPermissionControl,
  syncModelLabel,
  renderContextUsage,
  renderModelMenuMain,
  closeModelMenu,
  closePermissionMenu,
  toggleAccountMenu,
  openSettings,
  loadAccount,
  closeSettings,
  renderAccount,
  settingsRoutePage,
  setSettingsPage,
  filterSettingsNavigation,
  renderAccountUsage,
  scheduleAccountUsageRefresh,
  toggleProjectMenu,
  useProjectless,
  renderChanges,
  syncComposerSubmitState,
  scheduleThreadListRefresh,
  scheduleActiveThreadSync,
  openImageViewer,
  openFilePreview,
  closeImageViewer,
  rpc,
  startNewTask,
  refreshComposerPlaceholder,
}: Dependencies) {
  function setMobileSidebarOpen(open: boolean) {
    if (!document.documentElement.classList.contains('mobile-device')) return;
    const toggle = $('#toggleSidebar');
    document.body.classList.toggle('mobile-sidebar-open', open);
    toggle.setAttribute('aria-expanded', String(open));
    const panelOpen = document.body.matches('.side-panel-open,.summary-panel-open');
    setOverlayBackgroundInert(overlayPanelsEnabled() && panelOpen);
    if (!open) {
      if (
        $('#sidebar').contains(document.activeElement) ||
        $('#sidebarSearchPanel').contains(document.activeElement)
      )
        toggle.focus();
      setSidebarSearchOpen(false);
      setSidebarHelpOpen(false);
      toggleAccountMenu(false);
    }
  }
  $('#toggleSidebar').onclick = () =>
    setMobileSidebarOpen($('#toggleSidebar').getAttribute('aria-expanded') === 'false');
  $('#sidebarBackdrop').onclick = () => setMobileSidebarOpen(false);
  function setSidebarSearchOpen(open: boolean) {
    const panel = $('#sidebarSearchPanel'),
      input = $('#threadSearch');
    panel.hidden = !open;
    $('#sidebarSearchButton').setAttribute('aria-expanded', String(open));
    if (open) {
      setMobileSidebarOpen(true);
      requestAnimationFrame(() => input.focus());
      return;
    }
    if (input.value) {
      input.value = '';
      scheduleSidebarSearch();
    }
  }
  function setSidebarHelpOpen(open: boolean) {
    $('#sidebarHelpMenu').hidden = !open;
    $('#sidebarHelpButton').setAttribute('aria-expanded', String(open));
  }
  $('#bottomPanelTab').onclick = () => setBottomPanelView();
  for (const action of document.querySelectorAll<HTMLElement>('[data-bottom-panel-action]'))
    action.onclick = () => setBottomPanelView(action.dataset.bottomPanelAction);
  $('#threadSearch').addEventListener('input', scheduleSidebarSearch);
  $('#modelButton').addEventListener('click', toggleModelMenu);
  $('#modeButton').onclick = togglePermissionMenu;
  $('#confirmFullAccess').onclick = () => {
    const action = state.pendingFullAccessAction;
    $('#fullAccessDialog').close();
    if (action === 'enable') setPermissionVisibility('fullAccess', true);
    else setPermissionMode('full-access');
    state.pendingFullAccessAction = 'select';
  };
  $('#fullAccessDialog').addEventListener('close', () => {
    state.pendingFullAccessAction = 'select';
    syncPermissionSettings();
  });
  $('#newTask').onclick = startNewTask;
  $('#threadPath').onclick = () => {
    if (state.config.fixedProject) {
      location.assign('/');
      return;
    }
    if (state.active) startNewTask();
    requestAnimationFrame(() => toggleProjectMenu());
  };
  const macKeyboard = /Mac|iPhone|iPad|iPod/i.test(navigator.platform);
  for (const key of document.querySelectorAll<HTMLElement>('[data-shortcut-key]')) {
    const shortcut = key.dataset.shortcutKey || '';
    const parts = shortcut.split('+').filter(Boolean);
    const keys = [macKeyboard ? '⌘' : 'Ctrl'];
    if (parts[0] === 'Shift') {
      keys.push(macKeyboard ? '⇧' : 'Shift');
      parts.shift();
    }
    keys.push(...parts);
    key.replaceChildren(...keys.map((value, index) => {
      const slot = document.createElement('span');
      slot.className = 'shortcut-keycap';
      slot.textContent = value;
      slot.setAttribute('aria-hidden', 'true');
      if (index < keys.length - 1) slot.classList.add('shortcut-keycap-modifier');
      return slot;
    }));
    key.setAttribute('aria-label', keys.join(' '));
  }
  $('#composerProjectButton').onclick = toggleProjectMenu;
  $('#projectlessOption').onclick = useProjectless;
  $('#accountButton').onclick = (e) => {
    e.stopPropagation();
    if (state.account?.type === 'chatgpt') toggleAccountMenu();
    else openSettings('general');
  };
  $('#toggleSummaryPanel').onclick = () => setSummaryPanelOpen($('#summaryPanel').hidden);
  $('#sidebarSearchButton').onclick = (event) => {
    event.stopPropagation();
    setSidebarSearchOpen($('#sidebarSearchPanel').hidden);
  };
  $('#sidebarSearchClose').onclick = () => {
    setSidebarSearchOpen(false);
    $('#sidebarSearchButton').focus();
  };
  $('#sidebarHelpButton').onclick = (event) => {
    event.stopPropagation();
    setSidebarHelpOpen($('#sidebarHelpMenu').hidden);
  };
  $('#sidebarHelpSettings').onclick = () => {
    setSidebarHelpOpen(false);
    openSettings('general-settings');
  };
  $('#sidebarHelpShortcuts').onclick = () => {
    setSidebarHelpOpen(false);
    openSettings('keyboard-shortcuts');
  };
  $('#accountSettings').onclick = () => openSettings('general-settings');
  $('#accountProfile').onclick = () => openSettings('profile');
  $('#accountUsage').onclick = () => openSettings('usage');
  $('#accountShortcuts').onclick = () => openSettings('keyboard-shortcuts');
  $('#settingsAutoReviewToggle').onchange = (event) =>
    setPermissionVisibility('autoReview', (event.currentTarget as HTMLInputElement).checked);
  $('#settingsFullAccessToggle').onchange = (event) => {
    if (!(event.currentTarget as HTMLInputElement).checked) {
      setPermissionVisibility('fullAccess', false);
      return;
    }
    (event.currentTarget as HTMLInputElement).checked = false;
    state.pendingFullAccessAction = 'enable';
    const dialog = $('#fullAccessDialog');
    if (!dialog.open) dialog.showModal();
  };
  $('#accountLogout').onclick = async () => {
    if (!await confirmAction(t('Log out?'), 'Log out')) return;
    try {
      await rpc('account/logout');
      toggleAccountMenu(false);
      await loadAccount(true);
    } catch (cause) {
      const error = toError(cause);
      toast(error.message);
    }
  };
  $('#settingsDialog').addEventListener('cancel', (event) => {
    event.preventDefault();
    closeSettings();
  });
  $('#languageSelect').value = i18n.preference;
  $('#languageSelect').onchange = (event) => i18n.setPreference((event.currentTarget as HTMLSelectElement).value);
  function refreshLocalizedRuntime() {
    $('#languageSelect').value = i18n.preference;
    if (!state.active) $('#threadTitle').textContent = t('New task');
    if (!state.folderBrowse.selected) $('#folderSelection').textContent = t('No folder selected');
    if (state.account) renderAccount(state.account);
    else
      for (const id of ['accountName', 'accountMenuName', 'settingsAccountName'])
        $(`#${id}`).textContent = t('Settings');
    syncPermissionControl();
    syncModelLabel();
    refreshComposerPlaceholder();
    renderContextUsage();
    renderChanges();
    syncComposerSubmitState();
    if (!$('#modelMenu').hidden) renderModelMenuMain();
    if ($('#settingsDialog').open) {
      const current =
        document.querySelector<HTMLElement>('[data-settings-page].active')?.dataset.settingsPage ||
        settingsRoutePage() ||
        'general-settings';
      setSettingsPage(current, { updateRoute: false });
      filterSettingsNavigation($('#settingsSearch').value);
    }
  }
  i18n.subscribe(refreshLocalizedRuntime);
  i18n.subscribe(renderAccountUsage);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') scheduleAccountUsageRefresh();
  });
  refreshLocalizedRuntime();
  $('#toggleSidePanel').onclick = () => setSidePanelOpen($('#sidePanel').hidden);
  $('#toggleBottomPanel').onclick = () => setBottomPanelOpen($('#bottomPanel').hidden);
  $('#closeBottomPanel').onclick = () => setBottomPanelOpen(false);
  $('#closeSidePanel').onclick = () => setSidePanelOpen(false);
  $('#closeSummaryPanel').onclick = () => setSummaryPanelOpen(false);
  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const image = target?.closest<HTMLElement>('[data-image-src]');
    if (image) {
      event.preventDefault();
      openImageViewer(
        image.dataset.imageSrc!,
        image.dataset.imageTitle || image.querySelector<HTMLImageElement>('img')?.alt || 'Image',
        image.dataset.imagePath || '',
      );
      return;
    }
    const citation = target?.closest<HTMLElement>('a[data-file-reference]');
    const preview = target?.closest<HTMLElement>('a[data-file-preview]');
    if (preview) {
      event.preventDefault();
      void openFilePreview(preview as HTMLAnchorElement);
    }
    if (citation) {
      event.preventDefault();
      const detail = {
        path: citation.dataset.fileReference,
        lineStart: Number(citation.dataset.fileLineStart) || null,
        lineEnd: Number(citation.dataset.fileLineEnd) || null,
      };
      dispatchEvent(new CustomEvent('ai-workbench:file-reference', { detail }));
      dispatchEvent(new CustomEvent('codex-webui:file-reference', { detail }));
    }
  });
  document.addEventListener('click', (e) => {
    const path = e.composedPath();
    if (!path.includes($('#modelPicker'))) closeModelMenu();
    if (!path.includes($('#permissionPicker'))) closePermissionMenu();
    if (!path.includes($('#accountMenu')) && !path.includes($('#accountButton'))) toggleAccountMenu(false);
    if (!path.includes($('#sidebarSearchPanel')) && !path.includes($('#sidebarSearchButton')))
      setSidebarSearchOpen(false);
    if (!path.includes($('#sidebarHelpMenu')) && !path.includes($('#sidebarHelpButton'))) setSidebarHelpOpen(false);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    scheduleThreadListRefresh(0);
    scheduleActiveThreadSync(0);
  });
  window.addEventListener('keydown', (e) => {
    if ($('#filePreview').open || (e.target instanceof Element && e.target.closest('.terminal-host'))) return;
    if (e.key === 'Escape') {
      if ($('#imageViewer').open) {
        e.preventDefault();
        closeImageViewer();
        return;
      }
      if (document.querySelector('dialog:modal, [popover]:popover-open:not(#toast)')) return;
      if (e.defaultPrevented) return;
      if (!$('#sidebarSearchPanel').hidden) {
        e.preventDefault();
        setSidebarSearchOpen(false);
        $('#sidebarSearchButton').focus();
        return;
      }
      if (!$('#sidebarHelpMenu').hidden) {
        e.preventDefault();
        setSidebarHelpOpen(false);
        $('#sidebarHelpButton').focus();
        return;
      }
      if ($('#settingsDialog').open) {
        e.preventDefault();
        closeSettings();
        return;
      }
      if (!$('#modelMenu').hidden) {
        e.preventDefault();
        closeModelMenu();
        $('#modelButton').focus();
        return;
      }
      if (document.body.classList.contains('mobile-sidebar-open')) {
        e.preventDefault();
        setMobileSidebarOpen(false);
        return;
      }
      if (!$('#permissionMenu').hidden) {
        e.preventDefault();
        closePermissionMenu();
        $('#modeButton').focus();
        return;
      }
      if (!$('#accountMenu').hidden) {
        e.preventDefault();
        toggleAccountMenu(false);
        $('#accountButton').focus();
        return;
      }
      if (document.body.classList.contains('side-panel-open')) setSidePanelOpen(false);
      else if (document.body.classList.contains('summary-panel-open')) setSummaryPanelOpen(false);
    }
    if ($('#settingsDialog').open || document.querySelector('dialog:modal')) return;
    if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
      e.preventDefault();
      startNewTask();
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 'j') {
      e.preventDefault();
      $('#toggleBottomPanel').click();
    }
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      setSidebarSearchOpen(true);
      requestAnimationFrame(() => $('#threadSearch').focus());
    }
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key === ',') {
      e.preventDefault();
      openSettings('general-settings');
    }
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'p') {
      e.preventDefault();
      if (!state.config.fixedProject) {
        if (state.active) startNewTask();
        requestAnimationFrame(() => toggleProjectMenu());
      }
    }
  });
  addEventListener('resize', () => {
    const compactSidebar = matchMedia('(pointer: coarse), (max-width: 480px)').matches || navigator.maxTouchPoints > 0;
    const mobileSidebar = document.documentElement.classList.contains('mobile-device');
    if (compactSidebar !== mobileSidebar) {
      if (mobileSidebar) setMobileSidebarOpen(false);
      const sidebarFocused = $('#sidebar').contains(document.activeElement);
      document.documentElement.classList.toggle('mobile-device', compactSidebar);
      if (compactSidebar && sidebarFocused) $('#toggleSidebar').focus();
      if (!compactSidebar && document.activeElement === $('#toggleSidebar')) $('#newTask').focus();
    }
    syncOverlayPanelMode();
    for (const selector of ['#modelMenu', '#permissionMenu', '#composerAutocomplete']) {
      fitComposerPopup($(selector));
    }
    for (const terminalState of Object.values(terminalStates))
      requestAnimationFrame(() => fitTerminal(terminalState));
  });

  return { setMobileSidebarOpen };
}
