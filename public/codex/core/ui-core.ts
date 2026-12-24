import type { AgentData } from '../types';
export const DEFAULT_TURN_PAGE_SIZE = 20;

export function fitComposerPopup(popup: HTMLElement) {
  if (popup.hidden) return;
  const availableHeight = Math.max(0, popup.getBoundingClientRect().bottom - 12);
  popup.style.setProperty('--composer-popup-height', `${availableHeight}px`);
}

export function createLatestRequestGate() {
  let generation = 0;
  return {
    next() {
      generation += 1;
      return generation;
    },
    isCurrent(value: number) {
      return value === generation;
    },
  };
}

export function createTurnWindow<T>(
  turns: T[],
  pageSize = DEFAULT_TURN_PAGE_SIZE,
  currentStart?: number | null,
  loadMore = 0,
) {
  const total = Array.isArray(turns) ? turns.length : 0;
  const safePage = Math.max(1, pageSize);
  const baseStart =
    currentStart == null ? Math.max(0, total - safePage) : Math.max(0, Math.min(currentStart, total));
  const start = Math.max(0, baseStart - Math.max(0, loadMore));
  return { visible: turns.slice(start), hiddenCount: start, start, total };
}

export function selectModelState(models: import('../types').AgentData[], requestedModel?: string) {
  const catalog = Array.isArray(models) ? models : [];
  const selected = catalog.find((item) => item.model === requestedModel) ||
    catalog.find((item) => item.isDefault) ||
    catalog[0] || { model: '', defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] };
  const efforts = (selected.supportedReasoningEfforts || [])
    .map((item: AgentData) => item.reasoningEffort)
    .filter(Boolean);
  const effort = efforts.includes(selected.defaultReasoningEffort)
    ? selected.defaultReasoningEffort
    : efforts[0] || selected.defaultReasoningEffort || 'medium';
  return { model: selected.model, effort, efforts: efforts.length ? efforts : [effort] };
}

export function filterAppModels<T>(models: T[] | null) {
  return Array.isArray(models) ? [...models] : [];
}

export function resolveComposerPlaceholder({
  followUpType,
  isPlanModeActive = false,
}: {
  followUpType?: 'local' | 'cloud';
  isPlanModeActive?: boolean;
} = {}) {
  if (isPlanModeActive) return 'Describe your task to generate a plan...';
  if (followUpType === 'cloud') return 'Create a new local task that references this cloud task';
  if (followUpType === 'local') return 'Ask for follow-up changes';
  return 'Do anything';
}

export function getComposerAutocomplete(text: string, cursor = text.length) {
  const value = String(text || '');
  const end = Math.max(0, Math.min(Number.isFinite(cursor) ? cursor : value.length, value.length));
  const before = value.slice(0, end);
  const slash = before.match(/^\s*\/([^\s/]*)$/);
  if (slash) {
    const start = before.indexOf('/');
    return { type: 'slash', query: slash[1], start, end };
  }
  const mention = before.match(/(?:^|\s)(?:@([^\s@]*)|\$([^\s@$]*))$/);
  if (!mention) return null;
  const [, fileQuery, skillQuery] = mention;
  const query = fileQuery ?? skillQuery;
  return { type: fileQuery === undefined ? 'skill' : 'mention', query, start: end - query.length - 1, end };
}

export function applyComposerSuggestion(text: string, match: AgentData, replacement: string) {
  const value = String(text || '');
  if (!match || match.start < 0 || match.end < match.start) return { text: value, cursor: value.length };
  const before = value.slice(0, match.start);
  const after = value.slice(match.end);
  const needsSpace = after.length === 0 || !/^\s/.test(after);
  const inserted = String(replacement || '') + (needsSpace ? ' ' : '');
  return { text: before + inserted + after, cursor: before.length + inserted.length };
}
