import { mountTaskActions } from './conversation/task-actions.ts';
import { createTurnView } from './conversation/turn-view';
import { toError } from '../common/errors.js';
import type { AgentData, Thread } from './types';
import { renderAssistantMarkdown } from './conversation/rendering.ts';
import { hydrateCodexIcons } from './core/codex-icons.ts';
import {
  $,
  state,
  t,
  readActiveThreadId,
  writeActiveThreadId,
  toast,
  currentComposerCwd,
  shortPath,
} from './core/runtime.ts';
import { codexInterfaceMark } from '../common/codex-brand.ts';
import { createTransport, fetchWorkspaceConfig } from './core/transport.ts';
import { integrationPages, mountIntegrationSettings } from './settings/integration-settings.ts';
import { createHistory } from './conversation/history';
import { createThreadSync } from './conversation/thread-sync.ts';
import { filterAppModels, resolveComposerPlaceholder, createLatestRequestGate } from './core/ui-core.ts';
import { createApprovals } from './conversation/approvals';
import { titleOf } from './conversation/thread-sidebar.ts';
import { createConversationNotifications } from './conversation/notifications.ts';
import { mountAppControls } from './core/app-controls.ts';
import { mountPreview } from './panels/preview.ts';
import { mountAppearanceSettings, terminalTheme } from './settings/appearance-settings.ts';
import { createModels } from './settings/models.ts';
import { createReview } from './panels/review.ts';
import { createMessages } from './conversation/messages.ts';
import { createTerminal } from './panels/terminal.ts';
import { createPanels } from './panels/panels.ts';
import { createProjects } from './projects/projects.ts';
import { createSettings } from './settings/settings.ts';
import { createThreads } from './conversation/threads.ts';
import { createComposer } from './composer/composer.ts';
import { mountThreadGoal } from './conversation/thread-goal.ts';
import { mountSchedules } from './panels/schedules.ts';
import { mountTaskNotifications } from './conversation/task-notifications.ts';

globalThis.__renderAssistantMarkdown = renderAssistantMarkdown;
const requestedThread = new URLSearchParams(location.search).get('thread');
let openRequestedThread = Boolean(requestedThread && /^[\w-]{1,128}$/.test(requestedThread));
let hasConnectedToCodex = false;
hydrateCodexIcons();
$('#emptyCodexMark').innerHTML = codexInterfaceMark('empty-codex-mark');

const { connect, rpc, respondToCodex, syncSubscription, connectionLatency } = createTransport(state, {
  activeThreadId: () => state.active?.id ?? null,
  onNotification: (method, params) => onNotification(method, params),
  onServerRequest: (request) => onServerRequest(request),
  onStatus(status) {
    if (status === 'connected') {
      const shouldLoad = !state.connected;
      state.connected = true;
      hasConnectedToCodex = true;
      setStatus('connected', 'Codex connected');
      if (shouldLoad) {
        syncTurnWorkingIndicator();
        loadInitial();
        scheduleActiveThreadSync(0);
        if (state.active) void restoreApprovals(state.active.id);
        void refreshComposerQueue();
        reconcileDeliveries();
        void threadGoal.refresh();
        if ($('#settingsDialog').open) {
          const page = $('[data-settings-page].active')?.dataset.settingsPage;
          if (page === 'data-controls') void loadArchivedThreads();
          else if (page === 'agent') setSettingsPage('agent', { updateRoute: false });
          else if (page && integrationPages[page]) void loadIntegrationList(page);
        }
        if (sidebarSearch.query) scheduleSidebarSearch();
      }
    } else {
      state.connected = false;
      pauseThreadSync();
      allowSummaryPlanRestore();
      clearApprovals();
      compactingThreads.clear();
      disconnectComposerQueue();
      setStatus('connecting', 'Connecting to Codex');
      syncTurnWorkingIndicator();
    }
    syncComposerSubmitState();
  },
});
const {
  scheduleThreadListRefresh,
  refreshThreadList,
  refreshThreadsSoon,
  noteTurnEvent,
  notePlanEvent,
  resetActiveThreadSync,
  scheduleActiveThreadSync,
  syncActiveThread,
  pauseThreadSync,
} = createThreadSync({
  state,
  rpc,
  getRevision: () => state.threadListRevision,
  getParams: () => threadListParams,
  conditionalSnapshots: () => Boolean(state.config.conditionalThreadSnapshots),
  conditionalLists: () => Boolean(state.config.conditionalThreadLists),
  connectionLatency,
  applyThreadPage: (page) => applyThreadPage(page),
  syncTurnSnapshot: (turn, id) => syncTurnSnapshot(turn, id),
  syncPlanSnapshot: (plan) => updateSummaryPlan(plan, false),
});
const {
  renderModels,
  setPermissionProfiles,
  renderContextUsage,
  toggleModelMenu,
  togglePermissionMenu,
  setPermissionVisibility,
  setPermissionMode,
  syncPermissionSettings,
  syncPermissionControl,
  syncModelLabel,
  renderModelMenuMain,
  closeModelMenu,
  closePermissionMenu,
  selectedPermission,
  permissionThreadPolicy,
  permissionTurnPolicy,
  renderPermissionMenu,
  modelDisplay,
  chooseModel,
  chooseEffort,
  reasoningLabel,
  loadPermissionProfiles,
  openModelMenu,
} = createModels({ rpc });
const { resetReviewState, recordTurnReview, diffForTurn, renderChanges, syncTurnReviewFromItems, reviewLineHtml } =
  createReview();
const {
  onItemEvent,
  messageStream,
  renderSideTasks,
  renderTurn,
  renderHistory,
  scrollOpenedThreadToBottom,
  scrollBottom,
  showTurnNotice,
  renderTurnOutcome,
  upsertItem,
  syncWorkedForDivider,
  turnDurationMs,
  ensureTurnTimeline,
  updateActivitySummary,
  ensureActivity,
} = createMessages({ openThread, syncTurnReviewFromItems, renderChanges, reviewLineHtml });
const {
  syncTerminalWorkspace,
  setBottomPanelView,
  setBottomPanelOpen,
  terminalStates,
  fitTerminal,
  initializeTerminal,
} = createTerminal({ usesDarkTheme, openFolderPicker: (...args) => openFolderPicker(...args) });
const {
  syncSummaryPanel,
  updateSummaryPlan,
  clearSummaryPlan,
  allowSummaryPlanRestore,
  renderSideFiles,
  openReviewPanel,
  setOverlayBackgroundInert,
  overlayPanelsEnabled,
  setSummaryPanelOpen,
  setSidePanelOpen,
  syncOverlayPanelMode,
  browserState,
  navigateBrowser,
  runtimeView,
} = createPanels({
  renderChanges,
  initializeTerminal,
  terminalStates,
  fitTerminal,
  renderSideTasks: () => {
    renderSideTasks();
    void refreshAttachedTasks();
  },
  setMobileSidebarOpen,
  refreshSchedules: () => void refreshSchedules(),
  rpc,
});
const { onServerRequest, restoreApprovals, resolveApproval, completeTurn, clearApprovals } = createApprovals({
  rpc,
  ensureActivity,
  updateActivitySummary,
  scrollBottom,
  respondToCodex,
  diffForTurn,
  openReviewPanel,
});
const {
  refreshWorkspaceProjects,
  closeProjectMenu,
  resetComposerProject,
  restoreComposerProject,
  syncProjectControl,
  setProjectless,
  setWorkspace,
  toggleProjectMenu,
  useProjectless,
  workspaceProjectId,
  openFolderPicker,
  selectProjectFolder,
  showProjectActions,
  showProjectDetails,
  toggleSidebarPin,
  pinnedThreads,
  PINNED_THREADS_KEY,
  pinnedProjects,
} = createProjects({
  showEmpty,
  sidebarProjectName: (...args) => sidebarProjectName(...args),
  closeModelMenu,
  closePermissionMenu,
  rpc,
  renderThreads: (...args) => renderThreads(...args),
  syncManagedThreads: (...args) => syncManagedThreads(...args),
  syncSummaryPanel,
  loadPermissionProfiles,
  renderSideFiles,
  syncTerminalWorkspace,
  startNewTask,
  beginComposerDraft: (...args) => beginComposerDraft(...args),
  clearProjectReferences: () => clearProjectReferences(),
  applyArchivedThreads: (...args) => applyArchivedThreads(...args),
});
const {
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
} = createSettings({
  rpc,
  syncPermissionSettings: () => {
    syncPermissionSettings();
    taskNotifications.sync();
  },
  syncPermissionControl,
  modelDisplay,
  chooseModel,
  chooseEffort,
  reasoningLabel,
  selectedPermission,
  loadArchivedThreads: (...args) => loadArchivedThreads(...args),
  loadIntegrationList: (...args) => loadIntegrationList(...args),
  openBrowserPreview: url => {
    setSidePanelOpen(true);
    document.querySelector<HTMLButtonElement>('[data-side-panel-action="browser"]')?.click();
    if (url) navigateBrowser(url);
  },
});
const taskNotifications = mountTaskNotifications(async (threadId) => {
  if ($('#settingsDialog').open) closeSettings();
  if (state.active?.id === threadId) return true;
  return openThread(threadId);
});
const {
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
} = createThreads({
  workspaceProjectId,
  rpc,
  refreshThreadsSoon,
  startNewTask,
  resizePrompt: (...args) => resizePrompt(...args),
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
});
const {
  compactingThreads,
  restoreDrafts,
  reconcileDeliveries,
  beginComposerDraft,
  switchComposerDraft,
  syncNewDraftWorkspace,
  clearProjectReferences,
  addSkill,
  removeSkill,
  closeComposerAutocomplete,
  setPlanMode,
  renderContextTray,
  resizePrompt,
  syncComposerSubmitState,
  refreshComposerQueue,
  disconnectComposerQueue,
  startGoalThread,
} = createComposer({
  rpc,
  openFolderPicker,
  openModelMenu,
  openSettings,
  openGoal: (objective) => threadGoal.open(objective),
  refreshComposerPlaceholder,
  syncPermissionControl,
  renderHeader,
  closePermissionMenu,
  setActiveTurnId: (id) => setActiveTurnId(id),
  scheduleActiveThreadSync,
  syncActiveThread,
  workspaceProjectId,
  permissionThreadPolicy,
  addStartedThread,
  renderThreads,
  rememberActiveThread,
  renderContextUsage,
  upsertItem,
  permissionTurnPolicy,
});
const threadGoal = mountThreadGoal(rpc, startGoalThread);

function setStatus(kind: string, text: string) {
  $('#statusDot').className =
    'status-dot' + (kind === 'connected' ? ' connected' : kind === 'error' ? ' error' : '');
  $('#statusText').textContent = t(text || kind);
  $('#composerConnectionStatus').hidden = kind === 'connected' || !hasConnectedToCodex;
}
const initialModelRequests = createLatestRequestGate();
async function loadInitial(refreshAccount = false) {
  void loadAccount(refreshAccount);
  const modelRequest = initialModelRequests.next();
  const modelsReady = rpc('model/list', { limit: 200 }).then(models => {
    if (!initialModelRequests.isCurrent(modelRequest) || !state.connected) return;
    state.models = filterAppModels(models.data || []);
    renderModels();
    syncAgentModels();
  }).catch(cause => {
    const error = toError(cause);
    if (initialModelRequests.isCurrent(modelRequest) && !error.silentTransportSwitch) toast(error.message);
  });
  const threadId = openRequestedThread ? requestedThread : readActiveThreadId();
  let historyReady = Promise.resolve(false);
  if (!state.active && threadId) {
    openRequestedThread = false;
    historyReady = openThread(threadId);
  }
  // The model selector, project list, permission profiles and saved chat are independent.
  await Promise.all([modelsReady, refreshThreadList(), refreshWorkspaceProjects(), loadPermissionProfiles(), historyReady]);
}
function refreshComposerPlaceholder() {
  const followUpType = state.active ? (state.active.source === 'cloud' ? 'cloud' : 'local') : undefined;
  $('#prompt').placeholder = resolveComposerPlaceholder({
    followUpType,
    isPlanModeActive: state.planMode,
  });
}
function clearConversationRuntime() {
  messageStream.clear();
  threadGoal.reset();
  clearSummaryPlan();
  for (const animation of state.motion.values()) animation?.destroy?.();
  state.items.clear();
  state.turns.clear();
  state.activities.clear();
  state.activityItems.clear();
  state.sideTasks.clear();
  state.dividers.clear();
  state.motion.clear();
  clearApprovals();
  renderSideTasks();
}
function rememberActiveThread(id?: string | null) {
  writeActiveThreadId(id);
  // Keep a deep link accurate after the user changes threads in this tab.
  const url = new URL(location.href);
  if (url.searchParams.has('thread') && url.searchParams.get('thread') !== id) {
    if (id) url.searchParams.set('thread', id);
    else url.searchParams.delete('thread');
    history.replaceState(history.state, '', url);
  }
}
const { syncTurnWorkingIndicator, syncTurnSnapshot, setActiveTurnId, syncTurnRuntime } = createTurnView({
  ensureTurnTimeline,
  syncComposerSubmitState: () => syncComposerSubmitState(),
  renderTurn,
  scrollBottom,
});
const historyReader = createHistory(rpc);
const threadOpenRequests = createLatestRequestGate();
function startNewTask() {
  threadOpenRequests.next();
  openRequestedThread = false;
  closeProjectMenu();
  setMobileSidebarOpen(false);
  resetActiveThreadSync();
  const startingFresh = !state.active;
  switchComposerDraft(null, startingFresh);
  setActiveTurnId('');
  rememberActiveThread(null);
  state.active = null;
  runtimeView.sync();
  syncSubscription();
  clearConversationRuntime();
  if (!$('#sideTaskPanel').hidden) void refreshAttachedTasks();
  state.changes.clear();
  resetReviewState();
  closeComposerAutocomplete();
  if (!startingFresh && ($('#prompt').value || state.composerMentions.length)) restoreComposerProject();
  else resetComposerProject();
  syncNewDraftWorkspace();
  $('#threadTitle').textContent = t('New task');
  $('#threadPath').hidden = true;
  $('#threadPath').textContent = '';
  setPlanMode(false);
  syncProjectControl();
  renderContextTray();
  renderContextUsage();
  resizePrompt();
  if (!$('#summaryPanel').hidden) syncSummaryPanel();
  showEmpty();
  renderThreads();
  renderSideFiles();
  $('#prompt').focus();
}
function addSkillToComposer(skill: AgentData) {
  addSkill(skill);
  $('#settingsDialog').addEventListener('close', () => $('#prompt').focus(), { once: true });
  closeSettings();
  toast(t('Added to chat'));
}

const loadIntegrationList = mountIntegrationSettings({
  $,
  t,
  rpc,
  isConnected: () => state.connected,
  activeThreadId: () => state.active?.id,
  currentCwd: currentComposerCwd,
  isProjectlessDraft: () => !state.active && state.projectless,
  addSkill: addSkillToComposer,
  skillDisabled: (skill: AgentData) => removeSkill(skill.path),
  openWorktree: (path) => {
    closeSettings();
    selectProjectFolder(path);
  },
  pickWorktreeParent: (start, selected) => openFolderPicker(start, false, selected),
});

const pendingThreadSubscriptions = new Set();
async function subscribeToLoadedThread(thread: Thread) {
  if (
    !thread?.id ||
    !['idle', 'active'].includes(thread.status?.type) ||
    pendingThreadSubscriptions.has(thread.id)
  )
    return;
  pendingThreadSubscriptions.add(thread.id);
  try {
    // Subscribe to the existing server-side thread so pending desktop
    // approval requests reach the browser without starting a second writer.
    await rpc('thread/resume', { threadId: thread.id, excludeTurns: true });
  } catch (cause) {
    const error = toError(cause);
    console.warn('Could not subscribe to the loaded Codex thread', error.message);
  } finally {
    pendingThreadSubscriptions.delete(thread.id);
  }
}
async function openThread(id: string, fallbackSummary: Thread | null = null) {
  if (!id) return false;
  const openRequest = threadOpenRequests.next();
  setMobileSidebarOpen(false);
  const listedSummary = state.threads.find((x) => x.id === id),
    summary = listedSummary || fallbackSummary,
    deferTransition = Boolean(fallbackSummary && !listedSummary);
  if (!deferTransition) {
    resetActiveThreadSync();
    setActiveTurnId('');
    rememberActiveThread(id);
    if (summary) {
      activateConversation(summary);
      $('#conversation').innerHTML = '<div class="list-state conversation-loading">Loading conversation…</div>';
    }
  }
  try {
    const result = await historyReader.open(id, Boolean(listedSummary));
    if (!threadOpenRequests.isCurrent(openRequest)) return false;
    const latest = state.threads.find((item) => item.id === id);
    const thread = withSidebarProject({ ...(latest ?? summary), ...result.thread });
    if (latest && latest !== listedSummary) {
      thread.sidebarProject = latest.sidebarProject;
      thread.projectId = latest.projectId;
    }
    resetActiveThreadSync();
    activateConversation(thread, { resetTurn: true, remember: true });
    $('#conversation').innerHTML = '';
    if ((thread.turns || []).length) {
      renderHistory(thread, result.cursor, historyReader.page);
    } else {
      $('#conversation').innerHTML =
        '<div class="list-state conversation-loading">No conversation history loaded. Send a message to continue.</div>';
    }
    syncTurnRuntime(thread.turns?.at(-1));
    scrollOpenedThreadToBottom();
    scheduleActiveThreadSync(0);
    void subscribeToLoadedThread(thread);
    void restoreApprovals(thread.id);
    void refreshComposerQueue();
    void threadGoal.refresh();
    if (!$('#sideTaskPanel').hidden) void refreshAttachedTasks();
    return true;
  } catch (cause) {
    const e = toError(cause);
    if (!threadOpenRequests.isCurrent(openRequest)) return false;
    if (deferTransition) {
      toast(e?.message || 'Could not load side task');
      return false;
    }
    if (!summary || state.active?.id !== id) return false;
    $('#conversation').innerHTML =
      '<div class="list-state conversation-loading">Could not load history. Send a message to start fresh.</div>';
    return false;
  }
}

function activateConversation(thread: Thread, { resetTurn = false, remember = false } = {}) {
  switchComposerDraft(thread.id);
  if (resetTurn) setActiveTurnId('');
  state.active = thread;
  syncSubscription();
  if (remember) rememberActiveThread(thread.id);
  clearConversationRuntime();
  state.changes.clear();
  resetReviewState();
  closeComposerAutocomplete();
  renderContextTray();
  renderContextUsage();
  renderHeader();
  renderThreads();
}

function renderHeader() {
  runtimeView.sync();
  const thread = state.active;
  if (!thread) return;
  $('#threadTitle').textContent = titleOf(thread);
  const path = $('#threadPath');
  path.textContent = thread.projectless ? '' : shortPath(thread.cwd);
  path.hidden = thread.projectless || !thread.cwd;
  path.title = thread.projectless ? '' : thread.cwd || '';
  path.setAttribute('aria-label', t('Select project'));
  path.disabled = state.config.fixedProject;
  if (thread.projectless) setProjectless();
  else setWorkspace(thread.cwd || state.config.home, thread.projectId);
  refreshComposerPlaceholder();
  $('#threadSource').textContent = thread.source || 'local';
  if (!$('#summaryPanel').hidden) syncSummaryPanel();
}
function showEmpty() {
  $('#conversation').innerHTML = `
    <div class="empty-state" id="emptyState">
      ${codexInterfaceMark('empty-codex-mark')}
      <h1>What should we build?</h1>
    </div>
  `;
}

const conversationNotification = createConversationNotifications({
  notePlanEvent,
  noteTurnEvent,
  refreshThreadsSoon,
  scheduleActiveThreadSync,
  updateSidebarThreadActivity,
  addStartedThread,
  renderThreads,
  updateManagedThreadName,
  applyArchivedThread,
  syncManagedThreads,
  updateSummaryPlan,
  clearSummaryPlan,
  showTurnNotice,
  renderTurnOutcome,
  scrollBottom,
  onItemEvent,
  upsertItem,
  syncWorkedForDivider,
  turnDurationMs,
  resolveApproval,
  completeTurn,
  setActiveTurnId,
  loadAccount,
  scheduleAccountUsageRefresh,
  renderContextUsage,
  refreshWorkspaceProjects,
  recordTurnReview,
  refreshComposerQueue,
  compactingThreads,
  threadGoal,
  taskNotifications,
  subscribeToLoadedThread,
  refreshAttachedTasks: () => refreshAttachedTasks(),
});
function onNotification(method: string, params: AgentData) {
  if (method === 'host/runtime/updated') runtimeView.updated(params.threadId, params.kind);
  else if (method === 'host/runtime/status') runtimeView.status(params);
  else conversationNotification(method, params);
}
const { closeImageViewer, openImageViewer, openFilePreview } = mountPreview({ $, t });
const appControls = mountAppControls({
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
});
function setMobileSidebarOpen(open: boolean) {
  appControls.setMobileSidebarOpen(open);
}
globalThis.__codexWebuiDebug = {
  notify: onNotification,
  request: onServerRequest,
  state,
  browserState,
  navigateBrowser,
  renderChanges,
  renderAccount,
  renderHeader,
  refreshComposerPlaceholder,
  setProjectless,
  openImageViewer,
  openThread,
  loadInitial,
  startNewTask,
  openSettings,
  closeSettings,
  settingsRoutePage,
  selectedPermission,
  permissionThreadPolicy,
  permissionTurnPolicy,
  setPermissionMode,
  setPermissionProfiles,
  setPermissionVisibility,
  renderPermissionMenu,
  filterAppModels,
  renderModels,
  syncTurnSnapshot,
  recordTurnReview,
  scrollOpenedThreadToBottom,
};
let darkTheme = false;
function usesDarkTheme() {
  return darkTheme;
}

const refreshSchedules = mountSchedules(rpc,openThread);
const refreshAttachedTasks = mountTaskActions({rpc,openThread,renderSideTasks,workspaceProjectId,permissionThreadPolicy,addStartedThread,syncTurnRuntime,closeSettings});

async function boot() {
  mountAppearanceSettings({
    onThemeChange: (dark: boolean) => {
      darkTheme = dark;
      for (const terminalState of Object.values(terminalStates))
        if (terminalState.term) terminalState.term.options.theme = terminalTheme(dark);
    },
  });
  syncPermissionControl();
  const localHost = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
  $('#composerHostLabel').textContent = t(localHost ? 'This computer' : 'Server');
  $('#projectSourceHostLabel').textContent = t(localHost ? 'This PC' : 'Server');
  $('#projectSourceHint').textContent = t(
    localHost ? 'Add a folder on this computer' : 'Add a folder on the server',
  );
  try {
    state.config = await fetchWorkspaceConfig();
  } catch {}
  if (state.config.fixedProject) {
    setWorkspace(state.config.defaultCwd);
  } else {
    setProjectless();
  }
  restoreDrafts();
  refreshComposerPlaceholder();
  const initialSettingsPage = settingsRoutePage();
  if (initialSettingsPage) showSettings(initialSettingsPage, { updateRoute: false });
  connect();
}
boot();
