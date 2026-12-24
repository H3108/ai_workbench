import { toError } from '../../common/errors.js';
import type { AgentData } from '../types';
import {
  createReviewPreferences,
  parseUnifiedDiff,
  unifiedDiffFromFileChanges,
  splitDiffHunk,
} from './review-model.ts';
import { state, escapeHtml, $, shortPath, icons, toast } from '../core/runtime.ts';
import { codexIcon } from '../core/codex-icons.ts';

export function createReview() {
  let storedPreferences: AgentData = {};
  try {
    const value = JSON.parse(localStorage.getItem('codex-webui-review-preferences') || '{}');
    if (value && typeof value === 'object' && !Array.isArray(value)) storedPreferences = value;
  } catch { /* Recover from obsolete or malformed browser preferences. */ }
  const reviewPreferences = createReviewPreferences(storedPreferences);
  const undoneReviews = new Set();
  const busyReviews = new Set();
  function resetReviewState() {
    state.turnDiffs.clear();
    state.activeReview = null;
    renderChanges();
  }
  function diffForTurn(turnId: string) {
    return state.turnDiffs.get(turnId) || null;
  }
  function recordTurnReview(turnId: string, raw: string, source = 'fileChange') {
    if (!turnId || !raw) return null;
    const existing = state.turnDiffs.get(turnId);
    if (source !== 'native' && existing?.source === 'native') return existing;
    const review: AgentData = parseUnifiedDiff(raw);
    if (!review.hasChanges) return null;
    review.turnId = turnId;
    review.raw = raw;
    review.source = source;
    state.turnDiffs.set(turnId, review);
    state.activeReview = review;
    renderChanges();
    return review;
  }
  function syncTurnReviewFromItems(turnId: string) {
    const items = state.activityItems.get(turnId),
      changes = items
        ? [...items.values()].flatMap((item) =>
            item?.type === 'fileChange' && Array.isArray(item.changes) ? item.changes : [],
          )
        : [],
      raw = unifiedDiffFromFileChanges(changes);
    if (raw) recordTurnReview(turnId, raw);
  }
  function saveReviewPreferences() {
    try { localStorage.setItem('codex-webui-review-preferences', JSON.stringify(reviewPreferences)); }
    catch { /* The current UI remains usable when browser storage is unavailable. */ }
  }
  function reviewLineHtml(line: AgentData | null) {
    if (!line) return '<div class="review-line empty"><span class="review-sign"></span><code></code></div>';
    return `<div class="review-line ${line.type}"><span class="review-sign">${line.type === 'add' ? '+' : line.type === 'delete' ? '−' : ' '}</span><code>${escapeHtml(line.text)}</code></div>`;
  }
  function renderReviewHunk(hunk: AgentData) {
    const split = reviewPreferences.mode === 'split';
    const rows = split ? splitDiffHunk({ lines: hunk.lines }) : hunk.lines;
    const section = document.createElement('div');
    section.className = 'review-hunk';
    section.innerHTML = `<div class="review-hunk-head">${escapeHtml(hunk.header)}</div><div class="${split ? 'review-split-lines' : 'review-lines'}"></div><button class="diff-more" type="button" data-i18n-ui>Show more diff lines</button>`;
    const lines = section.children[1];
    const more = section.querySelector<HTMLButtonElement>('.diff-more')!;
    let offset = 0;
    function appendRows() {
      const batch = rows.slice(offset, offset + 500);
      lines.insertAdjacentHTML('beforeend', batch.map((row: AgentData) => split
        ? `<div class="review-split-row"><div class="review-side old">${reviewLineHtml(row.left)}</div><div class="review-side new">${reviewLineHtml(row.right)}</div></div>`
        : reviewLineHtml(row)).join(''));
      offset += batch.length;
      more.hidden = offset >= rows.length;
    }
    more.onclick = appendRows;
    appendRows();
    return section;
  }
  function syncReviewControls(review: AgentData | null) {
    const has = !!review?.hasChanges,
      threadId = state.active?.id,
      turnId = review?.turnId;
    const key = JSON.stringify([threadId, turnId]);
    const busy = busyReviews.has(key),
      undone = undoneReviews.has(key),
      patch = $('#reviewPatch');
    $('#reviewMode').disabled = !has;
    $('#reviewWrap').disabled = !has;
    $('#reviewExpand').disabled = !has;
    $('#reviewMode').title =
      reviewPreferences.mode === 'unified' ? 'Switch to split diff' : 'Switch to unified diff';
    $('#reviewWrap').title = reviewPreferences.wrap ? 'Disable word wrap' : 'Enable word wrap';
    $('#reviewExpand').title = reviewPreferences.expanded ? 'Collapse all diffs' : 'Expand all diffs';
    patch.disabled = !has || !threadId || !turnId || busy;
    patch.title = undone ? 'Reapply changes' : 'Undo changes';
    patch.innerHTML = busy ? codexIcon('loaderCircle', 'review-loading') : codexIcon(undone ? 'redo' : 'undo');
  }
  function renderChanges() {
    const list = $('#changeList'),
      review = state.activeReview || [...state.turnDiffs.values()].at(-1) || null,
      reviewVisible = document.body.classList.contains('side-panel-open') && !$('#reviewPanelContent').hidden;
    document.body.classList.toggle(
      'review-split-open',
      reviewVisible && reviewPreferences.mode === 'split' && !!review?.hasChanges && innerWidth > 1200,
    );
    list.dataset.mode = reviewPreferences.mode;
    list.classList.toggle('wrap', reviewPreferences.wrap);
    const fileCount = review?.fileCount ?? state.changes.size;
    const changeCount = $('#changeCount');
    changeCount.hidden = fileCount === 0;
    changeCount.textContent = fileCount || '';
    if (review?.hasChanges) {
      $('#changeSummary').textContent = `${review.fileCount} changed file${review.fileCount === 1 ? '' : 's'}`;
      $('#reviewStats').innerHTML =
        `<span class="plus">+${review.linesAdded}</span><span class="minus">−${review.linesDeleted}</span>`;
      list.innerHTML = '';
      for (const file of review.files) {
        const section = document.createElement('section');
        section.className = 'review-file';
        section.dataset.path = file.path;
        section.innerHTML = `<button class="review-file-head" aria-expanded="${reviewPreferences.expanded}">${codexIcon('chevronDown', 'review-chevron')}<span class="review-file-name">${escapeHtml(shortPath(file.path))}</span><span class="review-file-stats"><span class="plus">+${file.linesAdded}</span><span class="minus">−${file.linesDeleted}</span></span></button><div class="review-hunks"${reviewPreferences.expanded ? '' : ' hidden'}></div>`;
        const body = section.querySelector<HTMLElement>('.review-hunks')!;
        function renderHunks() {
          if (body.childElementCount) return;
          for (const hunk of file.hunks) {
            body.append(renderReviewHunk(hunk));
          }
        }
        if (reviewPreferences.expanded) renderHunks();
        section.querySelector<HTMLElement>('.review-file-head')!.onclick = (e: Event) => {
          const open = (e.currentTarget as HTMLElement).getAttribute('aria-expanded') === 'true';
          (e.currentTarget as HTMLElement).setAttribute('aria-expanded', String(!open));
          body.hidden = open;
          if (!open) renderHunks();
        };
        list.append(section);
      }
      syncReviewControls(review);
      return;
    }
    $('#reviewStats').textContent = '';
    $('#changeSummary').textContent = state.changes.size
      ? `${state.changes.size} changed file${state.changes.size === 1 ? '' : 's'}`
      : 'No changes yet';
    list.innerHTML = '';
    for (const [path, ch] of state.changes) {
      const el = document.createElement('div');
      el.className = 'change-item';
      el.innerHTML = `<div class="change-path">${icons.file}<span>${escapeHtml(shortPath(path))}</span></div><div class="change-stats"><span class="plus">+${ch.additions || 0}</span> <span class="minus">−${ch.deletions || 0}</span></div>`;
      list.append(el);
    }
    if (!state.changes.size)
      list.innerHTML = '<div class="panel-empty">Changes made by Codex will appear here.</div>';
    syncReviewControls(null);
  }
  async function applyActiveReviewPatch() {
    const threadId = state.active?.id,
      turnId = state.activeReview?.turnId;
    if (!threadId || !turnId) return;
    const key = JSON.stringify([threadId, turnId]);
    if (busyReviews.has(key)) return;
    const action = undoneReviews.has(key) ? 'reapply' : 'undo';
    busyReviews.add(key);
    syncReviewControls(state.activeReview);
    try {
      const response = await fetch('/api/review/patch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ threadId, turnId, action }),
        }),
        result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Review patch failed');
      if (action === 'undo') undoneReviews.add(key);
      else undoneReviews.delete(key);
      if (state.active?.id === threadId) toast(action === 'undo' ? 'Changes reverted' : 'Changes reapplied');
    } catch (cause) {
      const error = toError(cause);
      if (state.active?.id === threadId) toast(error.message);
    } finally {
      busyReviews.delete(key);
      syncReviewControls(state.activeReview);
    }
  }
  const diffView = document.querySelector<HTMLSelectElement>('#settingsDiffView')!;
  function setDiffView(mode: 'unified' | 'split') {
    reviewPreferences.mode = mode;
    diffView.value = mode;
    saveReviewPreferences();
    renderChanges();
  }
  diffView.value = reviewPreferences.mode;
  diffView.onchange = () => setDiffView(diffView.value === 'split' ? 'split' : 'unified');
  $('#reviewMode').onclick = () => setDiffView(reviewPreferences.mode === 'unified' ? 'split' : 'unified');
  $('#reviewWrap').onclick = () => {
    reviewPreferences.wrap = !reviewPreferences.wrap;
    saveReviewPreferences();
    renderChanges();
  };
  $('#reviewExpand').onclick = () => {
    reviewPreferences.expanded = !reviewPreferences.expanded;
    saveReviewPreferences();
    renderChanges();
  };
  $('#reviewPatch').onclick = applyActiveReviewPatch;
  return {
    resetReviewState,
    recordTurnReview,
    diffForTurn,
    renderChanges,
    syncTurnReviewFromItems,
    reviewLineHtml,
  };
}
