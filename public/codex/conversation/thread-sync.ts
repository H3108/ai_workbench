import { turnStatus } from '../../../shared/task-lifecycle';
import { isRecord, isTaskTurn, type Params, type TaskTurn } from '../../../shared/contracts';

interface SyncOptions {
  state: { active: { id: string } | null; connected: boolean };
  rpc(method: string, params: Params): Promise<unknown>;
  getRevision(): number;
  getParams(): Params;
  applyThreadPage(page: Params): void;
  syncTurnSnapshot(turn: TaskTurn, id: string): void;
  syncPlanSnapshot?(plan: Params): void;
  hidden?(): boolean;
  conditionalSnapshots?(): boolean;
  conditionalLists?(): boolean;
  connectionLatency?(): number;
}

export function createThreadSync({
  state,
  rpc,
  getRevision,
  getParams,
  applyThreadPage,
  syncTurnSnapshot,
  syncPlanSnapshot,
  hidden = () => document.visibilityState === 'hidden',
  conditionalSnapshots = () => false,
  conditionalLists = () => false,
  connectionLatency = () => 0,
}: SyncOptions) {
  let listTimer: ReturnType<typeof setTimeout> | undefined;
  let activeTimer: ReturnType<typeof setTimeout> | undefined;
  let listRequest: Promise<void> | undefined;
  let listSignature = '';
  let listUnchanged = 0;
  let listVersion = '';
  let appliedRevision: number | undefined;
  let previousPage: Params | undefined;
  let activeRequest: Promise<void> | undefined;
  let activeSignature = '';
  let snapshotRevision = '';
  let legacySnapshots = false;
  let generation = 0;
  let unchanged = 0;
  let revision = 0;
  let planRevision = 0;
  const finished = new Set<string>();

  function noteTurnEvent(threadId: string, turnId: string, kind: 'started' | 'completed') {
    if (threadId !== state.active?.id || !turnId) return;
    revision++;
    if (kind === 'completed') {
      finished.add(turnId);
      if (finished.size > 128) finished.delete(finished.values().next().value!);
    }
  }

  function notePlanEvent() {
    planRevision++;
  }

  function scheduleThreadListRefresh(delay = 3000) {
    clearTimeout(listTimer);
    if (!state.connected) return;
    listTimer = setTimeout(refreshThreadList, hidden() ? Math.max(delay, 30000) : Math.max(delay, connectionLatency() * 4));
  }

  function refreshThreadList() {
    if (!state.connected) return Promise.resolve();
    if (listRequest) return listRequest;
    const revision = getRevision();
    if (appliedRevision !== revision) {
      listVersion = '';
      listSignature = '';
    }
    clearTimeout(listTimer);
    const current = rpc('thread/list', { ...getParams(), ...(conditionalLists() ? { webuiListRevision: listVersion } : {}) })
      .then((page) => {
        if (current === listRequest && revision === getRevision() && isRecord(page)) {
          if (page.unchanged === true) {
            listUnchanged = Math.min(listUnchanged + 1, 3);
            if (previousPage) applyThreadPage(previousPage);
            return;
          }
          if (Array.isArray(page.order) && Array.isArray(page.changed) && previousPage && Array.isArray(previousPage.data)) {
            const rows = new Map([...previousPage.data, ...page.changed].filter(isRecord).map(row => [row.id, row]));
            const { order, changed: _, ...metadata } = page;
            const data = order.map(id => rows.get(id));
            if (data.some(row => !row)) { listVersion = ''; return; }
            page = { ...metadata, data };
          }
          if (!isRecord(page) || !Array.isArray(page.data)) { listVersion = ''; return; }
          listVersion = typeof page.revision === 'string' ? page.revision : '';
          previousPage = page;
          const signature = JSON.stringify(page);
          listUnchanged = signature === listSignature ? Math.min(listUnchanged + 1, 3) : 0;
          listSignature = signature;
          appliedRevision = revision;
          applyThreadPage(page);
        }
      })
      .catch(() => {
        // A temporary failure should not discard the last rendered list.
      })
      .finally(() => {
        if (current !== listRequest) return;
        listRequest = undefined;
        scheduleThreadListRefresh(revision === getRevision() ? Math.min(15000, 3000 * 2 ** listUnchanged) : 0);
      });
    listRequest = current;
    return current;
  }

  function resetActiveThreadSync() {
    generation++;
    finished.clear();
    clearTimeout(activeTimer);
    activeSignature = '';
    snapshotRevision = '';
    activeRequest = undefined;
    unchanged = 0;
  }

  function pauseThreadSync() {
    clearTimeout(listTimer);
    listRequest = undefined;
    listSignature = '';
    previousPage = undefined;
    listVersion = '';
    appliedRevision = undefined;
    listUnchanged = 0;
    resetActiveThreadSync();
  }

  function scheduleActiveThreadSync(delay = 2400) {
    clearTimeout(activeTimer);
    if (!state.connected || !state.active) return;
    activeTimer = setTimeout(
      () => {
        void syncActiveThread().catch(() => {
          // Keep the last good snapshot until the next scheduled refresh.
        });
      },
      hidden() ? Math.max(delay, 30000) : Math.max(delay, connectionLatency() * 4),
    );
  }

  async function latestTurn(threadId: string, valid: () => boolean) {
    const live = await rpc('host/thread/live', { threadId }).catch(() => null);
    if (!valid()) return;
    let recorded: unknown;
    try {
      const page = await rpc('thread/turns/list', {
        threadId,
        limit: 1,
        sortDirection: 'desc',
        itemsView: 'full',
      });
      if (isRecord(page) && Array.isArray(page.data)) recorded = page.data[0];
    } catch (error) {
      if (!valid()) return;
      // A transient timeout must not trigger a full conversation read.
      if (error instanceof Error && /unknown method|method not found|unsupported method|method unavailable|not available to browser|-32601/i.test(error.message)) {
        const result = await rpc('thread/read', { threadId, includeTurns: true }).catch(() => null);
        if (isRecord(result) && isRecord(result.thread) && Array.isArray(result.thread.turns))
          recorded = result.thread.turns.at(-1);
      }
    }
    let turn = isTaskTurn(recorded) ? recorded : null;
    if (isRecord(live) && live.active && isTaskTurn(live.turn) &&
        (!turn || turn.id !== live.turn.id || !['completed', 'failed', 'cancelled'].includes(turnStatus(turn.status))))
      turn = live.turn;
    const plan = isRecord(live) && isRecord(live.plan) && live.plan.turnId === turn?.id ? live.plan : null;
    return { turn, plan };
  }

  async function readSnapshot(threadId: string, valid: () => boolean) {
    if (conditionalSnapshots() && !legacySnapshots) {
      try {
        const result = await rpc('host/thread/snapshot', { threadId, revision: snapshotRevision || undefined });
        if (!valid()) return;
        if (isRecord(result) && typeof result.revision === 'string' && typeof result.running === 'boolean') {
          return {
            version: result.revision,
            unchanged: result.unchanged === true,
            running: result.running,
            turn: isTaskTurn(result.turn) ? result.turn : null,
            plan: isRecord(result.plan) ? result.plan : null,
          };
        }
        legacySnapshots = true;
      } catch (error) {
        if (!valid()) return;
        if (!(error instanceof Error) || !/unknown|unsupported|unavailable|not found|unexpected rpc|not available to browser/i.test(error.message)) throw error;
        legacySnapshots = true;
      }
    }
    const snapshot = await latestTurn(threadId, valid);
    return snapshot && { ...snapshot, running: turnStatus(snapshot.turn?.status) === 'running', unchanged: false, version: '' };
  }

  function syncActiveThread() {
    if (!state.active || !state.connected) return Promise.resolve();
    if (activeRequest) return activeRequest;
    clearTimeout(activeTimer);
    const id = state.active.id;
    const epoch = generation;
    const requested = revision;
    const requestedPlan = planRevision;
    const valid = () => epoch === generation && state.active?.id === id && state.connected;
    let next = 2400;
    const current = readSnapshot(id, valid)
      .then((snapshot) => {
        if (!valid() || !snapshot) return;
        if (requested !== revision) {
          next = 0;
          return;
        }
        const { turn, plan, running, version } = snapshot;
        if (turn && turnStatus(turn.status) === 'running' && finished.has(turn.id)) return;
        if (plan && requestedPlan === planRevision) syncPlanSnapshot?.({ ...plan, threadId: id });
        const signature = turn ? JSON.stringify(turn) : '';
        const changed = signature !== activeSignature;
        unchanged = !snapshot.unchanged && changed ? 0 : Math.min(unchanged + 1, 3);
        next = running ? (version ? (unchanged >= 3 ? 5000 : 2000) : 800) : unchanged >= 3 ? 8000 : 2400;
        if (snapshot.unchanged) return;
        if (turn && changed) {
          syncTurnSnapshot(turn, id);
          activeSignature = signature;
        }
        snapshotRevision = version;
      })
      .finally(() => {
        if (current !== activeRequest) return;
        activeRequest = undefined;
        if (valid()) scheduleActiveThreadSync(next);
      });
    activeRequest = current;
    return current;
  }

  return {
    noteTurnEvent,
    notePlanEvent,
    scheduleThreadListRefresh,
    refreshThreadList,
    refreshThreadsSoon: () => {
      listUnchanged = 0;
      scheduleThreadListRefresh(600);
    },
    resetActiveThreadSync,
    scheduleActiveThreadSync,
    syncActiveThread,
    pauseThreadSync,
  };
}
