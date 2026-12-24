import { $, state, t } from '../core/runtime.ts';
import type { Rpc } from '../types';

export async function showComposerStatus(rpc: Rpc) {
  const threadId = state.active?.id;
  if (!threadId) return;
  const dialog = document.querySelector<HTMLDialogElement>('#composerStatusDialog')!;
  const body = $('#composerStatusDetails');
  const usage = state.tokenUsage.get(threadId);
  const number = new Intl.NumberFormat(document.documentElement.lang);
  const percent = new Intl.NumberFormat(document.documentElement.lang, { style: 'percent', maximumFractionDigits: 1 });
  function row(label: string, value: string) {
    const key = document.createElement('dt');
    const detail = document.createElement('dd');
    key.textContent = t(label);
    detail.textContent = value;
    body.append(key, detail);
    return detail;
  }
  body.replaceChildren();
  row('Task ID', threadId);
  const used = usage?.last?.totalTokens, limit = usage?.modelContextWindow;
  row('Context usage', Number.isFinite(used) && limit > 0
    ? `${number.format(used)} / ${number.format(limit)} · ${percent.format(used / limit)}`
    : t('Usage unavailable'));
  const loading = row('Rate limits', t('Loading…'));
  dialog.showModal();
  try {
    const result = await rpc('account/rateLimits/read');
    const limits = result.rateLimitsByLimitId?.codex ?? result.rateLimits;
    if (!loading.isConnected || !dialog.open || state.active?.id !== threadId) return;
    const windows = [limits?.primary, limits?.secondary].filter(window =>
      Number.isFinite(window?.usedPercent) && Number.isFinite(window?.windowDurationMins));
    loading.textContent = windows.length ? windows.map(window => t('{minutes} min · {percent} remaining', {
      minutes: number.format(window.windowDurationMins),
      percent: percent.format(Math.max(0, Math.min(100, 100 - window.usedPercent)) / 100),
    })).join('\n') : t('Usage unavailable');
  } catch {
    if (loading.isConnected) loading.textContent = t('Usage unavailable');
  }
}
