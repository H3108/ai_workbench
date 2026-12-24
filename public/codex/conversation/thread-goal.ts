import { toError } from '../../common/errors.js';
import { $, state, t, toast } from '../core/runtime.ts';
import type { Rpc, Thread, ThreadGoal } from '../types';

const labels = {
  active: 'In progress',
  paused: 'Paused',
  blocked: 'Blocked',
  usageLimited: 'Usage limit reached',
  budgetLimited: 'Token budget reached',
  complete: 'Completed',
};
const pendingLabels = { save: 'Saving goal…', pause: 'Pausing goal…', clear: 'Removing goal…' };
type GoalAction = keyof typeof pendingLabels;

export function mountThreadGoal(rpc: Rpc, startThread: () => Promise<Thread | undefined>) {
  const dialog = document.querySelector<HTMLDialogElement>('#goalDialog')!;
  const form = document.querySelector<HTMLFormElement>('#goalForm')!;
  const objective = document.querySelector<HTMLTextAreaElement>('#goalObjective')!;
  const budget = document.querySelector<HTMLInputElement>('#goalBudget')!;
  const card = $('#composerGoal');
  let goal: ThreadGoal | null = null;
  let revision = 0;
  let refreshRequest = 0;
  let pendingAction: GoalAction | null = null;

  function render() {
    card.hidden = !goal || goal.threadId !== state.active?.id;
    $('#composerGoalText').textContent = goal?.objective ?? '';
    card.title = goal?.objective ?? '';
    $('#composerGoalStatus').textContent = goal ? t(labels[goal.status] ?? goal.status) : '';
    if (!dialog.open) return;
    $('#goalPause').hidden = goal?.status !== 'active';
    $('#goalRemove').hidden = !goal;
    $('#goalSave').textContent = t(pendingAction === 'save'
      ? pendingLabels.save
      : goal?.status === 'active' ? 'Save' : goal ? 'Resume goal' : 'Start goal');
    $('#goalPause').textContent = t(pendingAction === 'pause' ? pendingLabels.pause : 'Pause');
    $('#goalRemove').textContent = t(pendingAction === 'clear' ? pendingLabels.clear : 'Clear goal');
    const usage = $('#goalUsage');
    usage.hidden = !goal;
    usage.textContent = goal ? t('{count} tokens used', { count: goal.tokensUsed }) : '';
  }

  function apply(threadId: string, next: ThreadGoal | null) {
    if (state.active?.id !== threadId || (next && next.threadId !== threadId)) return;
    revision++;
    goal = next;
    render();
  }

  function reset() {
    revision++;
    goal = null;
    if (dialog.open) dialog.close();
    render();
  }

  async function refresh() {
    const threadId = state.active?.id;
    if (!threadId || !state.connected) return;
    const request = ++refreshRequest;
    const version = revision;
    try {
      const result = await rpc('thread/goal/get', { threadId });
      if (request === refreshRequest && version === revision && !pendingAction) apply(threadId, result.goal);
    } catch {
      // Older Codex versions can omit the Goal API.
    }
  }

  function open(text?: string) {
    if (!state.connected) {
      toast(t('Connecting to Codex…'));
      return;
    }
    if (dialog.open || pendingAction) return;
    objective.value = text ?? goal?.objective ?? '';
    budget.value = goal?.tokenBudget?.toString() ?? '';
    $('#goalError').hidden = true;
    dialog.showModal();
    render();
    objective.focus();
  }

  async function change(action: GoalAction) {
    if (pendingAction) return;
    pendingAction = action;
    const error = $('#goalError');
    error.hidden = true;
    const controls = form.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement>('button, input, textarea');
    form.setAttribute('aria-busy', 'true');
    for (const control of controls) control.disabled = true;
    render();
    try {
      const thread = state.active ?? (action === 'save' ? await startThread() : undefined);
      if (!thread || state.active?.id !== thread.id || !dialog.open) return;
      const threadId = thread.id;
      if (action === 'clear') {
        const request = ++revision;
        await rpc('thread/goal/clear', { threadId });
        if (request === revision) apply(threadId, null);
      } else {
        if (action === 'save' && thread.status?.type === 'notLoaded') {
          await rpc('thread/resume', { threadId, excludeTurns: true });
          if (state.active?.id !== threadId || !dialog.open) return;
        }
        const request = ++revision;
        const result = await rpc('thread/goal/set', action === 'pause' ? { threadId, status: 'paused' } : {
          threadId,
          objective: objective.value.trim(),
          tokenBudget: budget.value ? Number(budget.value) : null,
          status: 'active',
        });
        if (request === revision) apply(threadId, result.goal);
      }
      if (dialog.open && state.active?.id === threadId) {
        if (action === 'save' && /^\s*\/goal(?:\s|$)/.test($('#prompt').value)) {
          $('#prompt').value = '';
          $('#prompt').dispatchEvent(new Event('input'));
        }
        dialog.close();
      }
    } catch (cause) {
      if (!dialog.open) return;
      error.textContent = t(toError(cause).message);
      error.hidden = false;
    } finally {
      pendingAction = null;
      form.removeAttribute('aria-busy');
      for (const control of controls) control.disabled = false;
      render();
    }
  }

  card.onclick = () => open();
  $('#goalCancel').onclick = () => dialog.close();
  $('#goalPause').onclick = () => void change('pause');
  $('#goalRemove').onclick = () => void change('clear');
  form.onsubmit = event => {
    event.preventDefault();
    if (objective.value.trim()) void change('save');
  };
  return { open, reset, refresh, apply };
}
