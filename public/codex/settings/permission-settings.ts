import type { Rpc, AgentData } from '../types';
import { createLatestRequestGate, fitComposerPopup } from '../core/ui-core.ts';
import { t, state, $, toast, escapeHtml, currentComposerCwd } from '../core/runtime.ts';
import { codexIcon } from '../core/codex-icons.ts';

export function createPermissionSettings({ rpc, closeModelMenu }: { rpc: Rpc; closeModelMenu: () => void }) {
  const permissionProfileRequestGate = createLatestRequestGate();
  let permissionProfileRequest: { cwd: string | null; promise: Promise<AgentData> } | undefined;
  const permissionModes = {
    default: {
      kind: 'legacy',
      label: 'Ask for approval',
      description: 'Always ask for permission before editing external files or using the internet',
      icon: 'shield',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
    },
    'guardian-approvals': {
      kind: 'legacy',
      label: 'Approve for me',
      description: 'Only ask for actions detected as potentially unsafe',
      icon: 'shield',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
      sandbox: 'workspace-write',
    },
    'full-access': {
      kind: 'legacy',
      label: 'Full access',
      description: 'Unrestricted access to the internet and any file on your computer',
      icon: 'terminal',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandbox: 'danger-full-access',
    },
  };
  const PERMISSION_PROFILE_PREFIX = 'profile:';
  const RESERVED_PERMISSION_PROFILE_IDS = new Set(['default', 'guardian-approvals', 'full-access', 'custom']);
  function permissionProfileCwd() {
    return state.projectless ? null : currentComposerCwd() || null;
  }
  function permissionProfileId(mode = state.permissionMode) {
    return String(mode || '').startsWith(PERMISSION_PROFILE_PREFIX)
      ? String(mode).slice(PERMISSION_PROFILE_PREFIX.length)
      : null;
  }
  function autoReviewSupported() {
    return state.account?.type === 'chatgpt';
  }
  type PermissionMode = {
    kind: string;
    mode: string;
    label: string;
    description: string;
    icon: string;
    allowed?: boolean;
    optionLabel?: string;
    profileId?: string;
    approvalPolicy?: string;
    approvalsReviewer?: string;
    sandbox?: string;
  };
  function permissionModeDefinition(mode = state.permissionMode): PermissionMode | null {
    if (permissionModes[mode as keyof typeof permissionModes])
      return { mode, ...permissionModes[mode as keyof typeof permissionModes] };
    const profileId = permissionProfileId(mode),
      profile = profileId && state.permissionProfiles.find((item) => item.id === profileId);
    return profile
      ? {
          kind: 'profile',
          mode,
          profileId,
          label: profile.id,
          description: profile.description || 'Custom permission profile',
          icon: 'file',
          allowed: profile.allowed !== false,
        }
      : null;
  }
  function permissionModeAvailable(mode = state.permissionMode) {
    const selected = permissionModeDefinition(mode);
    if (!selected || selected.allowed === false) return false;
    if (mode === 'guardian-approvals') return autoReviewSupported();
    if (mode === 'full-access') return state.permissionVisibility.fullAccess;
    return true;
  }
  function normalizePermissionMode() {
    if (permissionModeAvailable()) return;
    state.permissionMode = 'default';
    localStorage.setItem('codex-webui-permission-mode', 'default');
  }
  function selectedPermission() {
    normalizePermissionMode();
    return permissionModeDefinition() || { mode: 'default', ...permissionModes.default };
  }
  function setPermissionProfiles(profiles: AgentData[] = []) {
    const seen = new Set();
    state.permissionProfiles = (Array.isArray(profiles) ? profiles : []).flatMap((profile) => {
      if (!profile || typeof profile.id !== 'string') return [];
      const id = profile.id.trim(),
        key = id.toLocaleLowerCase();
      if (!id || id.startsWith(':') || RESERVED_PERMISSION_PROFILE_IDS.has(key) || seen.has(key)) return [];
      seen.add(key);
      return [
        {
          id,
          description: typeof profile.description === 'string' ? profile.description : '',
          allowed: profile.allowed !== false,
        },
      ];
    });
    normalizePermissionMode();
    syncPermissionControl();
  }
  async function loadPermissionProfiles() {
    if (!state.connected) return;
    const requestId = permissionProfileRequestGate.next();
    const cwd = permissionProfileCwd();
    if (!permissionProfileRequest || permissionProfileRequest.cwd !== cwd) {
      const promise = rpc('permissionProfile/list', { cwd, limit: 100 }).finally(() => {
        if (permissionProfileRequest?.promise === promise) permissionProfileRequest = undefined;
      });
      permissionProfileRequest = { cwd, promise };
    }
    try {
      const result = await permissionProfileRequest.promise;
      if (permissionProfileRequestGate.isCurrent(requestId)) setPermissionProfiles(result.data || []);
    } catch {
      if (permissionProfileRequestGate.isCurrent(requestId)) setPermissionProfiles([]);
    }
  }
  function permissionThreadPolicy() {
    const selected = selectedPermission();
    if (selected.kind === 'profile') return { permissions: selected.profileId };
    return {
      approvalPolicy: selected.approvalPolicy,
      approvalsReviewer: selected.approvalsReviewer,
      sandbox: selected.sandbox,
    };
  }
  function permissionTurnPolicy(cwd: string) {
    const selected = selectedPermission();
    if (selected.kind === 'profile')
      return { permissions: selected.profileId, approvalPolicy: null, approvalsReviewer: null };
    const sandboxPolicy =
      selected.sandbox === 'danger-full-access'
        ? { type: 'dangerFullAccess' }
        : {
            type: 'workspaceWrite',
            writableRoots: cwd ? [cwd] : [],
            networkAccess: false,
            excludeTmpdirEnvVar: false,
            excludeSlashTmp: false,
          };
    return {
      permissions: null,
      approvalPolicy: selected.approvalPolicy,
      approvalsReviewer: selected.approvalsReviewer,
      sandboxPolicy,
    };
  }
  function renderPermissionMenu() {
    const list = $('#permissionOptions');
    if (!list) return;
    const focusedMode = document.activeElement instanceof HTMLElement && list.contains(document.activeElement)
      ? document.activeElement.dataset.permissionMode
      : undefined;
    list.innerHTML = '';
    const modes = ['default'];
    if (autoReviewSupported()) modes.push('guardian-approvals');
    if (state.permissionVisibility.fullAccess) modes.push('full-access');
    for (const profile of state.permissionProfiles) modes.push(`${PERMISSION_PROFILE_PREFIX}${profile.id}`);
    for (const mode of modes) {
      const option = permissionModeDefinition(mode);
      if (!option) continue;
      const checked = mode === state.permissionMode,
        button = document.createElement('button');
      button.type = 'button';
      button.className = 'permission-option';
      button.dataset.permissionMode = mode;
      button.role = 'menuitemradio';
      button.disabled = option.allowed === false;
      button.setAttribute('aria-checked', String(checked));
      const description = option.allowed === false ? 'Not allowed by managed settings' : option.description;
      button.innerHTML = `<span class="permission-option-icon">${codexIcon(option.icon)}</span><span class="permission-option-copy"><strong>${escapeHtml(option.optionLabel || option.label)}</strong><small>${escapeHtml(description)}</small></span><span class="permission-option-check">${checked ? codexIcon('check') : ''}</span>`;
      button.onclick = () => choosePermissionMode(mode);
      list.append(button);
      if (mode === focusedMode && !button.disabled) button.focus({ preventScroll: true });
    }
  }
  function syncPermissionSettings() {
    const autoRow = $('#settingsAutoReviewRow'),
      autoToggle = $('#settingsAutoReviewToggle'),
      fullToggle = $('#settingsFullAccessToggle');
    if (autoRow) autoRow.hidden = true;
    if (autoToggle) autoToggle.checked = autoReviewSupported();
    if (fullToggle) fullToggle.checked = state.permissionVisibility.fullAccess;
  }
  function syncPermissionControl() {
    normalizePermissionMode();
    const selected = selectedPermission();
    $('#modeButton .control-label').textContent = t(state.planMode ? 'Plan mode' : selected.label);
    $('#modeButton').classList.toggle('active', state.planMode || state.permissionMode !== 'default');
    if ($('#settingsPermissionValue')) $('#settingsPermissionValue').textContent = t(selected.label);
    syncPermissionSettings();
    renderPermissionMenu();
  }
  function setPermissionMode(mode: string) {
    if (!permissionModeAvailable(mode)) return;
    const selected = permissionModeDefinition(mode);
    if (!selected) return;
    state.permissionMode = mode;
    localStorage.setItem('codex-webui-permission-mode', mode);
    syncPermissionControl();
    closePermissionMenu();
    toast(selected.label);
  }
  function setPermissionVisibility(kind: string, enabled: boolean) {
    state.permissionVisibility[kind as keyof typeof state.permissionVisibility] = Boolean(enabled);
    localStorage.setItem(
      kind === 'autoReview' ? 'codex-webui-permission-auto-review' : 'codex-webui-permission-full-access',
      String(Boolean(enabled)),
    );
    normalizePermissionMode();
    syncPermissionControl();
  }
  function openPermissionMenu() {
    closeModelMenu();
    syncPermissionControl();
    const menu = $('#permissionMenu');
    menu.hidden = false;
    fitComposerPopup(menu);
    $('#modeButton').setAttribute('aria-expanded', 'true');
    const selected = $('#permissionOptions').querySelector<HTMLElement>('.permission-option[aria-checked="true"]:not(:disabled)');
    (selected ?? $('#permissionOptions').querySelector<HTMLElement>('.permission-option:not(:disabled)'))?.focus();
  }
  $('#permissionMenu').addEventListener('keydown', (event) => {
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const options = [...$('#permissionOptions').querySelectorAll<HTMLButtonElement>('.permission-option:not(:disabled)')];
    if (!options.length) return;
    event.preventDefault();
    const current = options.findIndex((option) => option === document.activeElement);
    let next = 0;
    if (event.key === 'End') next = options.length - 1;
    else if (event.key === 'ArrowDown') next = (current + 1) % options.length;
    else if (event.key === 'ArrowUp') next = (current < 0 ? options.length - 1 : current + options.length - 1) % options.length;
    options[next].focus();
  });
  function closePermissionMenu() {
    const menu = $('#permissionMenu');
    menu.hidden = true;
    $('#modeButton').setAttribute('aria-expanded', 'false');
  }
  function togglePermissionMenu() {
    if ($('#permissionMenu').hidden) openPermissionMenu();
    else closePermissionMenu();
  }
  function choosePermissionMode(mode: string) {
    closePermissionMenu();
    $('#modeButton').focus({ preventScroll: true });
    if (mode === 'full-access' && state.permissionMode !== 'full-access') {
      state.pendingFullAccessAction = 'select';
      const dialog = $('#fullAccessDialog');
      if (!dialog.open) dialog.showModal();
      return;
    }
    setPermissionMode(mode);
  }
  return {
    permissionProfileCwd,
    setPermissionProfiles,
    togglePermissionMenu,
    setPermissionVisibility,
    setPermissionMode,
    syncPermissionSettings,
    syncPermissionControl,
    closePermissionMenu,
    selectedPermission,
    permissionThreadPolicy,
    permissionTurnPolicy,
    renderPermissionMenu,
    loadPermissionProfiles,
  };
}
