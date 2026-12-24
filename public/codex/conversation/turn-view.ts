import { $, state, activeTurnId } from '../core/runtime';
import type { Turn } from '../types';
import { turnStatus } from '../../../shared/task-lifecycle';
import type { createMessages } from './messages';

export function createTurnView({
  ensureTurnTimeline,
  syncComposerSubmitState,
  renderTurn,
  scrollBottom,
}: Pick<ReturnType<typeof createMessages>, 'ensureTurnTimeline' | 'renderTurn' | 'scrollBottom'> & {
  syncComposerSubmitState(): void;
}) {
  function syncTurnWorkingIndicator() {
    const root = $('#conversation'),
      current = root.querySelector<HTMLElement>('.turn-working')!;
    const turnId = state.connected ? activeTurnId() : '';
    const previousTurn = current?.closest<HTMLElement>('[data-turn-id]');
    if (current && previousTurn?.dataset.turnId === turnId) return;
    current?.remove();
    if (
      previousTurn &&
      !previousTurn.querySelector<HTMLElement>(
        '.turn-event-stream > *, .turn-final-slot > *, .turn-request-notice',
      )!
    )
      previousTurn.remove();
    if (!turnId) return;
    const turn = ensureTurnTimeline(turnId, root);
    const indicator = document.createElement('div');
    indicator.className = 'turn-working';
    indicator.setAttribute('role', 'status');
    indicator.innerHTML =
      '<span class="turn-working-spinner" aria-hidden="true"></span><span data-i18n-ui>Working</span>';
    turn.append(indicator);
  }
  function setActiveTurnId(turnId = '') {
    const button = $('#sendButton');
    if (!button) return;
    button.dataset.turnId = turnId || '';
    syncComposerSubmitState();
    syncTurnWorkingIndicator();
  }
  function syncTurnRuntime(turn?: Turn) {
    const active = turnStatus(turn?.status) === 'running';
    if (active && turn) setActiveTurnId(turn.id);
    else if (activeTurnId() === turn?.id) setActiveTurnId('');
  }
  function syncTurnSnapshot(turn: Turn, threadId = state.active?.id) {
    if (!turn || !threadId || threadId !== state.active?.id) return false;
    const root = $('#conversation'),
      nearBottom = root.scrollHeight - root.scrollTop - root.clientHeight < 80,
      turns = state.active.turns || [],
      index =
        turns.at(-1)?.id === turn.id ? turns.length - 1 : turns.findIndex((existing) => existing.id === turn.id);
    if (index < 0) turns.push(turn);
    else turns[index] = turn;
    state.active.turns = turns;
    root.querySelectorAll<HTMLElement>('.conversation-loading').forEach((node) => node.remove());
    renderTurn(turn, root);
    syncTurnRuntime(turn);
    if (nearBottom) scrollBottom();
    return true;
  }
  return { syncTurnWorkingIndicator, syncTurnSnapshot, setActiveTurnId, syncTurnRuntime };
}
