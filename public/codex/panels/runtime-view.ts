import { $, state, t } from '../core/runtime';
import type { Rpc } from '../types';
import { codexIcon } from '../core/codex-icons';

type Kind = 'browser' | 'computer';
type Frame = { image: string; description: string; at: number; metadata?: Record<string, unknown> };

export function createRuntimeView({ rpc }: { rpc: Rpc }) {
  let agentView = false;
  let viewedThread: string | undefined;
  const requests: Record<Kind, number> = { browser: 0, computer: 0 };
  const toggle = $('#browserAgentToggle');
  const browserImage = document.querySelector<HTMLImageElement>('#browserAgentImage')!;
  const computerImage = document.querySelector<HTMLImageElement>('#computerRuntimeImage')!;
  const browserMeta = $('#browserAgentMeta');
  const browserTabs = $('#browserAgentTabs');
  const computerMeta = $('#computerRuntimeMeta');
  const operationCards = new Map<number, HTMLElement>();
  let historyRequest = 0;
  const readyText = (kind: Kind) => state.config.agentRuntime?.[kind]
    ? t('Available for new conversations')
    : t(kind === 'browser' ? 'Agent browser runtime unavailable' : 'Computer Use needs a connected desktop runtime.');

  async function refresh(kind: Kind) {
    const threadId = state.active?.id;
    const image = kind === 'browser' ? browserImage : computerImage;
    const status = $(kind === 'browser' ? '#browserAgentStatus' : '#computerRuntimeStatus');
    const request = ++requests[kind];
    if (!threadId || !state.config.agentRuntime?.[kind]) {
      image.hidden = true;
      image.removeAttribute('src');
      status.textContent = readyText(kind);
      return;
    }
    try {
      const query = new URLSearchParams({ kind, threadId });
      const response = await fetch(`/api/runtime/frame?${query}`, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error();
      const { frame }: { frame: Frame | null } = await response.json();
      if (request !== requests[kind] || state.active?.id !== threadId) return;
      if (frame && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(frame.image)) {
        image.src = frame.image;
        image.hidden = false;
        status.textContent = frame.description.split('\n').slice(0, 2).join(' · ');
        renderMetadata(kind, frame.metadata);
      } else {
        image.hidden = true;
        image.removeAttribute('src');
        status.textContent = readyText(kind);
      }
    } catch {
      if (request !== requests[kind] || state.active?.id !== threadId) return;
      status.textContent = t('Could not load runtime view');
    }
  }

  function renderMetadata(kind: Kind, metadata: unknown) {
    if (!metadata || typeof metadata !== 'object') return;
    const value = metadata as Record<string, unknown>;
    if (kind === 'browser') {
      browserMeta.textContent = [value.title, value.url].filter(item => typeof item === 'string' && item).join(' · ');
      const list = browserTabs.querySelector('ul')!;
      list.replaceChildren();
      const tabs = Array.isArray(value.tabs) ? value.tabs : [];
      for (const item of tabs) {
        if (!item || typeof item !== 'object') continue;
        const tab = item as Record<string, unknown>;
        const row = document.createElement('li');
        row.textContent = `${tab.active === true ? '● ' : ''}${String(tab.index ?? '')} · ${String(tab.url ?? '')}`;
        list.append(row);
      }
      browserTabs.hidden = !tabs.length;
    } else {
      const windows = Array.isArray(value.windows) ? value.windows : [];
      computerMeta.textContent = `${value.width || '?'} × ${value.height || '?'}${windows.length ? ` · ${windows.length} windows` : ''}`;
      computerMeta.title = windows.join('\n');
    }
  }

  function syncMode() {
    toggle.hidden = !state.config.agentRuntime?.browser;
    toggle.textContent = t(agentView ? 'Preview browser' : 'Agent browser');
    toggle.setAttribute('aria-pressed', String(agentView));
    $('#browserAgentView').hidden = !agentView;
    $('#browserFrameShell').hidden = agentView;
    document.querySelector<HTMLElement>('.browser-toolbar')!.hidden = agentView;
    $('#browserNotice').classList.toggle('runtime-preview-hidden', agentView);
  }

  function operationLabel(action: unknown) {
    const labels: Record<string, string> = {
      navigate: 'Go to URL', observe: 'View page', click: 'Click', type: 'Type text', key: 'Press key',
      scroll: 'Scroll', back: 'Go back', forward: 'Go forward', reload: 'Refresh page', tabs: 'List tabs',
      select_tab: 'Select tab', close: 'Close browser',
    };
    return t(labels[String(action)] || 'Runtime operation');
  }

  function statusLabel(status: unknown) {
    const labels: Record<string, string> = {
      running: 'Running', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled', declined: 'Declined',
    };
    return t(labels[String(status)] || 'Runtime operation');
  }

  function noteOperation(params: Record<string, unknown>) {
    const threadId = params.threadId;
    if (state.active?.id !== threadId || typeof params.requestId !== 'number') return;
    const requestId = params.requestId;
    let card = operationCards.get(requestId);
    if (!card) {
      $('#emptyState')?.remove();
      card = document.createElement('article');
      card.className = 'runtime-operation-card';
      card.dataset.runtimeRequestId = String(requestId);
      operationCards.set(requestId, card);
      $('#conversation').append(card);
    }
    const status = String(params.status || 'running');
    card.replaceChildren();
    const head = document.createElement('div');
    head.className = 'runtime-operation-head';
    head.innerHTML = codexIcon(params.kind === 'computer' ? 'monitor' : 'globe');
    const title = document.createElement('strong');
    title.textContent = t(params.kind === 'computer' ? 'Computer operation' : 'Browser operation');
    const stateText = document.createElement('span');
    stateText.className = 'runtime-operation-state';
    stateText.dataset.status = status;
    stateText.textContent = statusLabel(status);
    head.append(title, stateText);
    const body = document.createElement('p');
    body.textContent = `${operationLabel(params.action)}${typeof params.description === 'string' ? ` · ${params.description.split('\n')[0]}` : ''}`;
    if (params.metadata) renderMetadata(params.kind === 'computer' ? 'computer' : 'browser', params.metadata);
    const actions = document.createElement('div');
    actions.className = 'runtime-operation-actions';
    if (status === 'running') {
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'thread-action-button';
      cancel.textContent = t('Stop operation');
      cancel.onclick = async () => {
        cancel.disabled = true;
        try { await rpc('host/runtime/cancel', { requestId, threadId }); }
        catch { cancel.disabled = false; }
      };
      actions.append(cancel);
    } else if (status === 'failed' || status === 'cancelled' || status === 'declined') {
      const reconnect = document.createElement('button');
      reconnect.type = 'button';
      reconnect.className = 'thread-action-button';
      reconnect.textContent = t('Reconnect runtime');
      reconnect.onclick = async () => {
        reconnect.disabled = true;
        try { await rpc('host/runtime/reconnect', { threadId, kind: params.kind }); await refresh(params.kind === 'computer' ? 'computer' : 'browser'); }
        catch { reconnect.disabled = false; }
      };
      actions.append(reconnect);
    }
    card.append(head, body, actions);
    if (typeof params.description === 'string') {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = t('View operation details');
      const content = document.createElement('pre');
      content.textContent = params.description.slice(0, 6000);
      details.append(summary, content);
      card.append(details);
    }
    if (params.at) {
      const time = document.createElement('time');
      time.className = 'runtime-operation-time';
      time.dateTime = new Date(Number(params.at)).toISOString();
      time.textContent = new Date(Number(params.at)).toLocaleString();
      card.append(time);
    }
    card.scrollIntoView({ block: 'nearest' });
    if (status === 'completed' && params.hasFrame === true) {
      void refresh(params.kind === 'computer' ? 'computer' : 'browser');
      void loadCardFrame(card, params.kind === 'computer' ? 'computer' : 'browser');
    }
  }

  async function loadCardFrame(card: HTMLElement, kind: Kind) {
    if (card.querySelector('.runtime-operation-image') || !state.active?.id) return;
    try {
      const query = new URLSearchParams({ kind, threadId: state.active.id });
      const response = await fetch(`/api/runtime/frame?${query}`, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      if (!response.ok) return;
      const { frame }: { frame: Frame | null } = await response.json();
      if (!frame || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(frame.image)) return;
      const image = document.createElement('img');
      image.className = 'runtime-operation-image';
      image.alt = t(kind === 'computer' ? 'Desktop screenshot' : 'Browser screenshot');
      image.src = frame.image;
      card.insertBefore(image, card.querySelector('.runtime-operation-actions'));
    } catch { /* The timeline remains usable when a frame expires. */ }
  }

  function sync() {
    const changed = viewedThread !== state.active?.id;
    if (changed) {
      viewedThread = state.active?.id;
      operationCards.clear();
      const request = ++historyRequest;
      for (const image of [browserImage, computerImage]) {
        image.hidden = true;
        image.removeAttribute('src');
      }
      if (state.active?.id) {
        void fetch(`/api/runtime/history?threadId=${encodeURIComponent(state.active.id)}`, {
          cache: 'no-store', signal: AbortSignal.timeout(8000),
        }).then(response => response.ok ? response.json() : null).then(data => {
          if (request !== historyRequest || state.active?.id !== viewedThread || !Array.isArray(data?.operations)) return;
          for (const operation of data.operations) if (operation && typeof operation === 'object') noteOperation(operation);
        }).catch(() => {});
      }
    }
    syncMode();
    if (changed) {
      if (agentView) void refresh('browser');
      if (!$('#summaryPanel').hidden) void refresh('computer');
    }
  }

  toggle.onclick = () => { agentView = !agentView; syncMode(); if (agentView) void refresh('browser'); };
  $('#computerRuntimeRefresh').onclick = () => void refresh('computer');
  $('#computerRuntimeReconnect').onclick = async () => {
    const threadId = state.active?.id;
    if (!threadId) return;
    const button = $('#computerRuntimeReconnect') as HTMLButtonElement;
    button.disabled = true;
    try { await rpc('host/runtime/reconnect', { threadId, kind: 'computer' }); await refresh('computer'); }
    finally { button.disabled = false; }
  };
  return {
    sync,
    open(kind: Kind) { sync(); if (kind === 'computer' || agentView) void refresh(kind); },
    preview() { agentView = false; syncMode(); },
    updated(threadId: unknown, kind: unknown) {
      if (state.active?.id !== threadId) return;
      if (kind === 'browser') {
        agentView = true;
        syncMode();
        void refresh('browser');
      } else if (kind === 'computer' && !$('#summaryPanel').hidden) void refresh('computer');
    },
    status(params: Record<string, unknown>) { noteOperation(params); },
  };
}
