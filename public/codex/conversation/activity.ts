import type { AgentData } from '../types';
import { state, icons, escapeHtml, shortPath } from '../core/runtime.ts';
import { unifiedDiffFromFileChanges, parseUnifiedDiff } from '../panels/review-model.ts';
import { summarizeActivity } from './activity-model.ts';
import { codexIcon } from '../core/codex-icons.ts';
import { renderItemImages, renderAssistantMarkdown } from './rendering.ts';

export function createActivity({
  ensureTurnTimeline,
  reviewLineHtml,
  imageCwd,
  syncWorkedForDivider,
  upsertItem,
  scrollBottom,
}: {
  ensureTurnTimeline: (turnId: string, root: HTMLElement) => HTMLElement;
  reviewLineHtml: (line: AgentData) => string;
  imageCwd: (item?: AgentData) => string;
  syncWorkedForDivider: (turnId: string, duration?: number | null) => void;
  upsertItem: (item: AgentData, turnId: string) => void;
  scrollBottom: () => void;
}) {
  function activityGroupExpansionKey(activity: HTMLElement) {
    const threadId = state.active?.id,
      turnId = activity.closest<HTMLElement>('[data-turn-id]')?.dataset.turnId,
      anchor = activity.dataset.activityGroupAnchor;
    return threadId && turnId && anchor ? `codex-webui-activity-group:${threadId}:${turnId}:${anchor}` : null;
  }
  function savedActivityGroupExpansion(activity: HTMLElement) {
    const key = activityGroupExpansionKey(activity),
      saved = key && localStorage.getItem(key);
    return saved === 'open' ? true : saved === 'closed' ? false : null;
  }
  function setActivityGroupOpen(activity: HTMLElement, open: boolean, persist = false) {
    const button = activity.querySelector<HTMLElement>('.activity-summary')!,
      items = activity.querySelector<HTMLElement>('.activity-items')!;
    button.classList.toggle('open', open);
    button.setAttribute('aria-expanded', String(open));
    items.classList.toggle('open', open);
    if (persist && !activity.classList.contains('single')) {
      const key = activityGroupExpansionKey(activity);
      if (key) localStorage.setItem(key, open ? 'open' : 'closed');
    }
  }
  function createActivityGroup(stream: HTMLElement, itemId: string | undefined, standalone = false) {
    const activity = document.createElement('div');
    activity.className = 'activity-group active';
    activity.dataset.agentActivityGroup = '';
    activity.dataset.activityGroupAnchor = String(itemId || 'activity');
    if (standalone) activity.dataset.standalone = 'true';
    activity.innerHTML = `<button type="button" class="activity-summary open" aria-expanded="true"><span class="activity-summary-icon" aria-hidden="true"></span><span class="activity-summary-copy loading-shimmer">Working</span>${icons.chevron}</button><div class="activity-items open"></div>`;
    activity.querySelector<HTMLElement>('.activity-summary')!.onclick = () =>
      setActivityGroupOpen(
        activity,
        !activity.querySelector<HTMLElement>('.activity-summary')!.classList.contains('open'),
        true,
      );
    stream.append(activity);
    return activity;
  }
  function ensureActivity(turnId: string, root: HTMLElement, itemId: string | undefined, standalone = false) {
    const turn = ensureTurnTimeline(turnId, root),
      stream = turn.querySelector<HTMLElement>('.turn-event-stream')!,
      existing = itemId
        ? turn
            .querySelector(`[data-item-id="${CSS.escape(String(itemId))}"]`)
            ?.closest<HTMLElement>('[data-agent-activity-group]')
        : null;
    if (existing) return existing;
    let activity = standalone ? null : state.activities.get(turnId);
    if (
      !activity?.isConnected ||
      activity.parentElement !== stream ||
      stream.lastElementChild !== activity ||
      activity.dataset.standalone === 'true'
    ) {
      activity = createActivityGroup(stream, itemId, standalone);
      state.activities.set(turnId, activity);
    }
    if (!state.activityItems.has(turnId)) state.activityItems.set(turnId, new Map());
    return activity;
  }
  function joinActivityText(value: unknown) {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.filter((part: string) => typeof part === 'string').join('\n');
    return '';
  }
  function activityOutput(item: AgentData) {
    if (item.type === 'reasoning')
      return joinActivityText(item.summary).trim() || joinActivityText(item.content).trim();
    const output = item.aggregatedOutput ?? item.output?.aggregatedOutput ?? item.output;
    if (typeof output === 'string') return output;
    if (Array.isArray(output)) return output.join('\n');
    return joinActivityText(item.content) || (item.result ? JSON.stringify(item.result, null, 2) : '');
  }
  function commandText(item: AgentData) {
    return (
      item.command ||
      (item.commandActions || [])
        .map((action: AgentData) => action?.command)
        .filter(Boolean)
        .join('\n') ||
      ''
    );
  }
  function commandExitCode(item: AgentData) {
    return item.exitCode ?? item.output?.exitCode;
  }
  function commandFooter(item: AgentData, data: AgentData) {
    if (data.active) return { label: '', icon: '' };
    if (item.executionStatus === 'interrupted' || item.status === 'interrupted' || item.status === 'cancelled')
      return { label: 'Stopped', icon: '' };
    const exitCode = commandExitCode(item);
    if (data.tone === 'error') return { label: exitCode == null ? 'Failed' : `Exit code ${exitCode}`, icon: '' };
    return { label: 'Success', icon: icons.check };
  }
  function renderCommandShell(out: HTMLElement, item: AgentData, data: AgentData) {
    if (out.dataset.outputKind !== 'command') {
      out.dataset.outputKind = 'command';
      out.className = 'activity-output command-shell-wrap';
      out.innerHTML =
        '<div class="command-shell"><div class="command-shell-body"><div class="command-shell-command"><span aria-hidden="true">$</span><code></code></div><button type="button" class="command-output-toggle" data-i18n-ui hidden aria-expanded="false"></button><div class="command-shell-output"><pre></pre></div></div><div class="command-shell-footer"></div></div>';
    }
    const footer = commandFooter(item, data);
    out.querySelector<HTMLElement>('.command-shell-command code')!.textContent = commandText(item);
    renderCommandOutput(out, item, data.active);
    out.querySelector<HTMLElement>('.command-shell-footer')!.innerHTML =
      `${footer.icon}<span>${footer.label}</span>`;
  }
  function renderCommandOutput(out: HTMLElement, item: AgentData, active: boolean) {
    const pre = out.querySelector<HTMLElement>('.command-shell-output pre');
    const toggle = out.querySelector<HTMLButtonElement>('.command-output-toggle');
    if (!pre || !toggle) return;
    const output = activityOutput(item);
    const limit = 16_384;
    const large = output.length > limit;
    const expanded = large && toggle.getAttribute('aria-expanded') === 'true';
    toggle.hidden = !large;
    toggle.setAttribute('aria-expanded', String(expanded));
    const label = expanded ? 'Show recent output' : 'Show full output';
    if (toggle.dataset.label !== label) {
      toggle.dataset.label = label;
      toggle.textContent = label;
    }
    toggle.onclick = () => {
      toggle.setAttribute('aria-expanded', String(!expanded));
      renderCommandOutput(out, item, active);
    };
    const visible = large && !expanded ? output.slice(-limit) : output;
    const text = visible || (active ? '' : 'No output');
    if (pre.textContent !== text) pre.textContent = text;
    pre.classList.toggle('empty', !output);
  }
  function inlineFileChangeDiff(change: AgentData) {
    const raw = unifiedDiffFromFileChanges([change]),
      review = parseUnifiedDiff(raw);
    if (!review.hasChanges) {
      const diff = change.diff || change.unified_diff || '';
      return diff ? `<pre>${escapeHtml(diff)}</pre>` : '';
    }
    return `<div class="file-change-inline-diff">${review.files.flatMap((file) => file.hunks.map((hunk) => `<div class="file-change-inline-hunk"><div class="review-hunk-head">${escapeHtml(hunk.header)}</div><div class="review-lines">${hunk.lines.map(reviewLineHtml).join('')}</div></div>`)).join('')}</div>`;
  }
  function renderFileChangeOutput(out: HTMLElement, item: AgentData, data: AgentData) {
    out.dataset.outputKind = 'file-change';
    out.className = 'activity-output file-change-output';
    const changes = item.changes || [],
      legacy = activityOutput(item);
    if (!changes.length) {
      out.innerHTML = `<div class="file-change-progress ${data.active ? 'loading-shimmer' : ''}">${escapeHtml(legacy || (data.active ? 'Waiting for patch details…' : 'No patch details'))}</div>`;
      return;
    }
    out.innerHTML = changes
      .map((change: AgentData) => {
        const path = change.path || change.filePath || 'Changed file',
          kind = typeof change.kind === 'string' ? change.kind : change.kind?.type || 'update';
        return `<section class="file-change-output-item"><div class="file-change-output-head">${codexIcon('fileDiff')}<span>${escapeHtml(shortPath(path))}</span><small>${escapeHtml(kind)}</small></div>${inlineFileChangeDiff(change)}</section>`;
      })
      .join('');
  }
  function isExplorationActivity(item: AgentData, data: AgentData = summarizeActivity(item)) {
    return item.type === 'commandExecution' && ['read', 'search', 'list'].includes(data.category ?? '');
  }
  function renderActivityOutput(out: HTMLElement, item: AgentData, data: AgentData) {
    if (item.type === 'imageView') {
      out.dataset.outputKind = 'image';
      out.className = 'activity-output activity-image-output';
      out.innerHTML =
        renderItemImages(item, { cwd: imageCwd(item), className: 'activity-image-grid' }) ||
        '<div class="message-image-unavailable" data-i18n-ui>Image unavailable</div>';
      return;
    }
    if (item.type === 'commandExecution' && data.category === 'command') {
      renderCommandShell(out, item, data);
      return;
    }
    if (item.type === 'fileChange') {
      renderFileChangeOutput(out, item, data);
      return;
    }
    if (item.type === 'reasoning') {
      const text = activityOutput(item);
      out.dataset.outputKind = 'reasoning';
      out.className = 'activity-output reasoning-output message-text';
      out.innerHTML = text ? renderAssistantMarkdown(text, { cwd: imageCwd(item) }) : '';
      return;
    }
    out.dataset.outputKind = 'plain';
    out.className = 'activity-output';
    out.textContent = isExplorationActivity(item, data) ? '' : activityOutput(item) || '';
  }
  function activityItemExpansionKey(row: HTMLElement) {
    const threadId = state.active?.id,
      turnId = row.closest<HTMLElement>('[data-turn-id]')?.dataset.turnId,
      itemId = row.dataset.itemId;
    return threadId && turnId && itemId ? `codex-webui-activity-item:${threadId}:${turnId}:${itemId}` : null;
  }
  function savedActivityItemExpansion(row: HTMLElement) {
    const key = activityItemExpansionKey(row),
      saved = key && localStorage.getItem(key);
    return saved === 'open' ? true : saved === 'closed' ? false : null;
  }
  function setActivityExpanded(row: HTMLElement, expanded: boolean, persist = false) {
    row.classList.toggle('expanded', expanded);
    row.setAttribute('aria-expanded', String(expanded));
    if (persist) {
      const key = activityItemExpansionKey(row);
      if (key) localStorage.setItem(key, expanded ? 'open' : 'closed');
    }
  }
  function motionIcon(name: string) {
    return `<span class="activity-motion" data-animation="${name}"></span>`;
  }
  const motionRequests = new WeakMap<HTMLElement, object>();
  async function mountMotion(row: HTMLElement, name: string) {
    const holder = row.querySelector<HTMLElement>('.activity-motion')!;
    if (!holder) return;
    const request = {};
    motionRequests.set(row, request);
    state.motion.get(row)?.destroy();
    try {
      const [{ default: lottie }, animationData] = await Promise.all([
        import('lottie-web/build/player/lottie_light.js'),
        fetch(`/assets/codex-motion/${name}.json`).then((r) => r.json()),
      ]);
      if (!holder.isConnected || motionRequests.get(row) !== request) return;
      const animation = lottie.loadAnimation({
        container: holder,
        renderer: 'svg',
        loop: true,
        autoplay: true,
        animationData,
        rendererSettings: { preserveAspectRatio: 'xMidYMid meet' },
      });
      state.motion.set(row, animation);
    } catch {
      if (holder.isConnected && motionRequests.get(row) === request) holder.innerHTML = codexIcon('loaderCircle', 'motion-fallback');
    }
  }
  function activityIconName(item: AgentData, data: AgentData = summarizeActivity(item)) {
    if (item.type === 'reasoning') return null;
    if (data.category === 'command') return 'terminalSquare';
    if (data.tone === 'error') return 'triangleAlert';
    if (item.type === 'fileChange') return 'fileDiff';
    if (data.category === 'image') return 'image';
    if (data.category === 'read') return 'file';
    if (data.category === 'search' || item.type === 'webSearch') return 'search';
    if (data.category === 'list') return 'list';
    return 'wrench';
  }
  function stopMotion(row: HTMLElement, tone: string) {
    motionRequests.delete(row);
    const animation = state.motion.get(row);
    animation?.destroy();
    state.motion.delete(row);
    const holder = row.querySelector<HTMLElement>('.activity-motion')!,
      turnId = row.closest<HTMLElement>('[data-turn-id]')?.dataset.turnId,
      item = state.activityItems.get(turnId ?? '')?.get(row.dataset.itemId ?? ''),
      data = item ? summarizeActivity(item) : { tone };
    if (!holder) return;
    const icon = activityIconName(item || {}, data);
    holder.innerHTML = icon ? codexIcon(icon) : '';
  }
  function activityItemId(item: AgentData) {
    return String(item.id || item.callId || item.requestId || `${item.type}-${Date.now()}`);
  }
  function joinActivityParts(parts: string[]) {
    return parts.length < 2 ? parts[0] || 'Worked' : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
  }
  function completedActivitySummary(items: AgentData[]) {
    const summaries = items.map((item: AgentData) => ({ item, data: summarizeActivity(item) })),
      commands = summaries.filter(
        ({ item, data }) => item.type === 'commandExecution' && data.category === 'command',
      ).length,
      explored = summaries.some(
        ({ data }) => ['read', 'search', 'list'].includes(data.category ?? '') && data.tone !== 'error',
      ),
      edits = summaries
        .filter(({ item, data }) => item.type === 'fileChange' && data.tone !== 'error')
        .reduce((count: number, { item }) => count + Math.max(1, item.changes?.length || 0), 0),
      web = summaries.some(({ item, data }) => item.type === 'webSearch' && data.tone !== 'error'),
      images = summaries.some(({ data }) => data.category === 'image' && data.tone !== 'error'),
      failed = summaries.some(({ data }) => data.tone === 'error'),
      parts: string[] = [],
      add = (leading: string, following: string) => parts.push(parts.length ? following : leading);
    if (edits) add(edits === 1 ? 'Edited a file' : 'Edited files', edits === 1 ? 'edited a file' : 'edited files');
    if (explored) add('Read files', 'read files');
    if (commands)
      add(commands === 1 ? 'Ran a command' : 'Ran commands', commands === 1 ? 'ran a command' : 'ran commands');
    if (web) add('Searched the web', 'searched the web');
    if (images) add('Viewed images', 'viewed images');
    if (!parts.length && failed) return 'Activity failed';
    return joinActivityParts(parts);
  }
  function completedActivityPrimaryItem(items: AgentData[]) {
    const summaries = items.map((item: AgentData) => ({ item, data: summarizeActivity(item) })),
      find = (predicate: (entry: (typeof summaries)[number]) => boolean) => summaries.find(predicate)?.item;
    return (
      find(({ item, data }) => item.type === 'fileChange' && data.tone !== 'error') ||
      find(({ data }) => ['read', 'search', 'list'].includes(data.category ?? '') && data.tone !== 'error') ||
      find(({ data }) => data.category === 'command' && data.tone !== 'error') ||
      find(({ item, data }) => item.type === 'webSearch' && data.tone !== 'error') ||
      find(({ data }) => data.category === 'image' && data.tone !== 'error') ||
      items.find((item: AgentData) => summarizeActivity(item).tone === 'error') ||
      items[0]
    );
  }
  function setActivitySummaryIcon(activity: HTMLElement, item: AgentData) {
    const holder = activity.querySelector<HTMLElement>('.activity-summary-icon')!,
      icon = item && activityIconName(item);
    if (holder) {
      holder.hidden = !icon;
      holder.innerHTML = icon ? codexIcon(icon) : '';
    }
  }
  function commandRowSummary(item: AgentData, data: AgentData, expanded: boolean) {
    if (data.active) return escapeHtml(data.label);
    const interrupted =
        item.executionStatus === 'interrupted' || item.status === 'interrupted' || item.status === 'cancelled',
      command = commandText(item);
    const label = interrupted ? 'Stopped command' : data.label;
    if (expanded || !command) return escapeHtml(label);
    const prefix = interrupted ? 'Stopped' : data.tone === 'error' ? label : 'Ran';
    return `<span>${escapeHtml(prefix)}</span> <span class="activity-detail">${escapeHtml(command)}</span>`;
  }
  function updateCommandRowSummary(
    row: HTMLElement,
    item: AgentData,
    data: AgentData,
    expanded = row.classList.contains('expanded'),
  ) {
    const summary = row.querySelector<HTMLElement>('.activity-name')!;
    if (summary) summary.innerHTML = commandRowSummary(item, data, expanded);
  }
  function updateActivitySummary(activity: HTMLElement) {
    const turn = activity.closest<HTMLElement>('[data-turn-id]')!,
      turnId = turn?.dataset.turnId,
      allItems = state.activityItems.get(turnId ?? ''),
      rows = [...activity.querySelectorAll<HTMLElement>('.activity-item')],
      items = rows
        .map((row) => allItems?.get(row.dataset.itemId ?? ''))
        .filter((item): item is AgentData => Boolean(item)),
      summary = activity.querySelector<HTMLElement>('.activity-summary-copy')!;
    if (!turnId || !turn || !summary) return;
    activity.classList.toggle('single', items.length === 1);
    const activeItem =
        items.findLast?.((item) => summarizeActivity(item).active) ||
        [...items].reverse().find((item) => summarizeActivity(item).active),
      savedOpen = savedActivityGroupExpansion(activity);
    if (activeItem) {
      const data = summarizeActivity(activeItem);
      setActivitySummaryIcon(activity, activeItem);
      summary.textContent = data.label;
      summary.classList.add('loading-shimmer');
      activity.classList.add('active');
      setActivityGroupOpen(activity, items.length === 1 || (savedOpen ?? true));
    } else {
      setActivitySummaryIcon(activity, completedActivityPrimaryItem(items));
      summary.textContent = completedActivitySummary(items);
      summary.classList.remove('loading-shimmer');
      activity.classList.remove('active');
      setActivityGroupOpen(activity, items.length === 1 || (savedOpen ?? false));
    }
    syncWorkedForDivider(turnId);
  }
  const renderedActivity = new WeakMap<HTMLElement, string>();
  function addActivity(item: AgentData, activity: HTMLElement, id = activityItemId(item)) {
    const data: AgentData = summarizeActivity(item),
      turn = activity.closest<HTMLElement>('[data-turn-id]')!,
      turnId = turn.dataset.turnId!,
      items = state.activityItems.get(turnId ?? '') || new Map(),
      box = activity.querySelector<HTMLElement>('.activity-items')!;
    items.set(id, item);
    state.activityItems.set(turnId, items);
    let row = box.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(id)}"]`);
    const signature = JSON.stringify(item);
    if (row && renderedActivity.get(row) === signature) return row;
    if (!row) {
      row = document.createElement('div');
      row.className = 'activity-item entering';
      row.dataset.itemId = id;
      box.append(row);
      const out = document.createElement('div');
      out.className = 'activity-output';
      box.append(out);
    }
    renderedActivity.set(row, signature);
    const imageView = item.type === 'imageView',
      reasoning = item.type === 'reasoning',
      command = item.type === 'commandExecution' && data.category === 'command',
      fileChange = item.type === 'fileChange',
      wasActive = row.dataset.activityWasActive === 'true',
      savedExpanded = savedActivityItemExpansion(row),
      existingExpanded = row.dataset.expansionInitialized ? row.classList.contains('expanded') : imageView,
      expanded = reasoning
        ? data.active
          ? true
          : wasActive
            ? false
            : (savedExpanded ?? existingExpanded)
        : (savedExpanded ?? existingExpanded);
    row.dataset.expansionInitialized = 'true';
    row.dataset.activityWasActive = String(data.active);
    row.className = `activity-item ${command ? 'command-activity ' : ''}${reasoning ? 'reasoning-activity ' : ''}${imageView ? 'image-activity ' : ''}${fileChange ? 'file-change-activity ' : ''}${data.active ? 'active' : 'settled'} ${data.tone}`;
    if (command) {
      state.motion.get(row)?.destroy();
      state.motion.delete(row);
      row.innerHTML = `<span class="activity-command-icon" aria-hidden="true">${codexIcon('terminalSquare')}</span><div class="activity-copy"><div class="activity-name ${data.active ? 'loading-shimmer' : ''}">${commandRowSummary(item, data, expanded)}</div></div><span class="activity-command-chevron">${icons.chevron}</span>`;
    } else if (reasoning) {
      state.motion.get(row)?.destroy();
      state.motion.delete(row);
      row.innerHTML = `<div class="activity-copy"><div class="activity-name ${data.active ? 'loading-shimmer' : ''}">${escapeHtml(data.label)}</div></div><span class="activity-reasoning-chevron">${icons.chevron}</span>`;
    } else {
      const detail = shortPath(data.detail || '');
      row.innerHTML = `${motionIcon(data.animation)}<div class="activity-copy"><div class="activity-name ${data.active ? 'loading-shimmer' : ''}"><span class="activity-label">${escapeHtml(data.label)}</span>${detail ? ` <span class="activity-detail">${escapeHtml(detail)}</span>` : ''}</div></div><span class="activity-result">${fileChange ? icons.chevron : ''}</span>`;
    }
    const out = row.nextElementSibling as HTMLElement;
    renderActivityOutput(out, item, data);
    const reasoningOutput = reasoning && !!activityOutput(item),
      expandable =
        imageView ||
        command ||
        fileChange ||
        (reasoning && !data.active && reasoningOutput) ||
        (!reasoning && !isExplorationActivity(item, data) && !!activityOutput(item));
    if (reasoning && data.active && reasoningOutput) {
      row.removeAttribute('role');
      row.removeAttribute('aria-expanded');
      row.tabIndex = -1;
      row.classList.add('expanded');
    } else if (expandable) {
      row.setAttribute('role', 'button');
      row.tabIndex = 0;
      setActivityExpanded(row, expanded);
    } else {
      row.removeAttribute('role');
      row.removeAttribute('aria-expanded');
      row.tabIndex = -1;
      row.classList.remove('expanded');
    }
    row.onclick = expandable
      ? () => {
          const next = !row.classList.contains('expanded');
          setActivityExpanded(row, next, true);
          if (command) updateCommandRowSummary(row, item, data, next);
        }
      : null;
    row.onkeydown = expandable
      ? (event: KeyboardEvent) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            row.click();
          }
        }
      : null;
    if (!command && !reasoning) {
      if (data.active) mountMotion(row, data.animation);
      else stopMotion(row, data.tone);
    }
    updateActivitySummary(activity);
    return row;
  }
  function applyTerminalInteraction(p: AgentData) {
    const itemId = String(p.itemId),
      current = state.activityItems.get(p.turnId)?.get(itemId);
    if (current?.type !== 'commandExecution') return;
    let buffer = current.terminalInputBuffer || '',
      commands = [];
    for (const char of String(p.stdin || '')) {
      if (char === '\r' || char === '\n') {
        const command = buffer.trim();
        if (command) commands.push(command);
        buffer = '';
        continue;
      }
      if (char === '\u0003') {
        buffer = '';
        continue;
      }
      if (char === '\b' || char === '\u007f') {
        buffer = buffer.slice(0, -1);
        continue;
      }
      buffer += char;
    }
    const actions = [
      ...(current.commandActions || []),
      ...commands.map((command) => ({ type: 'unknown', command })),
    ];
    upsertItem(
      { ...current, status: 'inProgress', terminalInputBuffer: buffer, commandActions: actions },
      p.turnId,
    );
  }
  function upsertReasoningDelta(p: AgentData, field: string | null) {
    const itemId = String(p.itemId),
      items = state.activityItems.get(p.turnId),
      current = items?.get(itemId),
      item: AgentData =
        current?.type === 'reasoning'
          ? { ...current, status: 'inProgress' }
          : { id: itemId, type: 'reasoning', status: 'inProgress', summary: [], content: [] };
    if (field) {
      const index = field === 'summary' ? (p.summaryIndex ?? 0) : (p.contentIndex ?? 0),
        parts = Array.isArray(item[field]) ? [...item[field]] : [];
      while (parts.length <= index) parts.push('');
      parts[index] = (parts[index] || '') + (p.delta || '');
      item[field] = parts;
    }
    upsertItem(item, p.turnId);
    scrollBottom();
  }
  return {
    upsertReasoningDelta,
    applyTerminalInteraction,
    updateActivitySummary,
    ensureActivity,
    createActivityGroup,
    joinActivityText,
    activityOutput,
    renderCommandOutput,
    activityItemId,
    addActivity,
  };
}
