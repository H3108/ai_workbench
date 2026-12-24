import { t, toast } from '../core/runtime.ts';
import type { AgentData } from '../types';
import { touchDraftAttachment } from './attachments.ts';

export type TextRange = { start: number; end: number };
export type DraftContent = { text: string; mentions: AgentData[] };
export type Delivery = DraftContent & { id: string; optimisticId?: string };
export type Draft = DraftContent & { delivery?: Delivery; preparing?: DraftContent };

export function prependDraft(draft: Draft, previousContent: DraftContent) {
  const prefix = previousContent.text && draft.text ? previousContent.text + '\n' : previousContent.text;
  const merged = new Map(previousContent.mentions.map(item => [item.id, item]));
  for (const item of draft.mentions) {
    const previous = merged.get(item.id);
    const ranges = item.ranges?.map(({ start, end }: TextRange) => ({
      start: start + prefix.length,
      end: end + prefix.length,
    }));
    merged.set(item.id, ranges ? { ...item, ranges: [...(previous?.ranges || []), ...ranges] } : item);
  }
  draft.text = prefix + draft.text;
  draft.mentions = [...merged.values()];
}

export function createComposerDraftStore() {
  const drafts = new Map<string | null, Draft>();
  const draftStorageKey = 'codex-webui-composer-drafts';
  let draftsReady = false;
  let draftStorageFailed = false;

  function saveDrafts() {
    if (!draftsReady) return;
    try {
      sessionStorage.setItem(draftStorageKey, JSON.stringify([...drafts].filter(([, draft]) =>
        draft.text || draft.mentions.length || draft.delivery || draft.preparing)));
    } catch {
      if (!draftStorageFailed) toast(t('Could not save draft in this browser'));
      draftStorageFailed = true;
    }
  }

  function restoreDrafts() {
    if (draftsReady) return false;
    try {
      const saved = JSON.parse(sessionStorage.getItem(draftStorageKey) || '[]');
      if (Array.isArray(saved)) for (const entry of saved) {
        if (!Array.isArray(entry) || (entry[0] !== null && typeof entry[0] !== 'string')) continue;
        const draft = entry[1];
        if (!draft || typeof draft.text !== 'string' || !Array.isArray(draft.mentions)) continue;
        if (draft.delivery && (typeof draft.delivery.id !== 'string' || typeof draft.delivery.text !== 'string' || !Array.isArray(draft.delivery.mentions))) delete draft.delivery;
        if (draft.preparing && typeof draft.preparing.text === 'string' && Array.isArray(draft.preparing.mentions) && !draft.delivery) {
          prependDraft(draft, draft.preparing);
        }
        delete draft.preparing;
        drafts.set(entry[0], draft);
      }
    } catch { /* Invalid stored drafts are ignored. */ }
    draftsReady = true;
    renewAttachments();
    return true;
  }

  function renewAttachments() {
    for (const draft of drafts.values()) {
      for (const item of [...draft.mentions, ...(draft.delivery?.mentions || [])]) {
        if (['image', 'attachment', 'attachmentFolder'].includes(item.source) && typeof item.path === 'string') touchDraftAttachment(item.path);
      }
    }
  }
  setInterval(renewAttachments, 60 * 60 * 1000);

  return { drafts, saveDrafts, restoreDrafts, isReady: () => draftsReady };
}
