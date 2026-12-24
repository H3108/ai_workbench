import { $, state, t, toast, activeTurnId } from '../core/runtime.ts';
import type { AgentData, Thread } from '../types';
import { matchesTurn } from '../../../shared/task-lifecycle';
import type { mountThreadGoal } from './thread-goal';
import type { mountTaskNotifications } from './task-notifications';
import type { createThreadSync } from './thread-sync';
import type { createThreads } from './threads';
import type { createPanels } from '../panels/panels';
import type { createMessages } from './messages';
import type { createApprovals } from './approvals';
import type { createTurnView } from './turn-view';
import type { createSettings } from '../settings/settings';
import type { createModels } from '../settings/models';
import type { createProjects } from '../projects/projects';
import type { createReview } from '../panels/review';
import type { createComposer } from '../composer/composer';

type Dependencies = Pick<ReturnType<typeof createThreadSync>,
  'notePlanEvent' | 'noteTurnEvent' | 'refreshThreadsSoon' | 'scheduleActiveThreadSync'
> &
  Pick<ReturnType<typeof createThreads>,
    'updateSidebarThreadActivity' | 'addStartedThread' | 'renderThreads' |
    'updateManagedThreadName' | 'applyArchivedThread' | 'syncManagedThreads'
  > &
  Pick<ReturnType<typeof createPanels>, 'updateSummaryPlan' | 'clearSummaryPlan'> &
  Pick<ReturnType<typeof createMessages>,
    'showTurnNotice' | 'renderTurnOutcome' | 'scrollBottom' | 'onItemEvent' |
    'upsertItem' | 'syncWorkedForDivider' | 'turnDurationMs'
  > &
  Pick<ReturnType<typeof createApprovals>, 'resolveApproval' | 'completeTurn'> &
  Pick<ReturnType<typeof createTurnView>, 'setActiveTurnId'> &
  Pick<ReturnType<typeof createSettings>, 'loadAccount' | 'scheduleAccountUsageRefresh'> &
  Pick<ReturnType<typeof createModels>, 'renderContextUsage'> &
  Pick<ReturnType<typeof createProjects>, 'refreshWorkspaceProjects'> &
  Pick<ReturnType<typeof createReview>, 'recordTurnReview'> &
  Pick<ReturnType<typeof createComposer>, 'refreshComposerQueue' | 'compactingThreads'> & {
  threadGoal: Pick<ReturnType<typeof mountThreadGoal>, 'apply'>;
  taskNotifications: Pick<ReturnType<typeof mountTaskNotifications>, 'onTurnCompleted'>;
  subscribeToLoadedThread: (thread: Thread) => Promise<void>;
  refreshAttachedTasks: () => Promise<void>;
};

export function createConversationNotifications({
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
  refreshAttachedTasks,
}: Dependencies) {
  function onNotification(method: string, p: AgentData) {
    if (method === 'thread/goal/updated' || method === 'thread/goal/cleared') {
      threadGoal.apply(p.threadId, method === 'thread/goal/cleared' ? null : p.goal);
      return;
    }
    if (method === 'thread/queue/changed') {
      if (p.threadId === state.active?.id) void refreshComposerQueue();
      return;
    }
    if (method === 'turn/plan/updated') {
      if (p.threadId === state.active?.id && p.turnId === activeTurnId()) {
        notePlanEvent();
        updateSummaryPlan(p);
      }
      return;
    }
    if (method === 'turn/completed') void taskNotifications.onTurnCompleted(p);
    if (method === 'turn/started' || method === 'turn/completed') {
      noteTurnEvent(p.threadId || state.active?.id, p.turn?.id, method === 'turn/started' ? 'started' : 'completed');
    }
    if (method === 'thread/status/changed' || method === 'turn/started' || method === 'turn/completed')
      updateSidebarThreadActivity(method, p);
    if (p.threadId && p.threadId !== state.active?.id) {
      if (method === 'turn/completed') {
        refreshThreadsSoon();
        return;
      }
      if (
        method.startsWith('item/') ||
        method.startsWith('turn/') ||
        method === 'error' ||
        method === 'serverRequest/resolved'
      )
        return;
    }
    if (method === 'error') {
      if (!p.turnId) {
        toast(p.error?.message || p.message || 'Codex error');
        return;
      }
      if (p.willRetry) {
        showTurnNotice(p.turnId, t('Model response delayed. Retrying…'), 'retry');
      } else {
        renderTurnOutcome({ id: p.turnId, status: 'failed', error: p.error });
      }
      scrollBottom();
      return;
    }
    if (method === 'serverRequest/resolved') {
      resolveApproval(p.requestId);
      return;
    }
    if (method === 'account/updated') loadAccount(true);
    else if (method === 'account/rateLimits/updated' && (!p.rateLimits?.limitId || p.rateLimits.limitId === 'codex'))
      scheduleAccountUsageRefresh();
    else if (method === 'thread/started') {
      if (p.thread?.attachedToThreadId) {
        if (p.thread.attachedToThreadId === state.active?.id && !$('#sideTaskPanel').hidden) void refreshAttachedTasks();
        return;
      }
      addStartedThread(p.thread);
      renderThreads();
    } else if (method === 'thread/name/updated') updateManagedThreadName(p.threadId, p.threadName ?? p.name);
    else if (method === 'thread/archived') applyArchivedThread(p.threadId);
    else if (method === 'thread/unarchived') syncManagedThreads();
    else if (method === 'project/changed' || method === 'thread/project/updated') {
      void refreshWorkspaceProjects();
      syncManagedThreads();
    } else if (method === 'turn/started') {
      clearSummaryPlan(p.threadId, p.turn?.id);
      if (!p.threadId || p.threadId === state.active?.id) setActiveTurnId(p.turn?.id || '');
      void refreshComposerQueue();
      scrollBottom();
      scheduleActiveThreadSync(0);
    } else if (method.startsWith('item/')) onItemEvent(method, p);
    else if (method === 'turn/diff/updated') {
      if (p.threadId && state.active?.id && p.threadId !== state.active.id) return;
      recordTurnReview(p.turnId, p.diff || '', 'native');
    } else if (method === 'turn/completed') {
      completeTurn(p.turn?.id);
      if (compactingThreads.delete(p.threadId) && state.active?.id === p.threadId) {
        toast(t(p.turn?.status === 'completed' ? 'Conversation compacted' : 'Could not compact the conversation'));
      }
      if ((!p.threadId || p.threadId === state.active?.id) && matchesTurn(activeTurnId(), p.turn?.id))
        setActiveTurnId('');
      if (p.turn?.items) for (const i of p.turn.items) upsertItem(i, p.turn.id);
      renderTurnOutcome(p.turn);
      if (p.turn?.id) syncWorkedForDivider(p.turn.id, turnDurationMs(p.turn));
      scheduleActiveThreadSync(0);
      refreshThreadsSoon();
    } else if (method === 'thread/tokenUsage/updated') {
      const threadId = p.threadId || state.active?.id;
      if (threadId && p.tokenUsage) {
        state.tokenUsage.delete(threadId);
        state.tokenUsage.set(threadId, p.tokenUsage);
        if (state.tokenUsage.size > 256) state.tokenUsage.delete(state.tokenUsage.keys().next().value!);
      }
      if (threadId === state.active?.id) renderContextUsage();
    } else if (method === 'thread/status/changed') {
      if (state.active && p.threadId === state.active.id) {
        const wasUnloaded = state.active.status?.type === 'notLoaded';
        state.active.status = p.status;
        if (wasUnloaded) void subscribeToLoadedThread(state.active);
        scheduleActiveThreadSync(0);
      }
      refreshThreadsSoon();
    }
  }

  return onNotification;
}
