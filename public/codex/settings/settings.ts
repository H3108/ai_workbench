import type { Rpc, AgentData, Timer, ModelInfo } from '../types';
import { createLatestRequestGate } from '../core/ui-core.ts';
import { state, $, t, shortPath, currentComposerCwd } from '../core/runtime.ts';
import { normalizeBrowserUrl } from '../panels/browser-panel.ts';
import { codexIcon } from '../core/codex-icons.ts';
import { integrationPages } from './integration-settings.ts';
import { webSearchModes, type WebSearchSettings } from '../../../shared/web-search';
import { toError } from '../../common/errors.js';

export function createSettings({
  rpc,
  syncPermissionSettings,
  syncPermissionControl,
  modelDisplay,
  chooseModel,
  chooseEffort,
  reasoningLabel,
  selectedPermission,
  loadArchivedThreads,
  loadIntegrationList,
  openBrowserPreview,
}: {
  rpc: Rpc;
  syncPermissionSettings: () => void;
  syncPermissionControl: () => void;
  modelDisplay: (model: ModelInfo | undefined) => string;
  chooseModel: (model: string) => void;
  chooseEffort: (effort: string) => void;
  reasoningLabel: (effort: string) => string;
  selectedPermission: () => AgentData;
  loadArchivedThreads: (append?: boolean) => Promise<void>;
  loadIntegrationList: (page: string) => Promise<void>;
  openBrowserPreview: (url?: string) => void;
}) {
  let settingsMobileLayout = matchMedia('(max-width:480px)').matches;
  let settingsReturnFocus: HTMLElement | null = null;
  const accountRequestGate = createLatestRequestGate();
  const accountUsageRequestGate = createLatestRequestGate();
  let accountUsage: AgentData | null = null;
  let accountUsageRefreshTimer: Timer | undefined;
  async function loadAccount(refresh = false) {
    const requestId = accountRequestGate.next();
    accountUsageRequestGate.next();
    clearTimeout(accountUsageRefreshTimer);
    accountUsage = null;
    renderAccountUsage();
    try {
      const response = await fetch(`/api/account${refresh ? '?refresh=1' : ''}`, { cache: 'no-store' }),
        account = await response.json();
      if (!response.ok) throw new Error(account.error || 'Cannot load account');
      if (!accountRequestGate.isCurrent(requestId)) return;
      renderAccount(account);
      loadAccountUsage();
    } catch {
      if (accountRequestGate.isCurrent(requestId))
        renderAccount({ displayName: null, avatarUrl: null, planType: null, initials: '?' });
    }
  }
  async function loadAccountUsage() {
    if (!state.connected || state.account?.type !== 'chatgpt') return;
    const requestId = accountUsageRequestGate.next();
    try {
      const usage = await rpc('account/rateLimits/read');
      if (!accountUsageRequestGate.isCurrent(requestId) || state.account?.type !== 'chatgpt') return;
      accountUsage = usage?.rateLimitsByLimitId?.codex ?? usage?.rateLimits;
      renderAccountUsage();
    } catch {
      /* Usage may be unavailable for this account or app-server version. */
    }
  }
  function scheduleAccountUsageRefresh() {
    clearTimeout(accountUsageRefreshTimer);
    accountUsageRefreshTimer = setTimeout(loadAccountUsage, 500);
  }
  function renderAccountUsage() {
    const windows = state.account?.type === 'chatgpt' ? [accountUsage?.primary, accountUsage?.secondary] : [];
    for (const row of document.querySelectorAll<HTMLElement>('[data-usage-window]')) {
      const window = windows.find((item) => item?.windowDurationMins === Number(row.dataset.duration));
      row.hidden = !Number.isFinite(window?.usedPercent);
      if (row.hidden) continue;
      const remaining = Math.max(0, Math.min(100, 100 - window.usedPercent));
      const value = new Intl.NumberFormat(document.documentElement.lang, {
        style: 'percent',
        maximumFractionDigits: 1,
      }).format(remaining / 100);
      row.querySelector<HTMLElement>('[data-usage-value]')!.textContent = value;
      row.title = t('{window}: {percent} remaining', { window: t(row.dataset.label ?? ''), percent: value });
    }
    $('#sidebarUsage').hidden = !$('#sidebarUsage').querySelector('[data-usage-window]:not([hidden])');
    $('#settingsUsageEmpty').hidden = Boolean(
      $('#settingsUsage').querySelector('[data-usage-window]:not([hidden])'),
    );
  }
  function renderAccount(account: AgentData) {
    state.account = account;
    const displayName = account?.displayName?.trim() || t('Settings'),
      initials = account?.initials?.trim() || '?',
      type = account?.type || 'unknown',
      plan = account?.planType
        ? `${account.planType.charAt(0).toUpperCase()}${account.planType.slice(1)} plan`
        : type === 'apiKey'
          ? t('API key mode')
          : type === 'amazonBedrock'
            ? 'Amazon Bedrock'
            : '';
    const profileMenuAvailable = type === 'chatgpt';
    $('#accountName').textContent = displayName;
    $('#accountMenuName').textContent = displayName;
    $('#settingsAccountName').textContent = displayName;
    $('#accountFooterMeta').textContent = '';
    $('#accountMenuSubtitle').textContent = plan;
    $('#settingsAccountMeta').textContent = plan || t('Codex account');
    $('#accountButton').setAttribute('aria-label', profileMenuAvailable ? 'Open profile menu' : 'Open settings');
    const avatarUrl =
        profileMenuAvailable &&
        typeof account?.avatarUrl === 'string' &&
        account.avatarUrl.startsWith('/api/account/avatar')
          ? account.avatarUrl
          : '',
      profileAvatars = [$('#accountMenuAvatar'), $('#settingsAccountAvatar')],
      footerAvatar = $('#accountAvatar'),
      profileAvatarClass = (avatar: AgentData) =>
        `account-avatar${avatar.id === 'accountMenuAvatar' ? ' account-menu-avatar' : ''}`;
    for (const avatar of profileAvatars) {
      avatar.dataset.imageUrl = avatarUrl;
      avatar.className = `${profileAvatarClass(avatar)} account-initials`;
      avatar.textContent = initials;
    }
    if (profileMenuAvailable) {
      footerAvatar.dataset.imageUrl = avatarUrl;
      footerAvatar.className = 'account-avatar account-initials';
      footerAvatar.textContent = initials;
      profileAvatars.unshift(footerAvatar);
    } else {
      footerAvatar.dataset.imageUrl = '';
      footerAvatar.className = 'account-avatar account-settings-icon';
      footerAvatar.innerHTML = codexIcon('wrench');
    }
    if (avatarUrl) {
      const image = new Image();
      image.alt = '';
      image.src = `${avatarUrl}?v=${Date.now()}`;
      image.onload = () => {
        for (const avatar of profileAvatars) {
          if (avatar.dataset.imageUrl !== avatarUrl) continue;
          avatar.className = profileAvatarClass(avatar);
          avatar.replaceChildren(image.cloneNode());
        }
      };
      image.onerror = () => {
        for (const avatar of profileAvatars) {
          if (avatar.dataset.imageUrl !== avatarUrl) continue;
          avatar.className = `${profileAvatarClass(avatar)} account-initials`;
          avatar.textContent = initials;
        }
      };
    }
    if (!profileMenuAvailable) toggleAccountMenu(false);
    const apiMode = !profileMenuAvailable;
    $('#accountProfile').hidden = apiMode;
    $('#accountUsage').hidden = apiMode;
    $('#accountLogout').hidden = apiMode;
    for (const accountSettingsPage of document.querySelectorAll<HTMLElement>(
      '[data-settings-page="profile"], [data-settings-page="usage"]',
    )) {
      accountSettingsPage.dataset.settingsAvailable = String(!apiMode);
      if (apiMode && accountSettingsPage.classList.contains('active')) setSettingsPage('general-settings');
    }
    filterSettingsNavigation($('#settingsSearch').value);
    renderAccountUsage();
    syncPermissionSettings();
    syncPermissionControl();
  }
  function toggleAccountMenu(force?: boolean) {
    const menu = $('#accountMenu'),
      open = force ?? menu.hidden;
    menu.hidden = !open;
    $('#accountButton').setAttribute('aria-expanded', String(open));
  }
  const settingsPageAliases: Record<string, string> = {
    general: 'general-settings',
    account: 'profile',
    keyboard: 'keyboard-shortcuts',
  };
  const settingsPages: Record<string, AgentData> = {
    'general-settings': { title: 'General' },
    appearance: { title: 'Appearance' },
    agent: { title: 'Configuration' },
    profile: { title: 'Profile' },
    usage: { title: 'Usage' },
    'keyboard-shortcuts': { title: 'Keyboard shortcuts' },
    'plugins-settings': { title: 'Plugins' },
    'skills-settings': { title: 'Skills' },
    'browser-use': { title: 'Browser' },
    connections: { title: 'Connections' },
    'code-review': { title: 'Code review' },
    'git-settings': { title: 'Git' },
    'hooks-settings': { title: 'Hooks' },
    worktrees: { title: 'Worktrees' },
    'data-controls': { title: 'Archived chats' },
  };
  function normalizeSettingsPage(page = 'general-settings') {
    const candidate = Object.hasOwn(settingsPageAliases, page) ? settingsPageAliases[page] : page;
    if ((candidate === 'profile' || candidate === 'usage') && state.account && state.account.type !== 'chatgpt')
      return 'general-settings';
    return Object.hasOwn(settingsPages, candidate) ? candidate : 'general-settings';
  }
  function settingsRoutePage(pathname = location.pathname) {
    const match = pathname.match(/^\/settings(?:\/([^/]+))?\/?$/);
    return match ? normalizeSettingsPage(match[1] || 'general-settings') : null;
  }
  const model = $('#settingsModel');
  const effort = $('#settingsEffort');
  function syncAgentModels() {
    model.replaceChildren(...state.models.map(item => new Option(modelDisplay(item), item.model)));
    if (!model.length) model.add(new Option(t(state.connected ? 'Select model' : 'Connecting to Codex…'), ''));
    model.value = state.selectedModel || '';
    model.disabled = state.models.length === 0;
    const source = $('#effortSelect');
    effort.replaceChildren(...Array.from(source.options, item => new Option(reasoningLabel(item.value), item.value)));
    effort.value = source.value;
    effort.disabled = source.length < 2;
    effort.closest('label')!.hidden = source.length === 0;
  }
  model.onchange = () => {
    chooseModel(model.value);
    syncAgentModels();
  };
  effort.onchange = () => chooseEffort(effort.value);

  const address = $('#settingsBrowserUrl');
  const addressError = $('#settingsBrowserError');
  const runtimeSave = $('#settingsRuntimeSave') as HTMLButtonElement;
  const runtimeError = $('#settingsRuntimeError');
  let runtimeSettings: AgentData | null = null;
  address.oninput = () => {
    address.removeAttribute('aria-invalid');
    addressError.hidden = true;
  };
  $('#settingsBrowserForm').onsubmit = event => {
    event.preventDefault();
    const target = address.value.trim() ? normalizeBrowserUrl(address.value) : null;
    if (target?.error) {
      addressError.textContent = t(target.error);
      addressError.hidden = false;
      address.setAttribute('aria-invalid', 'true');
      address.focus();
      return;
    }
    closeSettings();
    openBrowserPreview(target?.url || undefined);
  };

  async function loadRuntimeSettings() {
    runtimeError.hidden = true;
    try {
      runtimeSettings = await rpc('host/runtime/settings/read');
      ($('#settingsBrowserAgentToggle') as HTMLInputElement).checked = runtimeSettings.browserEnabled !== false;
      ($('#settingsComputerUseToggle') as HTMLInputElement).checked = runtimeSettings.computerEnabled !== false;
      ($('#settingsBrowserOrigins') as HTMLTextAreaElement).value = Array.isArray(runtimeSettings.allowedOrigins)
        ? runtimeSettings.allowedOrigins.join('\n') : '';
      ($('#settingsBrowserSessions') as HTMLSelectElement).value = String(runtimeSettings.maxBrowserSessions || 4);
      ($('#settingsRuntimeTimeout') as HTMLSelectElement).value = String(runtimeSettings.runtimeTimeoutMs || 90000);
      const protocol = state.config.codexProtocol?.userAgent;
      $('#settingsRuntimeStatus').textContent = `${t(runtimeSettings.availability?.browser ? 'Agent browser is available for new conversations. Browser actions require your approval.' : 'Agent browser runtime unavailable')}${protocol ? ` · ${protocol}` : ''}`;
    } catch (cause) {
      runtimeError.textContent = toError(cause).message;
      runtimeError.hidden = false;
    }
  }
  runtimeSave.onclick = async () => {
    runtimeSave.disabled = true;
    runtimeError.hidden = true;
    try {
      const origins = ($('#settingsBrowserOrigins') as HTMLTextAreaElement).value.split(/\r?\n|[,;\s]+/).map(value => value.trim()).filter(Boolean);
      runtimeSettings = await rpc('host/runtime/settings/save', {
        browserEnabled: ($('#settingsBrowserAgentToggle') as HTMLInputElement).checked,
        computerEnabled: ($('#settingsComputerUseToggle') as HTMLInputElement).checked,
        allowedOrigins: origins,
        maxBrowserSessions: Number(($('#settingsBrowserSessions') as HTMLSelectElement).value),
        runtimeTimeoutMs: Number(($('#settingsRuntimeTimeout') as HTMLSelectElement).value),
      });
      state.config.agentRuntime = {
        browser: runtimeSettings.availability?.browser && runtimeSettings.browserEnabled !== false,
        computer: runtimeSettings.availability?.computer && runtimeSettings.computerEnabled !== false,
      };
      runtimeError.textContent = t('Runtime settings saved');
      runtimeError.hidden = false;
    } catch (cause) {
      runtimeError.textContent = toError(cause).message;
      runtimeError.hidden = false;
    } finally { runtimeSave.disabled = false; }
  };

  function renderWebSearch(rows: HTMLElement) {
    const cwd = currentComposerCwd() || undefined;
    const names = { disabled: 'Disabled', cached: 'Cached', indexed: 'Indexed', live: 'Live' };
    const row = document.createElement('label');
    row.className = 'settings-row settings-select-row';
    const copy = document.createElement('span');
    const label = document.createElement('strong');
    label.textContent = t('Web search');
    const status = document.createElement('small');
    status.setAttribute('role', 'status');
    const select = document.createElement('select');
    select.id = 'settingsWebSearch';
    select.className = 'settings-select';
    select.setAttribute('aria-label', t('Web search'));
    select.append(new Option(t('Codex default'), ''));
    for (const mode of webSearchModes) select.append(new Option(t(names[mode]), mode));
    copy.append(label, status);
    row.append(copy, select);
    rows.append(row);
    let revision: string | null = null;
    function show(result: WebSearchSettings) {
      revision = result.revision;
      select.value = result.userMode ?? '';
      status.textContent = t('Effective mode: {mode}', {
        mode: t(result.mode === null ? 'Codex default' : names[result.mode]),
      });
    }
    async function load() {
      select.disabled = true;
      status.textContent = t(state.connected ? 'Loading…' : 'Connecting to Codex…');
      if (!state.connected) return;
      try {
        show(await rpc('host/web-search/read', { cwd }));
      } catch (cause) {
        revision = null;
        status.textContent = t(toError(cause).message);
      } finally {
        select.disabled = !revision;
      }
    }
    select.onchange = async () => {
      const mode = select.value || null;
      select.disabled = true;
      status.textContent = t('Saving…');
      try {
        show(await rpc('host/web-search/save', { cwd, mode, revision }));
      } catch (cause) {
        await load();
        status.textContent = t(toError(cause).message);
      } finally {
        select.disabled = !revision;
      }
    };
    void load();
  }
  function setSettingsPage(page = 'general-settings', { updateRoute = true } = {}) {
    const selected = normalizeSettingsPage(page),
      contentPage = integrationPages[selected] ? 'integration-list' : selected;
    for (const button of document.querySelectorAll<HTMLElement>('[data-settings-page]'))
      button.classList.toggle('active', button.dataset.settingsPage === selected);
    for (const content of document.querySelectorAll<HTMLElement>('[data-settings-content]'))
      content.hidden = content.dataset.settingsContent !== contentPage;
    if (selected === 'agent') {
      syncAgentModels();
      $('#settingsApproval').textContent = t(selectedPermission().label);
      const container = $('#settingsSearchMode');
      container.replaceChildren();
      renderWebSearch(container);
    }
    if (selected === 'browser-use') {
      $('#settingsRuntimeStatus').textContent = t(state.config.agentRuntime?.browser
        ? 'Agent browser is available for new conversations. Browser actions require your approval.'
        : 'Open a site in the Browser panel. Agent control needs a connected browser runtime.');
      address.value = '';
      address.removeAttribute('aria-invalid');
      addressError.hidden = true;
      void loadRuntimeSettings();
    }
    if (selected === 'data-controls') void loadArchivedThreads();
    if (selected === 'usage') {
      renderAccountUsage();
      scheduleAccountUsageRefresh();
    }
    if (integrationPages[selected]) void loadIntegrationList(selected);
    $('#settingsPageTitle').textContent = t(settingsPages[selected].title);
    $('#settingsContent')?.scrollTo({ top: 0 });
    if (updateRoute && settingsRoutePage())
      history.replaceState({ ...history.state, codexWebuiSettings: true }, '', `/settings/${selected}`);
  }
  function filterSettingsNavigation(query = '') {
    const normalized = query.trim().toLocaleLowerCase(),
      clear = $('#clearSettingsSearch');
    let visible = 0;
    if (clear) clear.hidden = !normalized;
    for (const group of document.querySelectorAll<HTMLElement>('[data-settings-group]')) {
      let groupVisible = 0;
      for (const button of group.querySelectorAll<HTMLElement>('[data-settings-page]')) {
        const available = button.dataset.settingsAvailable !== 'false',
          matches = !normalized || button.textContent.toLocaleLowerCase().includes(normalized);
        button.hidden = !available || !matches;
        if (!button.hidden) {
          groupVisible++;
          visible++;
        }
      }
      group.hidden = groupVisible === 0;
    }
    $('#settingsNavEmpty').hidden = visible !== 0;
  }
  function clearSettingsSearch() {
    const input = $('#settingsSearch');
    input.value = '';
    filterSettingsNavigation();
    input.focus();
  }
  function showSettingsMobileNavigation() {
    const dialog = $('#settingsDialog');
    dialog.dataset.mobilePage = 'false';
    requestAnimationFrame(() => $('#settingsSearch').focus());
  }
  function focusSettingsPage() {
    document.querySelector<HTMLElement>('[data-settings-content]:not([hidden]) .settings-mobile-back')?.focus();
  }
  for (const button of document.querySelectorAll<HTMLElement>('[data-settings-page]')) {
    button.onclick = () => {
      setSettingsPage(button.dataset.settingsPage);
      if (!settingsMobileLayout) return;
      $('#settingsDialog').dataset.mobilePage = 'true';
      focusSettingsPage();
    };
  }
  function syncSettingsResponsiveLayout() {
    const mobile = matchMedia('(max-width:480px)').matches;
    if (mobile === settingsMobileLayout) return;
    settingsMobileLayout = mobile;
    const dialog = $('#settingsDialog');
    if (dialog.open) dialog.dataset.mobilePage = String(mobile);
  }
  function hideSettings() {
    const dialog = $('#settingsDialog');
    if (!dialog.open) return;
    dialog.close();
    $('#app').inert = false;
    document.body.classList.remove('settings-open');
    if (settingsReturnFocus?.isConnected) settingsReturnFocus.focus({ preventScroll: true });
    settingsReturnFocus = null;
  }
  function closeSettings() {
    if (settingsRoutePage()) {
      if (typeof history.state?.codexSettingsReturnPath === 'string') {
        history.back();
        return;
      }
      history.replaceState({}, '', '/codex');
      hideSettings();
      return;
    }
    hideSettings();
  }
  $('#closeSettingsNav').onclick = closeSettings;
  $('#settingsMobileBack').onclick = showSettingsMobileNavigation;
  for (const button of document.querySelectorAll<HTMLElement>('.settings-page .settings-mobile-back'))
    button.onclick = showSettingsMobileNavigation;
  $('#settingsSearch').oninput = (event) =>
    filterSettingsNavigation((event.currentTarget as HTMLInputElement).value);
  $('#clearSettingsSearch').onclick = clearSettingsSearch;
  $('#settingsSearch').onkeydown = (event) => {
    if (event.key === 'Escape' && (event.currentTarget as HTMLInputElement).value) {
      event.preventDefault();
      clearSettingsSearch();
    }
  };
  addEventListener('resize', syncSettingsResponsiveLayout);
  addEventListener('popstate', () => {
    const page = settingsRoutePage();
    if (page) {
      showSettings(page, { updateRoute: false });
      return;
    }
    hideSettings();
  });
  function showSettings(page = 'general-settings', { updateRoute = true } = {}) {
    const dialog = $('#settingsDialog');
    if (!dialog.open) {
      const active = document.activeElement;
      settingsReturnFocus = $('#accountMenu').contains(active)
        ? $('#accountButton')
        : $('#sidebarHelpMenu').contains(active)
          ? $('#sidebarHelpButton')
          : active instanceof HTMLElement && active !== document.body
            ? active
            : null;
    }
    toggleAccountMenu(false);
    syncPermissionSettings();
    $('#settingsPermissionValue').textContent = t(selectedPermission().label);
    $('#settingsProjectValue').textContent = state.projectless
      ? t('No project')
      : shortPath(state.active?.cwd || $('#projectPath').textContent);
    const roots = state.config.projectLocations?.map(location => shortPath(location.path)).filter(Boolean) || [];
    $('#settingsProjectRootsValue').textContent = roots.length ? roots.join(' · ') : t('No project roots');
    $('#settingsSearch').value = '';
    filterSettingsNavigation();
    setSettingsPage(page, { updateRoute });
    const mobile = matchMedia('(max-width:480px)').matches;
    settingsMobileLayout = mobile;
    dialog.dataset.mobilePage = String(mobile);
    if (!dialog.open) dialog.show();
    $('#app').inert = true;
    document.body.classList.add('settings-open');
    requestAnimationFrame(() => {
      if (mobile) focusSettingsPage();
      else $('#closeSettingsNav').focus();
    });
  }
  function openSettings(page = 'general-settings') {
    const selected = normalizeSettingsPage(page),
      current = settingsRoutePage();
    if (!current) {
      history.pushState(
        { codexWebuiSettings: true, codexSettingsReturnPath: location.pathname + location.search + location.hash },
        '',
        `/settings/${selected}`,
      );
    } else if (current !== selected) {
      history.replaceState({ ...history.state, codexWebuiSettings: true }, '', `/settings/${selected}`);
    }
    showSettings(selected, { updateRoute: false });
  }
  return {
    loadAccount,
    closeSettings,
    scheduleAccountUsageRefresh,
    toggleAccountMenu,
    openSettings,
    setSettingsPage,
    renderAccount,
    settingsRoutePage,
    filterSettingsNavigation,
    renderAccountUsage,
    syncAgentModels,
    showSettings,
  };
}
