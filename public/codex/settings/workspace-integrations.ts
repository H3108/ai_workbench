import { confirmAction } from '../core/runtime.ts';
import type { AgentData, Rpc, Translator } from '../types';
import type { createIntegrationEditor } from './integration-editor.ts';
import type { IntegrationList } from './integration-settings.ts';

export function createWorkspaceIntegrations({
  $, t, bridgeRpc, currentCwd, integrationList, loadIntegrationList, openWorktree, pickWorktreeParent,
  editorField, showEditor, action,
}: {
  $: typeof import('../core/runtime').$;
  t: Translator;
  bridgeRpc: Rpc;
  currentCwd: () => string;
  integrationList: IntegrationList;
  loadIntegrationList: (page: string, options?: { refresh?: boolean }) => Promise<void>;
  openWorktree: (path: string) => void;
  pickWorktreeParent: (start: string, selected: (path: string) => void) => void;
} & ReturnType<typeof createIntegrationEditor>) {
  async function editWorkspace() {
    const page = integrationList.page;
    const cwd = currentCwd() || undefined;
    if (page === 'worktrees') {
      const path = document.createElement('input');
      path.required = true;
      const branch = document.createElement('input');
      branch.required = true;
      let parent = '';
      const choose = action('Choose parent folder', () => pickWorktreeParent(cwd || '', selected => {
        parent = selected;
        choose.textContent = selected;
        path.focus();
      }));
      showEditor('Create worktree', [editorField('New folder path', path), choose, editorField('New branch', branch)], () =>
        bridgeRpc('host/git/worktree/add', { cwd, path: path.value.trim(), parent: parent || undefined, branch: branch.value.trim() }));
    } else if (page === 'hooks-settings') {
      const hooks = await bridgeRpc('host/project-hooks/read', { cwd });
      if (integrationList.page !== page || (currentCwd() || undefined) !== cwd) return;
      const text = document.createElement('textarea');
      text.rows = 14;
      text.spellcheck = false;
      text.value = hooks.text;
      showEditor('Edit project hooks', [editorField('.codex/hooks.json', text)], () =>
        bridgeRpc('host/project-hooks/write', { cwd, text: text.value, revision: hooks.revision }));
    }
  }

  async function gitAction(cwd: string, operation: string, value?: string) {
    await bridgeRpc('host/git/action', { cwd, action: operation, value });
    if (integrationList.page === 'git-settings' && currentCwd() === cwd)
      await loadIntegrationList('git-settings', { refresh: true });
  }

  function renderWorkspaceActions(page: string) {
    const toolbar = $('#integrationWorkspaceActions');
    toolbar.replaceChildren();
    if (integrationList.loading || integrationList.error || integrationList.needsProject || integrationList.notRepository) return;
    if (page === 'hooks-settings' && integrationList.projectTrusted === false) {
      toolbar.append(action('Trust project configuration', async () => {
        const cwd = currentCwd();
        if (!await confirmAction(t('Trust Codex configuration in {path}?', { path: cwd }), 'Trust project configuration')) return;
        await bridgeRpc('host/project-hooks/update', { cwd, action: 'trustProject' });
        if (integrationList.page === page) await loadIntegrationList(page, { refresh: true });
      }));
    }
    if (page !== 'git-settings') return;
    const cwd = currentCwd();
    toolbar.append(
      action('Stage all changes', async () => {
        if (await confirmAction(t('Stage all changes in the current workspace?'), 'Stage all changes')) await gitAction(cwd, 'stage');
      }),
      action('Commit staged changes', () => {
        const message = document.createElement('textarea');
        message.required = true;
        message.maxLength = 4000;
        showEditor('Commit staged changes', [editorField('Commit message', message)], () =>
          gitAction(cwd, 'commit', message.value), 'Commit');
      }),
      action('Switch branch', async () => {
        const { branches } = await bridgeRpc('host/git/refs', { cwd });
        if (integrationList.page !== page || currentCwd() !== cwd) return;
        const select = document.createElement('select');
        select.required = true;
        select.add(new Option(t('Select branch'), ''));
        for (const branch of branches) if (branch.local) select.add(new Option(branch.name, branch.name));
        showEditor('Switch branch', [editorField('Branch', select)], () => gitAction(cwd, 'switch', select.value), 'Switch branch');
      }),
      action('Pull', () => gitAction(cwd, 'pull')),
      action('Push', async () => {
        if (await confirmAction(t('Push commits to the configured Git remote?'), 'Push')) await gitAction(cwd, 'push');
      }),
    );
  }

  function renderWorkspaceRow(page: string, item: AgentData, name: HTMLElement, meta: HTMLElement, actions: HTMLElement) {
    if (page === 'hooks-settings') {
      meta.textContent = [
        item.source && t(item.source),
        item.enabled == null ? '' : t(item.enabled ? 'Enabled' : 'Disabled'),
        item.trustStatus && t(item.trustStatus),
      ]
        .filter(Boolean)
        .join(' · ');
      if (item.sourcePath) name.title = item.sourcePath;
      if (item.canTrust) actions.append(action('Trust hook', async () => {
        const cwd = currentCwd();
        if (!await confirmAction(t('Trust this version of the hook? {command}', { command: item.description }), 'Trust hook')) return;
        await bridgeRpc('host/project-hooks/update', { cwd, action: 'trustHook', key: item.key, currentHash: item.currentHash });
        if (integrationList.page === page) await loadIntegrationList(page, { refresh: true });
      }));
    } else if (page === 'git-settings' || page === 'worktrees') {
      if (item.detached) meta.textContent = t('Detached HEAD');
      if (page === 'worktrees' && item.openPath) actions.append(action('New chat here', () => openWorktree(item.openPath)));
      if (page === 'worktrees' && item.removable) {
        const cwd = currentCwd() || undefined;
        actions.append(action('Remove worktree', async () => {
          if (!await confirmAction(t('Remove worktree {path}?', { path: item.title }), 'Remove worktree')) return;
          await bridgeRpc('host/git/worktree/remove', { cwd, path: item.title });
          if (integrationList.page === page) await loadIntegrationList(page, { refresh: true });
        }));
      }
    }
  }

  function renderWorkspaceDetails(page: string) {
    const details = $('#integrationDetails');
    details.replaceChildren();
    if (page === 'hooks-settings') {
      for (const error of (integrationList.details as string[] | undefined) ?? []) {
        const line = document.createElement('p');
        line.textContent = t(error);
        details.append(line);
      }
      const runs = (integrationList.recentRuns as AgentData[] | undefined) ?? [];
      if (runs.length) {
        const heading = document.createElement('strong');
        heading.textContent = t('Recent hook runs');
        details.append(heading);
        for (const run of runs) {
          const line = document.createElement('p');
          line.textContent = [t(run.eventName), t(run.status), run.statusMessage,
            ...((run.entries as AgentData[] | undefined) ?? []).map(entry => entry.text)].filter(Boolean).join(' · ');
          details.append(line);
        }
      }
    }
  }

  return { editWorkspace, renderWorkspaceActions, renderWorkspaceRow, renderWorkspaceDetails };
}
