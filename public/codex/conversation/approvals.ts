import { bridgePaths, type AgentEvent, type ApprovalSnapshot } from '../../../shared/contracts';
import { renderInputRequest } from './request-input';
import { approvalMethods, browserApprovalMethods } from '../../../shared/task-lifecycle';
import { $, state, escapeHtml, shortPath, toast, t } from '../core/runtime';
import { codexIcon } from '../core/codex-icons';
import { permissionRows, buildApprovalModel } from './approval-model';
import type { AgentData } from '../types';
import type { createMessages } from './messages';
import type { createTransport } from '../core/transport';
import type { createPanels } from '../panels/panels';
import type { createReview } from '../panels/review';

type Dependencies = Pick<
  ReturnType<typeof createMessages>,
  'ensureActivity' | 'updateActivitySummary' | 'scrollBottom'
> &
  Pick<ReturnType<typeof createTransport>, 'respondToCodex' | 'rpc'> &
  Pick<ReturnType<typeof createReview>, 'diffForTurn'> &
  Pick<ReturnType<typeof createPanels>, 'openReviewPanel'>;

export function createApprovals({
  rpc,
  ensureActivity,
  updateActivitySummary,
  scrollBottom,
  respondToCodex,
  diffForTurn,
  openReviewPanel,
}: Dependencies) {
  type Restore = {
    threadId: string;
    controller: AbortController;
    resolved: Set<number>;
    completed: Set<string>;
  };
  let pending: Restore | undefined;
  // IDs belong to one agent connection. Keep a bounded record across successive reads.
  const answered = new Set<number>();
  function rememberAnswer(id: number) {
    answered.add(id);
    if (answered.size > 256) answered.delete(answered.values().next().value!);
  }

  // Keep tombstones only for the lifetime of this read. A newer notification
  // must win even if the HTTP response was already being decoded.
  async function restoreApprovals(threadId: string) {
    if (pending?.threadId === threadId) return;
    pending?.controller.abort();
    const read: Restore = {
      threadId,
      controller: new AbortController(),
      resolved: new Set(),
      completed: new Set(),
    };
    pending = read;
    try {
      const response = await fetch(bridgePaths.approvals + '?threadId=' + encodeURIComponent(threadId), {
        cache: 'no-store',
        signal: AbortSignal.any([read.controller.signal, AbortSignal.timeout(15000)]),
      });
      if (!response.ok) return;
      const { approvals }: ApprovalSnapshot = await response.json();
      if (pending !== read || state.active?.id !== threadId || !state.connected) return;
      for (const request of approvals) {
        if (request.params?.threadId !== threadId || read.resolved.has(request.id)) continue;
        const turnId = request.params.turnId;
        if (typeof turnId === 'string' && read.completed.has(turnId)) continue;
        onServerRequest(request);
      }
    } catch {
      // Live notifications remain active when the snapshot is unavailable.
    } finally {
      if (pending === read) pending = undefined;
    }
  }

  function resolveApproval(id: number) {
    rememberAnswer(id);
    pending?.resolved.add(id);
    const request = state.requestCards.get(id);
    if (!request) return;
    state.requestCards.delete(id);
    request.card.remove();
    const remaining = [...state.requestCards.values()].find((entry) => entry.group === request.group);
    setApprovalWaiting(request.group, request.itemId, false);
    if (remaining) setApprovalWaiting(remaining.group, remaining.itemId, true);
  }

  function completeTurn(turnId: string) {
    if (!turnId) return;
    pending?.completed.add(turnId);
    for (const [id, entry] of state.requestCards) if (entry.turnId === turnId) resolveApproval(id);
  }

  function clearApprovals() {
    pending?.controller.abort();
    pending = undefined;
    for (const id of state.requestCards.keys()) resolveApproval(id);
    answered.clear();
  }
  function setApprovalWaiting(group: HTMLElement, itemId: string | undefined, waiting: boolean) {
    if (!group) return;
    const row = itemId ? group.querySelector(`[data-item-id="${CSS.escape(itemId)}"]`) : null,
      summary = group.querySelector<HTMLElement>('.activity-summary-copy')!;
    group.classList.toggle('waiting-approval', waiting);
    if (waiting) {
      summary.textContent = 'Waiting for approval';
      summary.classList.remove('loading-shimmer');
      if (row) {
        row.querySelector<HTMLElement>('.activity-name')?.classList.remove('loading-shimmer');
        state.motion.get(row)?.pause();
      }
    } else {
      if (row) {
        row.querySelector<HTMLElement>('.activity-name')?.classList.add('loading-shimmer');
        state.motion.get(row)?.play();
      }
      updateActivitySummary(group);
    }
  }
  function approvalIcon(kind: string) {
    return kind === 'network'
      ? codexIcon('globe')
      : kind === 'patch'
        ? codexIcon('fileDiff')
        : kind === 'permission'
          ? codexIcon('shield')
          : codexIcon('terminal');
  }
  function approvalBody(model: ReturnType<typeof buildApprovalModel>, p: AgentData) {
    if (model.kind === 'exec' || model.kind === 'network')
      return `<div class="approval-command"><code>${escapeHtml(p.command || model.title)}</code></div>`;
    if (model.kind === 'patch') {
      const review = diffForTurn(p.turnId);
      return review?.hasChanges
        ? `<button type="button" class="approval-review-link">${codexIcon('fileDiff')}<span>Review ${review.fileCount} changed file${review.fileCount === 1 ? '' : 's'}</span><span class="plus">+${review.linesAdded}</span><span class="minus">−${review.linesDeleted}</span></button>`
        : '';
    }
    return permissionRows(p.permissions)
      .map(
        (row) =>
          `<div class="permission-row"><span>${escapeHtml(row.label)}</span><code>${escapeHtml(shortPath(row.value))}</code></div>`,
      )
      .join('');
  }
  function onServerRequest(req: AgentEvent) {
    const { id, method } = req;
    if (id === undefined || answered.has(id) || !approvalMethods.has(method)) return;
    const p: AgentData = req.params || {};
    if (p.threadId && p.threadId !== state.active?.id) return;
    if (state.requestCards.get(id)?.card.isConnected) return;
    const group = ensureActivity(p.turnId || 'approval', $('#conversation'), p.itemId),
      card = document.createElement('section');
    card.className = 'approval-card';
    card.dataset.codexApprovalSurface = '';
    group.after(card);
    state.requestCards.set(id, { card, group, itemId: p.itemId, turnId: p.turnId });
    setApprovalWaiting(group, p.itemId, true);
    function submit(result: unknown, interrupt = false) {
      if (id === undefined || state.requestCards.get(id)?.card !== card || card.hasAttribute('aria-busy')) return;
      card.setAttribute('aria-busy', 'true');
      const buttons = card.querySelectorAll<HTMLButtonElement>('button');
      buttons.forEach((b) => (b.disabled = true));
      const action = interrupt
        ? rpc('turn/interrupt', { threadId: p.threadId, turnId: p.turnId })
        : respondToCodex(id, result);
      void action
        .then(() => {
          if (state.requestCards.get(id)?.card === card) resolveApproval(id);
        })
        .catch((error) => {
          if (state.requestCards.get(id)?.card !== card) return;
          if (!error?.silentTransportSwitch) toast(error.message);
          card.removeAttribute('aria-busy');
          buttons.forEach((b) => (b.disabled = false));
          if (state.connected && state.active?.id === p.threadId) void restoreApprovals(p.threadId);
        });
    }
    if (method === 'item/tool/call' && ['workbench_browser', 'workbench_computer'].includes(p.tool)) {
      const title = t(p.tool === 'workbench_browser' ? 'Browser operation' : 'Computer operation');
      const operation = p.arguments && typeof p.arguments === 'object' ? p.arguments : {};
      const actionNames: Record<string, string> = {
        navigate: 'Go to URL', observe: 'View screenshot', click: 'Click', type: 'Type text', key: 'Press key',
        scroll: 'Scroll', back: 'Go back', forward: 'Go forward', reload: 'Refresh page',
        tabs: 'List tabs', select_tab: 'Select tab', close: 'Close browser',
      };
      const { action, ...details } = operation;
      card.innerHTML = `<div class="approval-content"><div class="approval-identity">${codexIcon(p.tool === 'workbench_browser' ? 'globe' : 'monitor')}<span>${escapeHtml(title)}</span></div><div class="approval-title">${escapeHtml(t(actionNames[action] || 'Runtime operation'))}</div><div class="approval-command"><code>${escapeHtml(JSON.stringify(details, null, 2))}</code></div></div><form class="approval-actions"><div class="approval-actions-main"><button class="approval-deny" type="button">${escapeHtml(t('Decline'))}</button><button class="approval-primary" type="submit">${escapeHtml(t('Allow'))}</button></div></form>`;
      card.querySelector('form')!.onsubmit = event => { event.preventDefault(); submit({ decision: 'accept' }); };
      card.querySelector<HTMLElement>('.approval-deny')!.onclick = () => submit({ decision: 'decline' });
      scrollBottom();
      return;
    }
    if (!browserApprovalMethods.has(method)) {
      renderInputRequest(card, method, p, submit, () => submit(undefined, true));
      scrollBottom();
      return;
    }
    const model = buildApprovalModel(req);
    const networkSubtitle = model.kind === 'network' && model.subtitle?.endsWith(" isn't on the current network allowlist");
    card.innerHTML = `<div class="approval-content"><div class="approval-identity">${approvalIcon(model.kind)}<span>${escapeHtml(model.identity)}</span></div><div class="approval-title">${escapeHtml(model.title)}</div>${model.subtitle ? `<div class="approval-subtitle"${networkSubtitle ? ' data-i18n-ui' : ''}>${escapeHtml(shortPath(model.subtitle))}</div>` : ''}${model.reason ? `<div class="approval-reason"><span>Reason</span><p>${escapeHtml(model.reason)}</p></div>` : ''}</div><div class="approval-body">${approvalBody(model, p)}</div><form class="approval-actions">${model.leading ? `<button type="button" class="approval-leading">${escapeHtml(model.leading.label)}</button>` : ''}<div class="approval-actions-main"><button type="button" class="approval-deny">${escapeHtml(model.deny.label)}</button>${model.scoped ? `<div class="approval-split"><button type="submit" class="approval-primary" autofocus>${escapeHtml(model.primary.label)}</button><button type="button" class="approval-menu-toggle" aria-label="Approval options" aria-expanded="false">${codexIcon('chevronDown')}</button><div class="approval-menu" hidden><button type="button" class="approval-scoped">${escapeHtml(model.scoped.label)}</button></div></div>` : `<button type="submit" class="approval-primary" autofocus>${escapeHtml(model.primary.label)}</button>`}</div></form>`;
    const answer = (decision: unknown) => submit(model.kind === 'permission' ? decision : { decision });
    card.querySelector<HTMLFormElement>('form')!.onsubmit = (e) => {
      e.preventDefault();
      answer(model.primary.decision);
    };
    card.querySelector<HTMLElement>('.approval-deny')!.onclick = () => answer(model.deny.decision);
    card
      .querySelector<HTMLElement>('.approval-scoped')
      ?.addEventListener('click', () => answer(model.scoped!.decision));
    card
      .querySelector<HTMLElement>('.approval-leading')
      ?.addEventListener('click', () => answer(model.leading!.decision));
    card
      .querySelector<HTMLElement>('.approval-review-link')!
      ?.addEventListener('click', () => openReviewPanel(diffForTurn(p.turnId)));
    const menuToggle = card.querySelector<HTMLElement>('.approval-menu-toggle')!,
      menu = card.querySelector<HTMLElement>('.approval-menu')!;
    menuToggle?.addEventListener('click', () => {
      const open = menu.hidden;
      menu.hidden = !open;
      menuToggle.setAttribute('aria-expanded', String(open));
    });
    scrollBottom();
  }
  return { onServerRequest, restoreApprovals, resolveApproval, completeTurn, clearApprovals };
}
