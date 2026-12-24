import { $, state, t, activeTurnId, currentComposerCwd } from '../core/runtime.ts';
import { toError } from '../../common/errors.js';
import type { Rpc, Thread, AgentData, Turn } from '../types';
export function mountTaskActions({
  rpc,
  openThread,
  renderSideTasks,
  workspaceProjectId,
  permissionThreadPolicy,
  addStartedThread,
  syncTurnRuntime,
  closeSettings,
}: {
  rpc: Rpc;
  openThread: (id: string, summary?: Thread | null) => Promise<boolean>;
  renderSideTasks: () => void;
  workspaceProjectId: (cwd?: string) => string | undefined;
  permissionThreadPolicy: () => AgentData;
  addStartedThread: (thread: Thread) => Thread;
  syncTurnRuntime: (turn: Turn) => void;
  closeSettings: () => void;
}) {
  const sideTaskButton = document.querySelector<HTMLButtonElement>('#createSideTask')!;
  const sideTaskStatus = $('#sideTaskStatus');

  let creatingSideTask = false;
  let statusThreadId: string | undefined;
  let listRequest = 0;

  function rememberSideTask(thread: Thread) {
    state.sideTasks.set(thread.id, {
      threadId: thread.id,
      name: thread.name,
      prompt: thread.preview,
      status: thread.status?.type === 'active' ? 'running' : 'idle',
    });
  }

  async function refreshAttachedTasks() {
    const thread = state.active;
    const request = ++listRequest;
    $('#openSideTaskParent').hidden = !thread?.attachedToThreadId;
    sideTaskButton.disabled = creatingSideTask || !thread || Boolean(thread.attachedToThreadId);
    if (statusThreadId !== thread?.id) {
      statusThreadId = thread?.id;
      sideTaskStatus.textContent = '';
    }
    if (!thread || !state.connected || thread.attachedToThreadId) return;
    const isCurrent = () => request === listRequest && state.active?.id === thread.id;
    const loadError = t('Could not load attached side tasks');
    try {
      let cursor: string | null | undefined;
      do {
        const page: { data: Thread[]; nextCursor?: string | null } = await rpc('thread/list', {
          attachedToThreadId: thread.id,
          cursor,
          limit: 100,
        });
        if (!isCurrent()) return;
        for (const item of page.data) {
          if (item.attachedToThreadId === thread.id) rememberSideTask(item);
        }
        cursor = page.nextCursor;
      } while (cursor);
      if (sideTaskStatus.textContent === loadError) sideTaskStatus.textContent = '';
      renderSideTasks();
    } catch {
      if (isCurrent() && !sideTaskStatus.textContent) sideTaskStatus.textContent = loadError;
    }
  }

  $('#openSideTaskParent').onclick = () => {
    if (state.active?.attachedToThreadId) void openThread(state.active.attachedToThreadId);
  };
  sideTaskButton.onclick = async () => {
    const id = state.active?.id;
    if (!id || creatingSideTask) return;
    if (activeTurnId()) {
      sideTaskStatus.textContent = t('Wait for the current turn to finish');
      return;
    }
    statusThreadId = id;
    sideTaskStatus.textContent = t('Creating side task…');
    creatingSideTask = true;
    sideTaskButton.disabled = true;
    try {
      const { thread } = await rpc('thread/fork', { threadId: id, attachToSource: true });
      if (state.active?.id !== id) return;
      sideTaskStatus.textContent = t('Opening side task…');
      if (!(await openThread(thread.id, thread)) && state.active?.id === id) {
        rememberSideTask(thread);
        renderSideTasks();
        sideTaskStatus.textContent = t('Side task created. Select it below to try opening it again.');
      }
    } catch (cause) {
      if (state.active?.id === id) sideTaskStatus.textContent = t(toError(cause).message);
    } finally {
      creatingSideTask = false;
      if (state.active?.id !== id) void refreshAttachedTasks();
      else sideTaskButton.disabled = false;
    }
  };

  const reviewTarget = document.querySelector<HTMLSelectElement>('#workspaceReviewTarget')!;
  const reviewRef = document.querySelector<HTMLInputElement>('#workspaceReviewRef')!;
  const reviewRefs = document.querySelector<HTMLDataListElement>('#workspaceReviewRefs')!;
  let reviewRefsRequest = 0;
  reviewTarget.onchange = () => {
    const uncommitted = reviewTarget.value === 'uncommittedChanges';
    $('#workspaceReviewRefRow').hidden = uncommitted;
    $('#workspaceReviewRefLabel').textContent = t(reviewTarget.value === 'commit' ? 'Commit SHA' : 'Branch');
    reviewRef.value = '';
    $('#workspaceReviewStatus').textContent = '';
    void loadReviewRefs();
  };

  async function loadReviewRefs() {
    const request = ++reviewRefsRequest;
    const cwd = currentComposerCwd();
    const target = reviewTarget.value;
    reviewRefs.replaceChildren();
    if (!cwd || target === 'uncommittedChanges') return;
    try {
      const { branches, commits } = await rpc('host/git/refs', { cwd });
      if (request !== reviewRefsRequest || cwd !== currentComposerCwd()) return;
      const options = target === 'commit'
        ? commits.map((commit: AgentData) => new Option(commit.subject, commit.sha))
        : branches.map((branch: AgentData) => new Option(branch.name, branch.name));
      reviewRefs.append(...options);
    } catch {
      // Pasting an exact ref remains available when suggestions cannot load.
    }
  }
  reviewRef.onfocus = () => { if (!reviewRefs.options.length) void loadReviewRefs(); };

  $('#startWorkspaceReview').onclick = async (event) => {
    const button = event.currentTarget as HTMLButtonElement;
    const status = $('#workspaceReviewStatus');
    const targetType = reviewTarget.value;
    const ref = reviewRef.value.trim();
    if (targetType !== 'uncommittedChanges' && !ref) {
      status.textContent = t(targetType === 'commit' ? 'Enter a commit SHA' : 'Enter a branch name');
      reviewRef.focus();
      return;
    }
    const target =
      targetType === 'commit'
        ? { type: targetType, sha: ref }
        : targetType === 'baseBranch'
          ? { type: targetType, branch: ref }
          : { type: 'uncommittedChanges' };
    button.disabled = true;
    status.textContent = t('Starting review…');
    try {
      const cwd = currentComposerCwd();
      if (!cwd) throw new Error('Select a Git project to start a review');
      let threadId = state.active?.id;
      if (!threadId) {
        await rpc('host/git/review-target', { cwd, target });
        const { thread } = await rpc('thread/start', {
          cwd,
          projectId: workspaceProjectId(cwd),
          model: state.selectedModel,
          ...permissionThreadPolicy(),
        });
        addStartedThread(thread);
        await openThread(thread.id, thread);
        threadId = thread.id;
      } else if (state.active?.status?.type === 'notLoaded') {
        await rpc('thread/resume', { threadId, excludeTurns: true });
      }
      const { turn } = await rpc('review/start', { threadId, target });
      if (state.active?.id === threadId) syncTurnRuntime(turn);
      status.textContent = '';
      closeSettings();
    } catch (cause) {
      const error = toError(cause);
      status.textContent = t(error?.message || 'Could not start review');
    } finally {
      button.disabled = false;
    }
  };

  return refreshAttachedTasks;
}
