import { toError } from '../../common/errors.js';
import { confirmAction } from '../core/runtime.ts';
import type { Translator, Rpc, AgentData } from '../types';
import type { IntegrationList } from './integration-settings.ts';
import type { createIntegrationEditor } from './integration-editor.ts';

type McpEntry = { name: string; transport: 'http' | 'stdio'; enabled: boolean };

export function createMcpSettings({
  $, t, rpc, bridgeRpc, activeThreadId, integrationList, loadIntegrationList, renderIntegrationList,
  editorField, showEditor, action,
}: {
  $: typeof import('../core/runtime').$;
  t: Translator;
  rpc: (method: string, params: AgentData) => Promise<AgentData>;
  bridgeRpc: Rpc;
  activeThreadId: () => string | undefined;
  integrationList: IntegrationList;
  loadIntegrationList: (page: string, options?: { refresh?: boolean }) => Promise<void>;
  renderIntegrationList: () => void;
} & ReturnType<typeof createIntegrationEditor>) {
  const mcpRuntimeStatus: Record<string, string> = {
    checking: 'Checking connection…',
    notStarted: 'Not started',
    starting: 'Starting',
    connected: 'Connected',
    authenticationRequired: 'Authentication required',
    failed: 'Connection failed',
    cancelled: 'Cancelled',
    disabled: 'Disabled',
  };
  const mcpAuthStatus: Record<string, string> = {
    unknown: 'Status unknown',
    unsupported: 'No authentication required',
    notLoggedIn: 'Authentication required',
    bearerToken: 'Using bearer token',
    oAuth: 'Using OAuth',
  };
  let mcpConfig: { revision: string; entries: McpEntry[] } | undefined;
  let mcpConfigLoading = false;
  let mcpConfigError = false;
  let mcpReloading = false;

  async function updateMcp(method: 'save' | 'remove', params: AgentData) {
    let result;
    try {
      result = await bridgeRpc('host/mcp/config/' + method, params);
    } catch (cause) {
      const error = toError(cause);
      const uncertain = error instanceof TypeError || error.name === 'TimeoutError' ||
        error.name === 'AbortError' || error.silentTransportSwitch ||
        /request timed out|app-server exited|failed to fetch/i.test(error.message);
      if (!uncertain) throw error;
      const saved = await bridgeRpc('host/mcp/config/list', {
        check: { ...params, operation: method },
      }).catch(() => null);
      if (saved?.matches === true) {
        toastMcp('MCP configuration saved. Reload MCP configuration if needed.');
        return;
      }
      throw new Error('Could not confirm the MCP change. Check the connection and refresh the list before trying again.');
    }
    if (result.overridden) toastMcp('Saved. Another Codex configuration layer overrides this setting.');
    else if (!result.reloaded) toastMcp('Saved. Reload MCP configuration to apply changes to running chats.');
  }

  function toastMcp(message: string) {
    const status = $('#integrationMcpNotice');
    status.textContent = t(message);
    status.hidden = false;
  }

  function editMcp(entry?: McpEntry) {
    if (!mcpConfig) return;
    const { revision } = mcpConfig;
    const name = document.createElement('input');
    name.value = entry?.name ?? '';
    name.required = true;
    name.readOnly = Boolean(entry);
    name.pattern = '[A-Za-z0-9_\\-]{1,64}';
    const transport = document.createElement('select');
    transport.append(new Option('HTTP', 'http'), new Option('stdio', 'stdio'));
    transport.value = entry?.transport ?? 'http';
    transport.disabled = Boolean(entry);
    const url = document.createElement('input');
    url.type = 'url';
    const executable = document.createElement('input');
    const args = document.createElement('input');
    args.placeholder = '["--flag", "value"]';
    const token = document.createElement('input');
    const enabled = document.createElement('input');
    enabled.type = 'checkbox';
    enabled.checked = entry?.enabled ?? true;
    if (entry) {
      url.placeholder = executable.placeholder = t('Leave blank to keep current value');
    }
    const urlField = editorField('MCP URL', url);
    const tokenField = editorField('Bearer token environment variable', token);
    const commandField = editorField('Server executable', executable);
    const argsField = editorField('Arguments (JSON)', args);
    const fields = [
      editorField('Server name', name), editorField('Transport', transport),
      urlField, tokenField, commandField, argsField, editorField('Enabled', enabled),
    ];
    transport.onchange = () => {
      const http = transport.value === 'http';
      urlField.hidden = tokenField.hidden = !http;
      commandField.hidden = argsField.hidden = http;
      url.disabled = token.disabled = !http;
      executable.disabled = args.disabled = http;
      url.required = http && !entry;
      executable.required = !http && !entry;
    };
    transport.onchange(new Event('change'));
    showEditor(entry ? 'Edit MCP server' : 'Add MCP server', fields, async () => {
      const values: AgentData = {
        revision, name: name.value.trim(), transport: transport.value, enabled: enabled.checked, create: !entry,
      };
      if (transport.value === 'http') {
        if (url.value.trim()) values.url = url.value.trim();
        if (token.value.trim()) values.tokenEnvironment = token.value.trim();
      } else {
        if (executable.value.trim()) values.command = executable.value.trim();
        if (args.value.trim()) {
          try { values.args = JSON.parse(args.value); }
          catch { throw new Error('MCP arguments must be a JSON array of strings'); }
        }
      }
      await updateMcp('save', values);
    });
  }

  function mergeConfiguredRows(rows: AgentData[], loading: boolean, error: boolean) {
    for (const entry of mcpConfig?.entries ?? []) {
      if (!rows.some(item => item.name === entry.name && (!item.environmentId || item.environmentId === 'local')))
        rows.push({ name: entry.name, runtimeStatus: !entry.enabled ? 'disabled' :
          loading ? 'checking' : error ? undefined : 'notStarted' });
    }
  }

  function renderRow(page: string, item: AgentData, row: HTMLElement, meta: HTMLElement, actions: HTMLElement) {
    const entry = (!item.environmentId || item.environmentId === 'local') &&
      mcpConfig?.entries.find(server => server.name === item.name);
    const status = entry && !entry.enabled ? 'Disabled' :
      mcpRuntimeStatus[item.runtimeStatus] ||
      (item.toolCount > 0 && !item.toolListFailed ? 'Connected' :
        mcpAuthStatus[item.authStatus] || 'Status unknown');
    meta.textContent = [
      t(status),
      item.toolListFailed ? t('Tool list unavailable') :
        Number.isFinite(item.toolCount) ? t('{count} tools', { count: item.toolCount }) : '',
    ].filter(Boolean).join(' · ');
    if (entry) {
      const revision = mcpConfig!.revision;
      actions.append(
        action('Edit', () => editMcp(entry)),
        action('Remove', async () => {
          if (!await confirmAction(t('Remove MCP server {name}?', { name: entry.name }), 'Remove')) return;
          await updateMcp('remove', { name: entry.name, revision });
          await loadIntegrationList('connections', { refresh: true });
        }),
      );
    }
    if ((!entry || entry.enabled) && (item.authStatus === 'notLoggedIn' || item.runtimeStatus === 'authenticationRequired')) {
      actions.append(
        action('Authorize', async () => {
          const { authorizationUrl } = await rpc('mcpServer/oauth/login', {
            name: item.name,
            environmentId: item.environmentId,
            threadId: activeThreadId(),
          });
          if (!row.isConnected || integrationList.page !== page) return;
          const link = document.createElement('a');
          link.href = authorizationUrl;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.textContent = t('Open authorization page');
          actions.replaceChildren(link);
          link.focus();
        }),
      );
    }
  }

  function reset(connected: boolean) {
    mcpConfig = undefined;
    mcpConfigLoading = connected;
    mcpConfigError = false;
  }

  async function loadConfig(isCurrent: () => boolean) {
    try {
      const value = await rpc('host/mcp/config/list', {});
      if (!isCurrent()) return false;
      if (!value || typeof value.revision !== 'string' || !Array.isArray(value.entries)) throw new Error('Invalid MCP configuration');
      mcpConfig = { revision: value.revision, entries: value.entries };
    } catch {
      if (!isCurrent()) return false;
      mcpConfigError = true;
    }
    mcpConfigLoading = false;
    return true;
  }

  $('#integrationReloadMcp').onclick = async () => {
    mcpReloading = true;
    renderIntegrationList();
    try {
      await rpc('config/mcpServer/reload', {});
      if (integrationList.page === 'connections') await loadIntegrationList('connections', { refresh: true });
    } catch (cause) {
      const error = toError(cause);
      if (integrationList.page === 'connections') toastMcp(error?.message || 'Could not update integration');
    } finally {
      mcpReloading = false;
      if (integrationList.page === 'connections') renderIntegrationList();
    }
  };

  return {
    edit: editMcp, mergeConfiguredRows, renderRow, reset, loadConfig,
    get config() { return mcpConfig; },
    get loading() { return mcpConfigLoading; },
    get error() { return mcpConfigError; },
    get reloading() { return mcpReloading; },
  };
}
