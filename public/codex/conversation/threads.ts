import type { Timer } from '../types';
import { toError } from '../../common/errors.js';
import type { Rpc, Thread, Project, AgentData } from '../types';
import { state, $, t, readActiveThreadId, toast, shortPath } from '../core/runtime.ts';
import { sidebarProjectKey, titleOf, createThreadSidebar, groupThreads } from './thread-sidebar.ts';
import { createLatestRequestGate } from '../core/ui-core.ts';

export function createThreads({
  workspaceProjectId,
  rpc,
  refreshThreadsSoon,
  startNewTask,
  resizePrompt,
  rememberActiveThread,
  openThread,
  selectProjectFolder,
  showProjectActions,
  showProjectDetails,
  toggleSidebarPin,
  pinnedThreads,
  PINNED_THREADS_KEY,
  pinnedProjects,
  subscribeToLoadedThread,
  scheduleActiveThreadSync,
}: {
  workspaceProjectId: (path?: string) => string | undefined;
  rpc: Rpc;
  refreshThreadsSoon: () => void;
  startNewTask: () => void;
  resizePrompt: () => void;
  rememberActiveThread: (threadId?: string | null) => void;
  openThread: (id: string, thread?: Thread) => Promise<boolean | undefined>;
  selectProjectFolder: (cwd: string, projectId?: string) => void;
  showProjectActions: (project: Project, anchor: HTMLElement) => void;
  showProjectDetails: (project: Project, anchor: HTMLElement) => Promise<void>;
  toggleSidebarPin: (pins: Set<string>, key: string, id: string) => void;
  pinnedThreads: Set<string>;
  PINNED_THREADS_KEY: string;
  pinnedProjects: Set<string>;
  subscribeToLoadedThread: (thread: Thread) => Promise<void>;
  scheduleActiveThreadSync: (delay?: number) => void;
}) {
  const SIDEBAR_PROJECT_EXPANSION_KEY = 'codex-webui-sidebar-project-expansion';
  const sidebarActiveTurns = new Map();
  const sidebarProjectExpansion = (() => {
    try {
      const value = JSON.parse(localStorage.getItem(SIDEBAR_PROJECT_EXPANSION_KEY) || '{}');
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  })();
  let threadListSignature = '';
  function withSidebarProject(thread: Thread) {
    if (!thread.projectId && (thread.projectless || thread.workspaceKind === 'projectless'))
      return { ...thread, sidebarProject: undefined };
    if (thread.sidebarProject) return thread;
    const registered = state.workspaceProjects.find((project) => project.id === thread.projectId);
    if (registered) return { ...thread, sidebarProject: { id: registered.id, name: registered.name } };
    const match = state.threads.find(
      (item) =>
        item.sidebarProject &&
        (thread.projectId
          ? item.sidebarProject.id === thread.projectId
          : thread.cwd && !item.projectId && item.cwd === thread.cwd),
    );
    return match ? { ...thread, sidebarProject: match.sidebarProject } : thread;
  }
  function addStartedThread(thread: Thread) {
    const index = state.threads.findIndex((item) => item.id === thread.id);
    const existing = index < 0 ? null : state.threads.splice(index, 1)[0];
    const started = withSidebarProject({ ...existing, ...thread });
    state.threads.unshift(started);
    threadListSignature = '';
    return started;
  }
  function sidebarProjectName(key: string) {
    if (key === '__tasks__') return 'Tasks';
    if (key === state.config.home) return 'Home';
    return key.split(/[\\/]/).filter(Boolean).at(-1) || key;
  }
  function currentSidebarProjectKey() {
    if (state.active) {
      const projectId = state.active.sidebarProject?.id;
      if (projectId && !state.workspaceProjects.some((project) => project.id === projectId)) return '__tasks__';
      return sidebarProjectKey(state.active, !state.config.fixedProject);
    }
    if (state.projectless) return '__tasks__';
    const cwd = String(state.workspaceContext?.cwd || $('#projectPath').textContent || '')
      .replace(/^~/, state.config.home)
      .replace(/\/+$/, '');
    const current = state.threads.find((thread) => thread.cwd === cwd && thread.sidebarProject);
    if (current) return sidebarProjectKey(current);
    const id = workspaceProjectId(cwd);
    return id ? 'project:' + id : cwd;
  }
  function saveSidebarProjectExpansion() {
    localStorage.setItem(SIDEBAR_PROJECT_EXPANSION_KEY, JSON.stringify(sidebarProjectExpansion));
  }

  let historyCursor: string | null = null;
  let historyLoading = false;
  const olderThreads = new Map();
  const sidebarSearchRequests = createLatestRequestGate();
  const sidebarSearch = {
    query: '',
    items: [] as Thread[],
    cursor: null as string | null,
    status: '',
    loading: false,
    timer: undefined as Timer | undefined,
  };
  const threadListParams = { limit: 50, sortKey: 'recency_at', sortDirection: 'desc' };
  const archivedRequests = createLatestRequestGate();
  const archivedRestoring = new Set();
  let archivedThreads: Thread[] = [];
  let archivedCursor: string | null = null;
  let archivedLoading = false;
  let archivedError = false;

  function archiveSettingsSelected() {
    return $('[data-settings-page="data-controls"]').classList.contains('active');
  }

  function renderArchivedThreads() {
    const list = $('#archivedThreads');
    const status = $('#archivedStatus');
    const more = $('#archivedMore');
    list.replaceChildren();
    for (const thread of archivedThreads) {
      const row = document.createElement('div');
      row.className = 'settings-row';
      row.dataset.threadId = thread.id;
      const name = document.createElement('strong');
      name.textContent = titleOf(thread);
      const restore = document.createElement('button');
      restore.type = 'button';
      restore.className = 'thread-action-button';
      restore.textContent = t('Restore');
      restore.disabled = archivedRestoring.has(thread.id);
      restore.onclick = () => restoreArchivedThread(thread, restore);
      row.append(name, restore);
      list.append(row);
    }
    const message = archivedError
      ? 'Could not load archived chats'
      : archivedLoading
        ? 'Loading archived chats…'
        : archivedThreads.length
          ? ''
          : 'No archived chats';
    status.textContent = message ? t(message) : '';
    more.hidden = !archivedError && !archivedCursor;
    more.disabled = archivedLoading;
    more.textContent = t(archivedError ? 'Retry' : 'Load more');
  }

  async function loadArchivedThreads(append = false) {
    if (append && (archivedLoading || !archivedCursor)) return;
    if (!state.connected) {
      archivedLoading = true;
      archivedError = false;
      renderArchivedThreads();
      return;
    }
    const requestId = archivedRequests.next();
    archivedLoading = true;
    archivedError = false;
    renderArchivedThreads();
    try {
      const { data, nextCursor } = await rpc('thread/list', {
        archived: true,
        sortKey: 'recency_at',
        limit: 50,
        ...(append ? { cursor: archivedCursor } : {}),
      });
      if (!archivedRequests.isCurrent(requestId)) return;
      const results = new Map((append ? archivedThreads : []).map((thread) => [thread.id, thread]));
      for (const thread of data) results.set(thread.id, thread);
      archivedThreads = [...results.values()];
      archivedCursor = nextCursor ?? null;
    } catch {
      if (archivedRequests.isCurrent(requestId)) archivedError = true;
    } finally {
      if (archivedRequests.isCurrent(requestId)) {
        archivedLoading = false;
        renderArchivedThreads();
      }
    }
  }

  function syncManagedThreads() {
    state.threadListRevision++;
    refreshThreadsSoon();
    if (sidebarSearch.query) scheduleSidebarSearch();
    if ($('#settingsDialog').open && archiveSettingsSelected()) void loadArchivedThreads();
  }

  function updateManagedThreadName(threadId: string, name: string) {
    if (typeof name !== 'string') return;
    const listed = state.threads.find((thread) => thread.id === threadId);
    if (listed) listed.name = name;
    const older = olderThreads.get(threadId);
    if (older) older.name = name;
    const match = sidebarSearch.items.find((thread) => thread.id === threadId);
    if (match) match.name = name;
    if (state.active?.id === threadId) {
      state.active.name = name;
      $('#threadTitle').textContent = titleOf(state.active);
    }
    renderThreads();
    syncManagedThreads();
  }

  function applyArchivedThreads(threadIds: string[]) {
    const ids = new Set(threadIds);
    if (!ids.size) return;
    state.threads = state.threads.filter((thread) => !ids.has(thread.id));
    for (const id of ids) olderThreads.delete(id);
    sidebarSearch.items = sidebarSearch.items.filter((thread) => !ids.has(thread.id));
    if (ids.has(state.active?.id ?? '')) {
      const draft = $('#prompt').value;
      startNewTask();
      $('#prompt').value = draft;
      resizePrompt();
    } else if (ids.has(readActiveThreadId() ?? '')) {
      rememberActiveThread(null);
    }
    renderThreads();
    syncManagedThreads();
  }

  function applyArchivedThread(threadId: string) {
    applyArchivedThreads([threadId]);
  }

  async function archiveSidebarThread(thread: Thread) {
    try {
      await rpc('thread/archive', { threadId: thread.id });
      applyArchivedThread(thread.id);
    } catch (cause) {
      const error = toError(cause);
      toast(t(error.message || 'Could not archive thread'));
    }
  }

  async function restoreArchivedThread(thread: Thread, button: HTMLButtonElement) {
    if (archivedRestoring.has(thread.id)) return;
    archivedRestoring.add(thread.id);
    button.disabled = true;
    try {
      const result = await rpc('thread/unarchive', { threadId: thread.id });
      archivedThreads = archivedThreads.filter((item) => item.id !== thread.id);
      if (result.thread) addStartedThread(result.thread);
      renderThreads();
      syncManagedThreads();
    } catch (cause) {
      const error = toError(cause);
      toast(error?.message ? t(error.message) : t('Could not restore thread'));
    } finally {
      archivedRestoring.delete(thread.id);
      button.disabled = false;
    }
  }

  $('#archivedMore').onclick = () => loadArchivedThreads(!archivedError && Boolean(archivedCursor));

  function updateSidebarThreadActivity(method: string, params: AgentData) {
    const threadId = params.threadId || state.active?.id;
    if (!threadId) return;
    const turnId = params.turn?.id;
    let status = params.status;
    if (method === 'turn/started') {
      if (turnId) sidebarActiveTurns.set(threadId, turnId);
      status = { type: 'active' };
    } else if (method === 'turn/completed') {
      const active = sidebarActiveTurns.get(threadId);
      if (turnId && active && turnId !== active) return;
      sidebarActiveTurns.delete(threadId);
      status = { type: 'idle' };
    } else if (status?.type !== 'active') {
      sidebarActiveTurns.delete(threadId);
    }
    if (!status) return;
    const index = state.threads.findIndex((item) => item.id === threadId);
    if (index >= 0) state.threads[index] = { ...state.threads[index], status };
    syncThreadWorkingRow(document.querySelector(`.thread-item[data-id="${CSS.escape(threadId)}"]`), status);
    threadListSignature = '';
  }
  function sidebarThreadMatches(query: string) {
    if (!query) return state.threads;
    const term = query.toLowerCase();
    const remote = new Map(sidebarSearch.items.map((thread) => [thread.id, thread]));
    for (const thread of state.threads) {
      if (
        remote.has(thread.id) ||
        [titleOf(thread), thread.cwd, thread.sidebarProject?.name].some((value) =>
          value?.toLowerCase().includes(term),
        )
      )
        remote.set(thread.id, thread);
    }
    return [...remote.values()];
  }

  function scheduleSidebarSearch() {
    const query = $('#threadSearch').value.trim();
    const generation = sidebarSearchRequests.next();
    clearTimeout(sidebarSearch.timer);
    Object.assign(sidebarSearch, {
      query,
      items: [],
      cursor: null,
      status: query ? 'Searching chats…' : '',
      loading: false,
    });
    renderThreads();
    if (query) sidebarSearch.timer = setTimeout(() => searchSidebarThreads(generation), 180);
  }

  async function searchSidebarThreads(generation: number, append = false) {
    const { query, cursor, items } = sidebarSearch;
    sidebarSearch.loading = true;
    renderThreads();
    try {
      const page = await rpc('thread/list', {
        ...threadListParams,
        searchTerm: query,
        cursor: append ? cursor : undefined,
      });
      if (!sidebarSearchRequests.isCurrent(generation)) return;
      const matches = new Map((append ? items : []).map((thread) => [thread.id, thread]));
      for (const thread of page.data) matches.set(thread.id, thread);
      Object.assign(sidebarSearch, { items: [...matches.values()], cursor: page.nextCursor, status: '' });
    } catch {
      if (sidebarSearchRequests.isCurrent(generation)) sidebarSearch.status = 'Could not search chats';
    } finally {
      if (sidebarSearchRequests.isCurrent(generation)) {
        sidebarSearch.loading = false;
        renderThreads();
      }
    }
  }

  async function loadMoreSidebarThreads() {
    if (sidebarSearch.query) {
      if (!sidebarSearch.loading && sidebarSearch.cursor)
        await searchSidebarThreads(sidebarSearchRequests.next(), true);
      return;
    }
    if (!historyCursor || historyLoading) return;
    const revision = state.threadListRevision;
    historyLoading = true;
    renderThreads();
    try {
      const page = await rpc('thread/list', { ...threadListParams, cursor: historyCursor });
      if (revision !== state.threadListRevision) return;
      for (const thread of page.data) olderThreads.set(thread.id, thread);
      historyCursor = page.nextCursor ?? null;
      applyThreadSummaries(state.threads);
    } catch {
      toast(t('Could not load more chats'));
    } finally {
      historyLoading = false;
      renderThreads();
    }
  }

  $('#threadListMore').onclick = loadMoreSidebarThreads;

  const { render: renderSidebar, syncThreadWorkingRow } = createThreadSidebar({
    t,
    shortPath,
    sidebarProjectName,
    openThread,
    selectProjectFolder,
    showProjectActions,
    showProjectDetails,
    toggleThreadPin: (id: string) => toggleSidebarPin(pinnedThreads, PINNED_THREADS_KEY, id),
    archiveThread: archiveSidebarThread,
    pinnedThreads,
    pinnedProjects,
    sidebarProjectExpansion,
    saveSidebarProjectExpansion,
  });

  function renderThreads() {
    const { query, cursor, loading, status } = sidebarSearch;
    const button = $('#threadListMore');
    button.hidden = !(query ? cursor : historyCursor);
    button.disabled = query ? loading : historyLoading;
    const registered = new Set(state.workspaceProjects.map((project) => project.id));
    const threads = sidebarThreadMatches(query).map((thread) =>
      thread.sidebarProject && !registered.has(thread.sidebarProject.id)
        ? { ...thread, sidebarProject: undefined }
        : thread,
    );
    const projects = query
      ? state.workspaceProjects.filter((project) =>
          threads.some((thread) => thread.sidebarProject?.id === project.id),
        )
      : state.workspaceProjects;
    const groups = groupThreads(threads, projects, {
      unregisteredAsTasks: !state.config.fixedProject,
      pinnedProjects,
      pinnedThreads,
    });
    renderSidebar($('#threadList'), groups, state.active?.id, currentSidebarProjectKey(), query, status);
  }
  function threadSummarySignature(threads: Thread[]) {
    // Keep change detection linear without allocating a second full copy of the
    // sidebar list on every refresh. The list itself remains the source of truth.
    let hash = 2166136261;
    const add = (value: unknown) => {
      const text = typeof value === 'string' ? value : String(value ?? '');
      for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
      hash = Math.imul(hash ^ 124, 16777619);
    };
    for (const thread of threads) {
      add(thread.id);
      add(thread.name);
      add(thread.updatedAt);
      add(thread.recencyAt);
      add(thread.status?.type);
      add(thread.cwd);
      add(thread.sidebarProject?.id);
      add(thread.sidebarProject?.name);
    }
    return `${threads.length}:${hash >>> 0}`;
  }
  function applyThreadPage(page: AgentData) {
    if (!olderThreads.size) historyCursor = page.nextCursor ?? null;
    applyThreadSummaries(page.data || []);
    $('#threadListMore').hidden = !(sidebarSearch.query ? sidebarSearch.cursor : historyCursor);
  }
  function applyThreadSummaries(threads: Thread[]) {
    const recent = new Map(threads.map((thread: Thread) => [thread.id, thread]));
    for (const [id, older] of olderThreads) if (!recent.has(id)) recent.set(id, older);
    threads = [...recent.values()];
    const previousKey = currentSidebarProjectKey();
    const nextSignature = threadSummarySignature(threads),
      changed = nextSignature !== threadListSignature;
    threadListSignature = nextSignature;
    state.threads = threads;
    const summary = state.active && threads.find((thread: Thread) => thread.id === state.active?.id);
    if (summary && state.active) {
      const { turns, status: previousStatus } = state.active;
      state.active = { ...state.active, ...summary, sidebarProject: summary.sidebarProject, turns };
      $('#threadTitle').textContent = titleOf(state.active);
      if (previousStatus?.type === 'notLoaded') void subscribeToLoadedThread(summary);
      if (summary.status?.type === 'active') scheduleActiveThreadSync(0);
    }
    if (changed || previousKey !== currentSidebarProjectKey()) renderThreads();
  }
  return {
    loadArchivedThreads,
    sidebarSearch,
    scheduleSidebarSearch,
    threadListParams,
    applyThreadPage,
    renderThreads,
    withSidebarProject,
    updateSidebarThreadActivity,
    addStartedThread,
    updateManagedThreadName,
    applyArchivedThread,
    syncManagedThreads,
    sidebarProjectName,
    applyArchivedThreads,
  };
}
