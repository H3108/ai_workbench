import type { Thread, Turn, AgentData } from '../types';
import { createMessageStream } from './message-stream.ts';
import { renderAssistantMarkdown, agentMessageText, renderItemImages } from './rendering.ts';
import type { HistoryPage } from './history';
import { $, state, t, escapeHtml, toast } from '../core/runtime.ts';
import { createTurnWindow, DEFAULT_TURN_PAGE_SIZE } from '../core/ui-core';
import { turnStatus } from '../../../shared/task-lifecycle';
import { codexIcon } from '../core/codex-icons.ts';
import { summarizeActivity } from './activity-model.ts';
import { createActivity } from './activity.ts';
import { chatReferencePath, isChatContext } from '../../../shared/chat-reference';

export function createMessages({
  openThread,
  syncTurnReviewFromItems,
  renderChanges,
  reviewLineHtml,
}: {
  openThread: (id: string, thread?: Thread) => Promise<boolean | undefined>;
  syncTurnReviewFromItems: (id: string) => void;
  renderChanges: (review?: AgentData) => void;
  reviewLineHtml: (line: AgentData) => string;
}) {
  const {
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
  } = createActivity({
    ensureTurnTimeline,
    reviewLineHtml,
    imageCwd,
    syncWorkedForDivider,
    upsertItem,
    scrollBottom,
  });

  const messageStream = createMessageStream(renderAssistantMarkdown, scrollBottom);
  const renderedItems = new WeakMap<HTMLElement, string>();
  function ensureTurnTimeline(turnId: string, root = $('#conversation')) {
    let turn = state.turns.get(turnId);
    if (turn?.isConnected) return turn;
    turn = document.createElement('article');
    turn.className = 'turn assistant-turn native-turn-timeline';
    turn.dataset.turnId = turnId;
    turn.innerHTML =
      '<div class="assistant-body"><div class="turn-event-stream"></div></div><div class="worked-for-divider" data-worked-for-divider hidden><span>Worked</span><div></div></div><div class="turn-final-slot"></div>';
    root.append(turn);
    state.turns.set(turnId, turn);
    state.dividers.set(turnId, turn.querySelector<HTMLElement>('[data-worked-for-divider]')!);
    return turn;
  }
  function formatWorkedDuration(durationMs?: number | null) {
    if (durationMs == null || !Number.isFinite(durationMs) || durationMs < 1000) return null;
    const seconds = Math.max(1, Math.round(durationMs / 1000));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60),
      rest = seconds % 60;
    return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
  }
  function turnDurationMs(turn: AgentData = {}) {
    if (Number.isFinite(turn.durationMs)) return turn.durationMs;
    if (Number.isFinite(turn.startedAt) && Number.isFinite(turn.completedAt))
      return Math.max(0, (turn.completedAt - turn.startedAt) * 1000);
    if (Number.isFinite(turn.startedAtMs) && Number.isFinite(turn.completedAtMs))
      return Math.max(0, turn.completedAtMs - turn.startedAtMs);
    return undefined;
  }
  function syncWorkedForDivider(turnId: string, durationMs?: number | null) {
    const turn = state.turns.get(turnId),
      divider = state.dividers.get(turnId);
    if (!turn || !divider) return;
    if (Number.isFinite(durationMs)) turn.dataset.durationMs = String(durationMs);
    const hasActivity = Boolean(turn.querySelector<HTMLElement>('[data-agent-activity-group]')!),
      hasFinal = Boolean(turn.querySelector<HTMLElement>('[data-local-conversation-final-assistant]')!);
    divider.hidden = !(hasActivity && hasFinal);
    const duration = formatWorkedDuration(Number(turn.dataset.durationMs));
    divider.querySelector<HTMLElement>('span')!.textContent = duration ? `Worked for ${duration}` : 'Worked';
  }
  function orderChildren(parent: HTMLElement, nodes: Set<HTMLElement>, paired = false) {
    let cursor = parent.firstElementChild;
    for (const node of nodes) {
      while (cursor && !nodes.has(cursor as HTMLElement)) cursor = cursor?.nextElementSibling;
      if (cursor === node) cursor = cursor?.nextElementSibling;
      else if (cursor) cursor.before(...(paired ? [node, node.nextElementSibling!] : [node]));
    }
  }
  function reconcileTurnStream(turnId: string, stream: HTMLElement, events: Set<HTMLElement>) {
    const blocks = new Set<HTMLElement>(),
      groups = new Map<HTMLElement, Set<HTMLElement>>(),
      changed = new Set<HTMLElement>();
    let previous, group;
    for (const el of events) {
      if (el.parentElement === stream) {
        blocks.add(el);
        previous = null;
        continue;
      }
      const source = el.closest<HTMLElement>('[data-agent-activity-group]');
      if (!source || source.parentElement !== stream) continue;
      if (!group || source !== previous) {
        group = blocks.has(source) ? createActivityGroup(stream, el.dataset.itemId) : source;
        blocks.add(group);
        groups.set(group, new Set<HTMLElement>());
        previous = source;
      }
      if (group !== source) {
        group.querySelector<HTMLElement>('.activity-items')!.append(el, el.nextElementSibling!);
        changed.add(source);
        changed.add(group);
      }
      groups.get(group)!.add(el);
    }
    for (const [activity, rows] of groups)
      orderChildren(activity.querySelector<HTMLElement>('.activity-items')!, rows, true);
    for (const activity of changed) updateActivitySummary(activity);
    orderChildren(stream, blocks);
    if (stream.lastElementChild?.matches('[data-agent-activity-group]'))
      state.activities.set(turnId, stream.lastElementChild as HTMLElement);
  }
  function renderTurn(turn: Turn, root = $('#conversation')) {
    const stream = state.turns.get(turn.id)?.querySelector<HTMLElement>('.turn-event-stream')!;
    const events = stream ? new Set<HTMLElement>() : null;
    for (const [index, item] of (turn.items || []).entries()) {
      const steering = index > 0 || String(item.legacyId ?? item.id).startsWith('host-user-');
      const el = upsertItem(item, turn.id, root, false, steering);
      if (el) events?.add(el);
    }
    if (stream && events) reconcileTurnStream(turn.id, stream, events);
    renderTurnOutcome(turn, root);
    syncWorkedForDivider(turn.id, turnDurationMs(turn));
  }

  function renderHistory(thread: Thread, cursor: string | null, fetchPage: HistoryPage) {
    const root = $('#conversation');
    const turns = thread.turns ?? [];
    const initial = createTurnWindow(turns);
    function renderHistoricalTurn(turn: Turn, container: HTMLElement) {
      renderTurn(turn, container);
      const timeline = state.turns.get(turn.id);
      if (timeline && turnStatus(turn.status) !== 'running') timeline.dataset.historyTurn = '';
    }
    if (initial.hiddenCount || cursor) {
      let start = initial.start;
      const more = document.createElement('button');
      more.className = 'load-older';
      function updateLabel() {
        more.textContent = cursor ? t('Load earlier messages') : `Load earlier messages (${start})`;
      }
      updateLabel();
      more.onclick = async () => {
        if (more.disabled || state.active?.id !== thread.id) return;
        more.disabled = true;
        try {
          let older: Turn[];
          if (start) {
            const offset = Math.max(0, start - DEFAULT_TURN_PAGE_SIZE);
            older = turns.slice(offset, start);
            start = offset;
          } else if (cursor) {
            const page = await fetchPage(thread.id, cursor);
            if (!more.isConnected || state.active?.id !== thread.id) return;
            const seen = new Set(turns.map((turn) => turn.id));
            older = page.turns.filter((turn) => !seen.has(turn.id) && seen.add(turn.id));
            turns.unshift(...older);
            cursor = page.next;
          } else return;
          const anchor = more.nextElementSibling;
          const before = anchor?.getBoundingClientRect().top;
          const batch = document.createElement('div');
          more.after(batch);
          for (const turn of older) renderHistoricalTurn(turn, batch);
          batch.replaceWith(...batch.childNodes);
          if (start || cursor) updateLabel();
          else more.remove();
          if (anchor && before !== undefined) root.scrollTop += anchor.getBoundingClientRect().top - before;
        } catch {
          if (more.isConnected) toast(t('Could not load more messages. Try again.'));
        } finally {
          more.disabled = false;
        }
      };
      root.append(more);
    }
    for (const turn of initial.visible) renderHistoricalTurn(turn, root);
  }

  function showTurnNotice(turnId: string, text: string, kind: string, root = $('#conversation')) {
    const timeline = state.turns.get(turnId);
    let notice = timeline?.querySelector<HTMLElement>('.turn-request-notice')!;
    if (!text) {
      notice?.remove();
      return;
    }
    if (!notice) {
      notice = document.createElement('div');
      ensureTurnTimeline(turnId, root).append(notice);
    }
    notice.className = 'turn-request-notice';
    notice.dataset.kind = kind;
    notice.setAttribute('role', kind === 'retry' ? 'status' : 'alert');
    notice.textContent = text;
  }

  function renderTurnOutcome(turn: Turn, root: HTMLElement = $('#conversation')) {
    if (!turn?.id) return;
    if (turnStatus(turn.status) === 'failed') {
      const detail = turn.error?.message;
      showTurnNotice(
        turn.id,
        detail ? t('Model request failed. {reason}', { reason: detail }) : t('Model request failed'),
        'failure',
        root,
      );
    } else if (turnStatus(turn.status) === 'cancelled') {
      showTurnNotice(turn.id, t('Response interrupted. You can send the message again.'), 'interrupted', root);
    } else if (turn.status === 'completed') {
      showTurnNotice(turn.id, '', '', root);
    }
  }
  function textFromInput(content: AgentData[] = []) {
    return content
      .filter((x) => x.type === 'text' && !isChatContext(x))
      .map((x) => x.text)
      .join('\n');
  }
  function claimOptimisticUser(item: AgentData, root: HTMLElement) {
    if (String(item.id).startsWith('local-')) return null;
    const text = textFromInput(item.content),
      candidates = [...root.querySelectorAll<HTMLElement>('.user-turn[data-optimistic-user="true"]')];
    const el = candidates.find((node) => node.querySelector<HTMLElement>('.user-message')?.textContent === text);
    if (!el) return null;
    for (const [id, node] of state.items) if (node === el) state.items.delete(id);
    delete el.dataset.optimisticUser;
    state.items.set(item.id, el);
    return el;
  }
  function placeUserMessage(el: HTMLElement, turnId: string, root: HTMLElement, steering?: boolean) {
    const timeline = state.turns.get(turnId);
    const inStream =
      steering ??
      Boolean(
        root.querySelector(`.user-turn[data-user-turn-id="${CSS.escape(turnId)}"]`) ||
        timeline?.querySelector<HTMLElement>('.turn-event-stream > *, .turn-final-slot > *')!,
      );
    el.dataset.userTurnId = turnId;
    if (inStream) {
      ensureTurnTimeline(turnId, root).querySelector<HTMLElement>('.turn-event-stream')!.append(el);
    } else if (timeline?.isConnected) {
      root.insertBefore(el, timeline);
    } else {
      root.append(el);
    }
  }
  function agentMessageIdFamily(id: string) {
    const value = String(id || '');
    return /^item[-_]/.test(value) ? 'app' : /^(?:msg_|host-message-)/.test(value) ? 'rollout' : '';
  }
  function claimEquivalentAgentMessage(item: AgentData, turnId: string) {
    const family = agentMessageIdFamily(item.id);
    if (!family) return null;
    const text = agentMessageText(item, ''),
      commentary = item.phase === 'commentary';
    for (const [id, node] of state.items) {
      if (
        agentMessageIdFamily(id) === family ||
        node.closest<HTMLElement>('[data-turn-id]')?.dataset.turnId !== turnId
      )
        continue;
      const body = node.querySelector<HTMLElement>('.message-text')!,
        existingCommentary = node.dataset.localConversationCommentary !== undefined;
      if (existingCommentary === commentary && body?.dataset.raw === text) {
        state.items.set(item.id, node);
        return node;
      }
    }
    return null;
  }
  function placeAgentMessage(el: HTMLElement, item: AgentData, timeline: HTMLElement) {
    const commentary = item.phase === 'commentary',
      slot = timeline.querySelector<HTMLElement>(commentary ? '.turn-event-stream' : '.turn-final-slot')!;
    el.className = commentary ? 'assistant-response assistant-commentary' : 'assistant-response';
    if (commentary) {
      delete el.dataset.localConversationFinalAssistant;
      el.dataset.localConversationCommentary = '';
    } else {
      delete el.dataset.localConversationCommentary;
      el.dataset.localConversationFinalAssistant = '';
    }
    if (el.parentElement !== slot) slot.append(el);
  }
  function imageCwd(item: AgentData = {}) {
    return item.cwd || state.active?.cwd || state.config.defaultCwd || '.';
  }
  function sideTaskStatus(item: AgentData, threadId: string) {
    const agent = item.agentsStates?.[threadId];
    if (agent?.status) return agent.status;
    if (item.type === 'subAgentActivity') return item.kind === 'interrupted' ? 'interrupted' : 'running';
    return item.status === 'failed' ? 'errored' : item.status === 'completed' ? 'completed' : 'running';
  }
  function updateSideTasks(item: AgentData) {
    if (item.type === 'collabAgentToolCall') {
      for (const threadId of item.receiverThreadIds || []) {
        const previous = state.sideTasks.get(threadId) || {};
        state.sideTasks.set(threadId, {
          ...previous,
          threadId,
          prompt: item.prompt || previous.prompt || '',
          model: item.model || previous.model || '',
          reasoningEffort: item.reasoningEffort || previous.reasoningEffort || '',
          status: sideTaskStatus(item, threadId),
          message: item.agentsStates?.[threadId]?.message || previous.message || '',
        });
      }
    } else if (item.type === 'subAgentActivity') {
      const previous = state.sideTasks.get(item.agentThreadId) || {};
      state.sideTasks.set(item.agentThreadId, {
        ...previous,
        threadId: item.agentThreadId,
        agentPath: item.agentPath || previous.agentPath || '',
        status: sideTaskStatus(item, item.agentThreadId),
      });
    }
    renderSideTasks();
  }
  function renderSideTasks() {
    const list = $('#sideTaskList');
    if (!list) return;
    list.innerHTML = '';
    for (const task of state.sideTasks.values()) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'side-task-card';
      button.dataset.threadId = task.threadId;
      button.innerHTML = `${codexIcon('messageSquare')}<span class="side-task-copy"><strong>${escapeHtml(task.name || task.agentPath || task.model || t('Side task'))}</strong><small>${escapeHtml(task.message || task.prompt || '')}</small></span><span class="side-task-status ${escapeHtml(task.status || 'running')}">${escapeHtml(task.status || 'running')}</span>`;
      button.onclick = async () => {
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
        await openThread(task.threadId, {
          id: task.threadId,
          name: task.name || task.agentPath || task.model || t('Side task'),
          preview: task.prompt || task.message || '',
          cwd: state.active?.cwd || state.config.defaultCwd,
          source: 'local',
          sideTask: true,
        });
        if (button.isConnected) {
          button.disabled = false;
          button.removeAttribute('aria-busy');
        }
      };
      list.append(button);
    }
    if (!state.sideTasks.size)
      list.innerHTML = '<div class="side-task-empty">Side tasks started by this chat will appear here.</div>';
    const summary = $('#summarySideTasks');
    if (summary)
      summary.textContent = state.sideTasks.size
        ? `${state.sideTasks.size} side task${state.sideTasks.size === 1 ? '' : 's'}`
        : 'No side tasks';
  }
  function upsertItem(
    item: AgentData,
    turnId: string,
    root = $('#conversation'),
    live = true,
    steering?: boolean,
  ) {
    if (item.type === 'reasoning') {
      const previous = state.activityItems.get(turnId)?.get(String(item.id));
      item = {
        ...item,
        summary: joinActivityText(item.summary).trim() ? item.summary : previous?.summary,
        content: joinActivityText(item.content).trim() ? item.content : previous?.content,
      };
      if (!summarizeActivity(item).active && !activityOutput(item)) {
        const group = state.turns
          .get(turnId)
          ?.querySelector(`[data-item-id="${CSS.escape(String(item.id))}"]`)
          ?.closest<HTMLElement>('[data-agent-activity-group]');
        group?.remove();
        state.activityItems.get(turnId)?.delete(String(item.id));
        syncWorkedForDivider(turnId);
        return;
      }
    }
    root.querySelector<HTMLElement>('#emptyState')?.remove();
    let el: HTMLElement | null | undefined = state.items.get(item.id),
      row;
    if (item.type === 'userMessage' && item.legacyId) {
      const legacy = state.items.get(item.legacyId);
      if (legacy?.dataset.userTurnId === turnId) {
        if (el && el !== legacy) el.remove();
        state.items.delete(item.legacyId);
        state.items.set(item.id, legacy);
        el = legacy;
      }
    }
    if (!el && item.type === 'userMessage') {
      el = claimOptimisticUser(item, root);
      if (el) el.dataset.userTurnId = turnId;
    }
    if (!el && item.type === 'agentMessage') el = claimEquivalentAgentMessage(item, turnId);
    if (!el) {
      if (item.type === 'userMessage') {
        el = document.createElement('article');
        el.className = 'turn user-turn';
        if (String(item.id).startsWith('local-')) el.dataset.optimisticUser = 'true';
        el.innerHTML = '<div class="user-message"></div>';
        placeUserMessage(el, turnId, root, steering);
      } else if (item.type === 'agentMessage') {
        const timeline = ensureTurnTimeline(turnId, root);
        el = document.createElement('div');
        el.innerHTML = '<div class="message-text"></div>';
        placeAgentMessage(el, item, timeline);
      } else if (item.type === 'imageGeneration') {
        const timeline = ensureTurnTimeline(turnId, root);
        el = document.createElement('div');
        el.className = 'assistant-generated-image';
        timeline.querySelector<HTMLElement>('.turn-event-stream')!.append(el);
      } else if (
        [
          'commandExecution',
          'fileChange',
          'mcpToolCall',
          'dynamicToolCall',
          'collabAgentToolCall',
          'subAgentActivity',
          'webSearch',
          'reasoning',
          'plan',
          'imageView',
        ].includes(item.type)
      ) {
        const id = activityItemId(item);
        el = ensureActivity(turnId, root, id, item.type === 'imageView' || item.type === 'reasoning');
        row = addActivity(item, el, id);
      } else return;
      if (item.type === 'userMessage' || item.type === 'agentMessage' || item.type === 'imageGeneration')
        state.items.set(item.id, el);
    }
    const signature = el && !row ? JSON.stringify([item, imageCwd(item), steering]) : '';
    if (signature && el && !live && renderedItems.get(el) === signature) return el;
    if (signature && el) renderedItems.set(el, signature);
    if (item.type === 'userMessage') {
      if (steering !== undefined && steering !== (el.parentElement !== root))
        placeUserMessage(el, turnId, root, steering);
      const message = el.querySelector<HTMLElement>('.user-message')!;
      message.textContent = textFromInput(item.content);
      message.insertAdjacentHTML('beforeend', renderItemImages(item, { cwd: imageCwd(item) }));
      el.querySelector('.user-message-context')?.remove();
      const references: AgentData[] = (item.content || []).filter(
        (input: AgentData) => typeof input.name === 'string' &&
          (input.type === 'skill' || (input.type === 'mention' &&
            typeof input.path === 'string' &&
            (input.path.startsWith('plugin://') || input.path.startsWith(chatReferencePath)))),
      );
      if (references.length) {
        const list = document.createElement('div');
        list.className = 'user-message-context';
        list.setAttribute('aria-label', t('Attached context'));
        for (const reference of references) {
          const label = document.createElement('span');
          label.className = 'composer-context-chip';
          label.textContent = (reference.type === 'skill' ? '$' : '@') + reference.name;
          label.dataset.source = reference.type === 'skill' ? 'skill' :
            reference.path.startsWith(chatReferencePath) ? 'task' : 'plugin';
          list.append(label);
        }
        message.after(list);
      }
    }
    if (item.type === 'agentMessage') {
      const timeline = ensureTurnTimeline(turnId, root),
        body = el.querySelector<HTMLElement>('.message-text')!,
        text = agentMessageText(item, body.dataset.raw ?? ''),
        cwd = imageCwd(item);
      placeAgentMessage(el, item, timeline);
      messageStream.discard(body);
      body.dataset.raw = text;
      body.innerHTML =
        renderAssistantMarkdown(text, { cwd }) +
        renderItemImages(item, {
          cwd,
          className: 'message-image-grid structured-message-images',
          excludeText: text,
        });
      syncWorkedForDivider(turnId);
    }
    if (item.type === 'imageGeneration') {
      const html = renderItemImages(item, { cwd: imageCwd(item), className: 'generated-image-grid' });
      el.innerHTML =
        html ||
        `<div class="generated-image-pending ${item.status === 'inProgress' ? 'loading-shimmer' : ''}">${item.status === 'failed' ? 'Image generation failed' : 'Generating image'}</div>`;
    }
    if (item.type === 'fileChange') {
      for (const ch of item.changes || []) {
        const path = ch.path || ch.filePath || 'Changed file';
        state.changes.set(path, ch);
      }
      syncTurnReviewFromItems(turnId);
      renderChanges();
    }
    if (item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity') updateSideTasks(item);
    if (live) scrollBottom();
    return row || el;
  }
  let scrollPending = false;
  function scrollBottom() {
    if (scrollPending) return;
    scrollPending = true;
    requestAnimationFrame(() => {
      scrollPending = false;
      const conversation = $('#conversation');
      conversation.scrollTop = conversation.scrollHeight;
    });
  }
  function scrollOpenedThreadToBottom() {
    const root = $('#conversation'),
      apply = () => {
        root.scrollTop = root.scrollHeight;
      };
    requestAnimationFrame(() => {
      apply();
      requestAnimationFrame(apply);
    });
  }
  function onItemEvent(method: string, p: AgentData) {
    if (method === 'item/started') upsertItem({ ...p.item, status: 'inProgress' }, p.turnId);
    else if (method === 'item/completed') {
      const status = ['failed', 'declined', 'interrupted', 'cancelled', 'canceled'].includes(p.item?.status)
        ? p.item.status
        : 'completed';
      upsertItem({ ...p.item, status }, p.turnId);
    } else if (method === 'item/agentMessage/delta') {
      let el = state.items.get(p.itemId);
      if (!el) {
        upsertItem({ id: p.itemId, type: 'agentMessage', text: '' }, p.turnId);
        el = state.items.get(p.itemId);
      }
      if (!el) return;
      const body = el.querySelector<HTMLElement>('.message-text')!;
      messageStream.append(body, p.delta, imageCwd());
    } else if (method === 'item/reasoning/summaryPartAdded') upsertReasoningDelta(p, null);
    else if (method === 'item/reasoning/summaryTextDelta') upsertReasoningDelta(p, 'summary');
    else if (method === 'item/reasoning/textDelta') upsertReasoningDelta(p, 'content');
    else if (method === 'item/commandExecution/outputDelta') {
      const turn = state.turns.get(p.turnId),
        row = turn?.querySelector(`[data-item-id="${CSS.escape(p.itemId)}"]`),
        item = state.activityItems.get(p.turnId)?.get(String(p.itemId));
      if (item) item.aggregatedOutput = activityOutput(item) + (p.delta || '');
      if (row) {
        const target = row.nextElementSibling as HTMLElement;
        if (item && target?.querySelector('.command-shell-output pre')) renderCommandOutput(target, item, true);
        else if (target) {
          target.textContent = (target.textContent || '') + (p.delta || '');
          target.classList.remove('empty');
        }
      }
    } else if (method === 'item/commandExecution/terminalInteraction') applyTerminalInteraction(p);
    else if (method === 'item/fileChange/outputDelta') {
      const itemId = String(p.itemId),
        current = state.activityItems.get(p.turnId)?.get(itemId),
        item: AgentData =
          current?.type === 'fileChange'
            ? { ...current, status: 'inProgress' }
            : { id: itemId, type: 'fileChange', status: 'inProgress', changes: [] };
      item.aggregatedOutput = (item.aggregatedOutput || '') + (p.delta || '');
      upsertItem(item, p.turnId);
    } else if (method === 'item/fileChange/patchUpdated') {
      const itemId = String(p.itemId),
        current = state.activityItems.get(p.turnId)?.get(itemId),
        item: AgentData =
          current?.type === 'fileChange'
            ? { ...current, status: 'inProgress', changes: p.changes || [] }
            : { id: itemId, type: 'fileChange', status: 'inProgress', changes: p.changes || [] };
      upsertItem(item, p.turnId);
    }
  }
  return {
    onItemEvent,
    messageStream,
    renderSideTasks,
    renderTurn,
    renderHistory,
    scrollOpenedThreadToBottom,
    scrollBottom,
    showTurnNotice,
    renderTurnOutcome,
    upsertItem,
    imageCwd,
    syncWorkedForDivider,
    turnDurationMs,
    ensureTurnTimeline,
    upsertReasoningDelta,
    applyTerminalInteraction,
    updateActivitySummary,
    ensureActivity,
  };
}
