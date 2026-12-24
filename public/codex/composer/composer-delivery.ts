import { $, state, t, toast, confirmAction } from '../core/runtime.ts';
import { toError } from '../../common/errors.js';
import { bridgeErrorCode, createBridgeError } from '../core/bridge-errors.ts';
import type { AgentData, Rpc } from '../types';
import type { Draft, DraftContent, Delivery } from './composer-drafts.ts';

export function createComposerDelivery({
  rpc, drafts, submittingDrafts, getCurrentDraft, saveDrafts, restoreDraftContent,
  syncComposerSubmitState, scheduleActiveThreadSync, showSendError,
}: {
  rpc: Rpc;
  drafts: Map<string | null, Draft>;
  submittingDrafts: Set<Draft>;
  getCurrentDraft: () => Draft;
  saveDrafts: () => void;
  restoreDraftContent: (draft: Draft, previousContent: DraftContent) => void;
  syncComposerSubmitState: () => void;
  scheduleActiveThreadSync: (delay?: number) => void;
  showSendError: (error: ReturnType<typeof toError>) => void;
}) {
  const checking = new Set<Delivery>();
  const deliveryPanel = $('#composerDelivery');
  const deliveryCheck = document.querySelector<HTMLButtonElement>('#composerDeliveryCheck')!;
  const deliveryRestore = document.querySelector<HTMLButtonElement>('#composerDeliveryRestore')!;
  const deliveryConfirm = document.querySelector<HTMLButtonElement>('#composerDeliveryConfirm')!;

  function syncDelivery() {
    const delivery = getCurrentDraft().delivery;
    deliveryPanel.hidden = !delivery;
    if (!delivery) return;
    const busy = checking.has(delivery) || submittingDrafts.has(getCurrentDraft());
    $('#composerDeliveryStatus').textContent = t(busy ? 'Checking message delivery…' : 'Delivery could not be confirmed. Check the conversation before sending again.');
    deliveryCheck.disabled = busy || !state.connected;
    deliveryRestore.disabled = busy || !state.connected;
    deliveryConfirm.disabled = busy || !state.connected;
  }

  function restoreDelivery(draft: Draft, delivery: Delivery) {
    delete draft.delivery;
    if (getCurrentDraft() === draft && delivery.optimisticId) {
      state.items.get(delivery.optimisticId)?.remove();
      state.items.delete(delivery.optimisticId);
    }
    restoreDraftContent(draft, delivery);
  }

  async function checkDelivery(draft: Draft, attempts = 1) {
    const delivery = draft.delivery;
    if (!delivery || checking.has(delivery)) return;
    checking.add(delivery);
    syncDelivery();
    let status: string | undefined;
    try {
      for (let attempt = 0; attempt < attempts && draft.delivery === delivery; attempt++) {
        if (state.connected) {
          const result = await rpc('host/submission/status', { submissionId: delivery.id }).catch(() => null);
          status = result?.status;
          if (result?.status === 'accepted') {
            delete draft.delivery;
            saveDrafts();
            if (draft === getCurrentDraft()) scheduleActiveThreadSync(0);
            return;
          }
          if (result?.status === 'failed') {
            restoreDelivery(draft, delivery);
            if (draft === getCurrentDraft()) showSendError(createBridgeError(result.reply?.error, result.reply?.code));
            return;
          }
          if (result?.status === 'unknown') return status;
        }
        if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, 500));
      }
      return status;
    } finally {
      checking.delete(delivery);
      syncComposerSubmitState();
    }
  }
  function reconcileDeliveries() {
    for (const draft of drafts.values()) {
      if (draft.delivery && !submittingDrafts.has(draft)) void checkDelivery(draft, 6);
    }
  }
  deliveryCheck.onclick = () => void checkDelivery(getCurrentDraft(), 6);
  async function resolveUncertainDelivery(restore: boolean) {
    const draft = getCurrentDraft();
    const status = await checkDelivery(draft);
    const delivery = draft.delivery;
    if (!delivery) return;
    if (status === 'pending' || status === undefined) {
      toast(t('Message delivery is still being checked. Try again shortly.'));
      return;
    }
    const accepted = await confirmAction(restore
      ? 'Restore this message only if you have checked that it was not sent.'
      : 'Mark this message as sent only if you have found it in the conversation.',
      restore ? 'Restore draft' : 'Mark as sent', false);
    if (!accepted || draft.delivery !== delivery) return;
    if (restore) restoreDelivery(draft, delivery);
    else { delete draft.delivery; saveDrafts(); syncComposerSubmitState(); }
  }
  deliveryRestore.onclick = () => void resolveUncertainDelivery(true);
  deliveryConfirm.onclick = () => void resolveUncertainDelivery(false);

  async function submitTracked(draft: Draft, content: DraftContent, method: string, params: AgentData, optimisticId?: string) {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    const delivery = { id, ...content, optimisticId };
    draft.delivery = delivery;
    delete draft.preparing;
    saveDrafts();
    try {
      await rpc(method, { ...params, webuiSubmissionId: id, ...(method === 'thread/queue/add' ? { clientUserMessageId: id } : {}) });
      delete draft.delivery;
      saveDrafts();
    } catch (cause) {
      const error = toError(cause);
      const uncertain = error.silentTransportSwitch || bridgeErrorCode(error) === 'submission_uncertain' ||
        (error.status ?? 0) >= 500 || ['TypeError', 'TimeoutError', 'AbortError', 'SyntaxError'].includes(error.name) || /request timed out|app-server exited/i.test(error.message);
      if (!uncertain) {
        delete draft.delivery;
        saveDrafts();
        throw error;
      }
      await checkDelivery(draft, 12);
    }
  }

  return { syncDelivery, checkDelivery, reconcileDeliveries, submitTracked };
}
