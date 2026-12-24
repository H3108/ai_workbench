import { toError } from '../../common/errors.js';
import type { Translator, Rpc, AgentData } from '../types';
import { createLatestRequestGate } from '../core/ui-core.ts';
import { confirmAction } from '../core/runtime.ts';
import { createIntegrationEditor } from './integration-editor.ts';
import { createWorkspaceIntegrations } from './workspace-integrations.ts';
import { createMcpSettings } from './mcp-settings.ts';

export const integrationPages: Record<string, { method: string; key: string; empty: string; refresh?: string }> = {
  'skills-settings': { method: 'skills/list', key: 'skills', empty: 'No skills found', refresh: 'forceReload' },
  'plugins-settings': {
    method: 'plugin/list',
    key: 'plugins',
    empty: 'No plugins found',
    refresh: 'forceRefetch',
  },
  'hooks-settings': { method: 'hooks/list', key: 'hooks', empty: 'No hooks configured' },
  'git-settings': { method: 'host/git/status', key: 'files', empty: 'Working tree clean' },
  worktrees: { method: 'host/git/worktrees', key: 'worktrees', empty: 'No worktrees found' },
  connections: { method: 'mcpServerStatus/list', key: 'servers', empty: 'No MCP servers configured' },
};
const integrationTitles: Record<string, string> = {
  'skills-settings': 'Skills',
  'plugins-settings': 'Plugins',
  connections: 'Connections',
  'hooks-settings': 'Hooks',
  'git-settings': 'Git',
  worktrees: 'Worktrees',
};

export type IntegrationList = {
  page: string;
  items: AgentData[];
  cursor: string | null;
  loading: boolean;
  error: boolean;
  partial: boolean;
  catalogUnavailable?: boolean;
  summary?: string;
  [key: string]: unknown;
};

export function mountIntegrationSettings({
  $,
  t,
  rpc: bridgeRpc,
  isConnected,
  activeThreadId,
  currentCwd,
  isProjectlessDraft,
  addSkill,
  skillDisabled,
  openWorktree,
  pickWorktreeParent,
}: {
  $: typeof import('../core/runtime').$;
  t: Translator;
  rpc: Rpc;
  isConnected: () => boolean;
  activeThreadId: () => string | undefined;
  currentCwd: () => string;
  isProjectlessDraft: () => boolean;
  addSkill: (item: AgentData) => void;
  skillDisabled: (skill: AgentData) => void;
  openWorktree: (path: string) => void;
  pickWorktreeParent: (start: string, selected: (path: string) => void) => void;
}) {
  const integrationRequests = createLatestRequestGate();
  const integrationList: IntegrationList = { page: '', items: [], cursor: null, loading: false, error: false, partial: false };
  const rpc = (method: string, params: AgentData) =>
    bridgeRpc(method, { cwd: currentCwd() || undefined, ...params });
  const { editorField, showEditor, action } = createIntegrationEditor({
    $, t, currentPage: () => integrationList.page, refreshPage: page => loadIntegrationList(page, { refresh: true }),
  });
  const mcp = createMcpSettings({
    $, t, rpc, bridgeRpc, activeThreadId, integrationList, loadIntegrationList, renderIntegrationList,
    editorField, showEditor, action,
  });
  const workspace = createWorkspaceIntegrations({
    $, t, bridgeRpc, currentCwd, integrationList, loadIntegrationList, openWorktree, pickWorktreeParent,
    editorField, showEditor, action,
  });

  async function editIntegration() {
    if (integrationList.page === 'connections') mcp.edit();
    else await workspace.editWorkspace();
  }

  function renderIntegrationList() {
    const { page, items, cursor, loading, error, partial } = integrationList;
    const config = integrationPages[page];
    if (!config) return;
    const list = $('#integrationListItems');
    list.replaceChildren();
    workspace.renderWorkspaceActions(page);
    const rows = [...items];
    if (page === 'connections') mcp.mergeConfiguredRows(rows, loading, error);
    for (const item of rows) {
      const row = document.createElement('div');
      row.className = 'integration-row';
      const copy = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = item.title || item.name || (item.event ? t(item.event) : t('Hook'));
      const meta = document.createElement('small');
      const description = document.createElement('p');
      description.textContent = item.description || '';
      description.hidden = !description.textContent;
      const actions = document.createElement('div');
      actions.className = 'integration-row-actions';
      if (page === 'skills-settings') {
        meta.textContent = t(item.enabled ? 'Enabled' : 'Disabled');
        if (item.enabled) actions.append(action('Use in chat', () => addSkill(item)));
        actions.append(
          action(item.enabled ? 'Disable skill' : 'Enable skill', async () => {
            await rpc('skills/config/write', { path: item.path, enabled: !item.enabled });
            if (item.enabled) skillDisabled(item);
            if (integrationList.page === page) await loadIntegrationList(page, { refresh: true });
          }),
        );
      } else if (['hooks-settings', 'git-settings', 'worktrees'].includes(page)) {
        workspace.renderWorkspaceRow(page, item, name, meta, actions);
      } else if (page === 'plugins-settings') {
        const status = item.installed
          ? t(item.enabled ? 'Installed' : 'Disabled')
          : item.availability === 'DISABLED_BY_ADMIN'
            ? t('Disabled')
            : t('Available');
        meta.textContent = [item.marketplace, status].filter(Boolean).join(' · ');
        if (item.catalog && (item.installed || item.canInstall)) {
          actions.append(
            action(item.installed ? 'Uninstall plugin' : 'Install plugin', async () => {
              if (item.installed && !await confirmAction(t('Uninstall {name}?', { name: item.title }), 'Uninstall plugin')) return;
              const method = item.installed ? 'plugin/uninstall' : 'plugin/install';
              const result = await rpc(method, { pluginId: item.id, catalog: item.catalog });
              if (integrationList.page !== page) return;
              await loadIntegrationList(page, { refresh: true });
              if (integrationList.page === page && result.requiresAuthorization) {
                $('#integrationListStatus').textContent = t('The plugin requires authorization before use');
              }
            }),
          );
        }
      } else {
        mcp.renderRow(page, item, row, meta, actions);
      }
      copy.append(name, document.createElement('br'), meta, description);
      row.prepend(copy);
      if (actions.childElementCount) row.append(actions);
      list.append(row);
    }
    $('#integrationListTitle').textContent = t(integrationTitles[page]);
    $('#integrationListSummary').textContent = integrationList.summary || (page === 'hooks-settings' &&
      integrationList.projectConfigured && integrationList.projectTrusted === false
      ? t('Project hooks are saved. Trust the project configuration to load them.') : '');
    workspace.renderWorkspaceDetails(page);
    $('#integrationListStatus').textContent = page === 'connections'
      ? t(!isConnected() ? 'Connecting to Codex…' : mcp.loading ? 'Loading MCP configuration…' :
        mcp.error ? 'Could not load MCP configuration' : loading ? 'Checking MCP server status…' :
        error ? 'Could not check MCP server status. Refresh to try again.' : rows.length ? '' : config.empty)
      : integrationList.needsProject
      ? t('Select a Git project to use this setting')
      : error
      ? t('Could not load the list')
      : loading
        ? t('Loading…')
        : integrationList.notRepository
          ? t('The workspace is not a Git repository')
          : integrationList.catalogUnavailable
            ? t('No plugin catalog is available. Check the server connection and refresh.')
          : integrationList.truncated
            ? t('Showing the first 100 changed paths')
            : partial
              ? t('Some entries could not be loaded')
              : rows.length
                ? ''
                : t(config.empty);
    $('#integrationRefresh').disabled = loading || (page === 'connections' && (mcp.loading || mcp.reloading));
    const edit = document.querySelector<HTMLButtonElement>('#integrationEdit')!;
    edit.hidden = !['hooks-settings', 'worktrees', 'connections'].includes(page);
    edit.disabled = page === 'connections'
      ? !isConnected() || mcp.loading || mcp.reloading || !mcp.config
      : loading || error || Boolean(integrationList.needsProject || integrationList.notRepository) ||
        (page === 'hooks-settings' && !currentCwd());
    edit.textContent = t(page === 'hooks-settings' ? 'Edit project hooks' : page === 'connections' ? 'Add MCP server' : 'Create worktree');
    if (page !== 'connections') $('#integrationMcpNotice').hidden = true;
    $('#integrationReloadMcp').hidden = page !== 'connections';
    $('#integrationReloadMcp').disabled = !isConnected() || mcp.loading || mcp.reloading;
    $('#integrationMore').hidden = !cursor;
    $('#integrationMore').disabled = loading;
  }

  async function loadIntegrationList(page: string, { append = false, refresh = false } = {}) {
    const config = integrationPages[page];
    if (append && (integrationList.loading || !integrationList.cursor)) return;
    const id = integrationRequests.next();
    const cursor = integrationList.cursor;
    if (page !== integrationList.page || !append)
      Object.assign(integrationList, {
        items: [],
        cursor: null,
        partial: false,
        catalogUnavailable: false,
        summary: '',
        notRepository: false,
        truncated: false,
        projectConfigured: false,
        projectTrusted: undefined,
        details: undefined,
        recentRuns: undefined,
      });
    const connected = isConnected();
    if (page === 'connections' && !append) mcp.reset(connected);
    const needsProject = (page === 'git-settings' || page === 'worktrees') && !currentCwd();
    Object.assign(integrationList, { page, loading: connected && !needsProject, error: !connected, needsProject });
    renderIntegrationList();
    if (!connected || needsProject) return;
    const params: AgentData = {};
    if (page === 'skills-settings') params.projectless = isProjectlessDraft();
    if (refresh && config.refresh) params[config.refresh] = true;
    if (append) params.cursor = cursor;
    if (page === 'connections' && activeThreadId()) params.threadId = activeThreadId();
    if (page === 'connections' && !append) {
      if (!await mcp.loadConfig(() => integrationRequests.isCurrent(id))) return;
      renderIntegrationList();
      // Configuration is ready for management while Codex checks the remote tools.
      void loadStatus();
      return;
    }
    await loadStatus();

    async function loadStatus() {
      try {
        const value = await rpc(config.method, params);
        if (!integrationRequests.isCurrent(id)) return;
        integrationList.items = [...integrationList.items, ...value[config.key]];
        integrationList.cursor = value.nextCursor || null;
        integrationList.partial = Boolean(value.hasErrors);
        integrationList.catalogUnavailable = page === 'plugins-settings' && value.catalogAvailable === false;
        integrationList.summary = value.branch || '';
        integrationList.notRepository = value.repository === false;
        integrationList.truncated = value.truncated === true;
        integrationList.projectConfigured = value.projectConfigured;
        integrationList.projectTrusted = value.projectTrusted;
        integrationList.details = value.errors;
        integrationList.recentRuns = value.recentRuns;
      } catch {
        if (integrationRequests.isCurrent(id)) integrationList.error = true;
      } finally {
        if (integrationRequests.isCurrent(id)) {
          integrationList.loading = false;
          renderIntegrationList();
        }
      }
    }
  }

  $('#integrationRefresh').onclick = () => loadIntegrationList(integrationList.page, { refresh: true });
  $('#integrationEdit').onclick = async () => {
    try { await editIntegration(); }
    catch (cause) { $('#integrationListStatus').textContent = t(toError(cause).message); }
  };
  $('#integrationMore').onclick = () => loadIntegrationList(integrationList.page, { append: true });
  return loadIntegrationList;
}
