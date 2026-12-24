import type { Timer } from '../types';
import type { AgentData } from '../types';
import { state, $, t, escapeHtml, shortPath, toast } from '../core/runtime.ts';
import { normalizeBrowserUrl, browserSandboxFor } from './browser-panel.ts';
import { codexIcon } from '../core/codex-icons.ts';
import { localDownloadUrl } from '../conversation/rendering.ts';
import { createRuntimeView } from './runtime-view.ts';

export function createPanels({
  renderChanges,
  initializeTerminal,
  terminalStates,
  fitTerminal,
  renderSideTasks,
  setMobileSidebarOpen,
  refreshSchedules,
  rpc,
}: {
  renderChanges: (review?: AgentData) => void;
  initializeTerminal: (terminal: import('./terminal').TerminalState) => void;
  terminalStates: Record<'bottom' | 'side', import('./terminal').TerminalState>;
  fitTerminal: (terminal: import('./terminal').TerminalState) => void;
  renderSideTasks: () => void;
  setMobileSidebarOpen: (open: boolean) => void;
  refreshSchedules: () => void;
  rpc: import('../types').Rpc;
}) {
  let sidePanelReturnFocus: HTMLElement | null = null,
    summaryPanelReturnFocus: HTMLElement | null = null;
  const browserState = {
    history: [] as string[],
    index: -1,
    loadTimer: undefined as Timer | undefined,
    loadRequest: 0,
  };
  const runtimeView = createRuntimeView({ rpc });
  let plan: { threadId: string; turnId: string; steps: AgentData[]; explanation?: string; live: boolean } | undefined;

  function renderSummaryPlan() {
    const target = $('#summaryPlan');
    target.replaceChildren();
    if (!plan || plan.threadId !== state.active?.id || !plan.steps.length) {
      const empty = document.createElement('div');
      empty.className = 'summary-empty';
      empty.textContent = t('No plan steps');
      target.append(empty);
      return;
    }
    if (plan.explanation) {
      const explanation = document.createElement('p');
      explanation.className = 'summary-empty';
      explanation.textContent = plan.explanation;
      target.append(explanation);
    }
    const list = document.createElement('ol');
    list.className = 'summary-plan-steps';
    for (const step of plan.steps) {
      const row = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = step.step;
      const status = document.createElement('small');
      status.textContent = t(step.status === 'completed' ? 'Completed' :
        step.status === 'inProgress' ? 'In progress' : 'Pending');
      row.append(label, status);
      list.append(row);
    }
    target.append(list);
  }

  function updateSummaryPlan(p: AgentData, live = true) {
    if (!p.threadId || p.threadId !== state.active?.id || !p.turnId || !Array.isArray(p.plan)) return;
    if (!live && plan?.live && plan.threadId === p.threadId && plan.turnId === p.turnId) return;
    const next = {
      threadId: p.threadId, turnId: p.turnId, explanation: p.explanation, live,
      steps: p.plan.filter((step: AgentData) => typeof step?.step === 'string'),
    };
    if (JSON.stringify(plan) === JSON.stringify(next)) return;
    plan = next;
    renderSummaryPlan();
  }

  function allowSummaryPlanRestore() {
    if (plan) plan.live = false;
  }
  function clearSummaryPlan(threadId?: string, turnId?: string) {
    if (!threadId || plan?.threadId !== threadId || plan?.turnId !== turnId) {
      plan = undefined;
      renderSummaryPlan();
    }
  }
  function syncSummaryPanel() {
    runtimeView.sync();
    const workspace = state.projectless ? 'No project' : $('#projectName').textContent || 'Local workspace';
    $('#summaryWorkspace').textContent = workspace;
    $('#summaryBranch').textContent = state.projectless
      ? ''
      : state.active?.source === 'remote'
        ? 'Remote workspace'
        : 'Local workspace';
    const thread = state.active;
    const source = thread?.threadSource || thread?.source;
    const labels: Record<string, string> = {
      cli: 'Codex CLI', vscode: 'VS Code', exec: 'Codex exec', appServer: 'Codex App Server',
      local: 'Local workspace', remote: 'Remote workspace', cloud: 'Cloud',
    };
    $('#summarySource').textContent = typeof source === 'string'
      ? t(labels[source] ?? (source === 'unknown' ? 'Unknown source' : source))
      : source?.subAgent ? t('Subagent') : source?.custom || t(thread ? 'Unknown source' : 'No conversation selected');
    renderSummaryPlan();
    refreshSchedules();
  }
  function overlayPanelsEnabled() {
    return matchMedia('(max-width:1200px)').matches;
  }
  function setOverlayBackgroundInert(inert: boolean) {
    $('.topbar').inert = inert;
    $('#sidebar').inert = inert;
    const contentInert = inert || document.body.classList.contains('mobile-sidebar-open');
    $('.conversation-shell').inert = contentInert;
    $('.bottom-panel').inert = contentInert;
  }
  function focusPanel(panel: AgentData, closeButton: AgentData) {
    if (!overlayPanelsEnabled()) return;
    setOverlayBackgroundInert(true);
    panel.setAttribute('aria-modal', 'true');
    requestAnimationFrame(() => closeButton.focus());
  }
  function restorePanelFocus(panel: HTMLElement, target: HTMLElement | null, hadFocus: boolean) {
    panel.setAttribute('aria-modal', 'false');
    if (
      !document.body.classList.contains('side-panel-open') &&
      !document.body.classList.contains('summary-panel-open')
    )
      setOverlayBackgroundInert(false);
    if (hadFocus && target?.isConnected) target.focus({ preventScroll: true });
  }
  function syncOverlayPanelMode() {
    const overlay = overlayPanelsEnabled(),
      sideOpen = document.body.classList.contains('side-panel-open'),
      summaryOpen = document.body.classList.contains('summary-panel-open');
    setOverlayBackgroundInert(overlay && (sideOpen || summaryOpen));
    $('#sidePanel').setAttribute('aria-modal', String(overlay && sideOpen));
    $('#summaryPanel').setAttribute('aria-modal', String(overlay && summaryOpen));
    if (overlay) {
      const panel = summaryOpen ? $('#summaryPanel') : sideOpen ? $('#sidePanel') : null,
        close = summaryOpen ? $('#closeSummaryPanel') : sideOpen ? $('#closeSidePanel') : null;
      if (panel && close && !panel.contains(document.activeElement)) requestAnimationFrame(() => close.focus());
    }
    renderChanges();
  }
  function setBrowserStatus(text: string, tone = 'ready') {
    const status = $('#browserStatus');
    status.dataset.tone = tone;
    $('#browserStatusText').textContent = text;
  }
  function updateBrowserControls() {
    const current = browserState.history[browserState.index] || '';
    $('#browserBack').disabled = browserState.index <= 0;
    $('#browserForward').disabled =
      browserState.index < 0 || browserState.index >= browserState.history.length - 1;
    $('#browserRefresh').disabled = !current;
    for (const link of [$('#browserOpenExternal'), $('#browserNoticeExternal')]) {
      link.hidden = !current;
      if (current) link.href = current;
    }
  }
  function showBrowserNotice(title: string, description: string) {
    $('#browserNoticeTitle').textContent = title;
    $('#browserNoticeDescription').textContent = description;
    $('#browserNotice').hidden = false;
    $('#browserLoading').hidden = true;
    $('#browserFrameShell').setAttribute('aria-busy', 'false');
    setBrowserStatus(title, 'error');
  }
  function finishBrowserLoad(requestId: number) {
    if (requestId !== browserState.loadRequest) return;
    clearTimeout(browserState.loadTimer);
    $('#browserLoading').hidden = true;
    $('#browserNotice').hidden = true;
    $('#browserFrameShell').setAttribute('aria-busy', 'false');
    setBrowserStatus('Loaded. If the page is blank, the site may block embedding.', 'loaded');
  }
  function navigateBrowser(value: string, { push = true } = {}) {
    runtimeView.preview();
    const result = normalizeBrowserUrl(value);
    if (result.error) {
      showBrowserNotice('Invalid address', result.error);
      $('#browserUrl').setAttribute('aria-invalid', 'true');
      return false;
    }
    const url = result.url;
    if (!url) return false;
    $('#browserUrl').removeAttribute('aria-invalid');
    $('#browserUrl').value = url || '';
    if (push && browserState.history[browserState.index] !== url) {
      browserState.history = browserState.history.slice(0, browserState.index + 1);
      browserState.history.push(url);
      browserState.index = browserState.history.length - 1;
    }
    const requestId = ++browserState.loadRequest,
      frame = $('#browserFrame');
    clearTimeout(browserState.loadTimer);
    $('#browserEmpty').hidden = true;
    $('#browserNotice').hidden = true;
    $('#browserLoading').hidden = false;
    frame.hidden = false;
    frame.setAttribute('sandbox', browserSandboxFor(url, location.href));
    $('#browserFrameShell').setAttribute('aria-busy', 'true');
    setBrowserStatus('Loading page...', 'loading');
    updateBrowserControls();
    frame.onload = () => finishBrowserLoad(requestId);
    frame.onerror = () =>
      requestId === browserState.loadRequest &&
      showBrowserNotice(
        'Page could not be loaded',
        'The site did not complete the embedded request. Open it externally to continue.',
      );
    frame.src = url;
    browserState.loadTimer = setTimeout(() => {
      if (requestId === browserState.loadRequest)
        showBrowserNotice(
          'Page may have blocked embedding',
          'This site did not finish loading in the panel. It may block embedded browsers; you can open it externally instead.',
        );
    }, 10000);
    return true;
  }
  function moveBrowserHistory(delta: number) {
    const next = browserState.index + delta;
    if (next < 0 || next >= browserState.history.length) return;
    browserState.index = next;
    navigateBrowser(browserState.history[next], { push: false });
    updateBrowserControls();
  }
  function openBrowserPanel() {
    const tab = $('#utilityTab');
    tab.textContent = 'Browser';
    tab.dataset.sidePanelTab = 'browser';
    tab.hidden = false;
    setSidePanelOpen(true, false);
    setSidePanelView('browser', 'Browser');
    updateBrowserControls();
    if (browserState.index < 0 && !overlayPanelsEnabled()) requestAnimationFrame(() => $('#browserUrl').focus());
  }
  function setSidePanelView(view?: string, title?: string | null) {
    const launcher = view === 'launcher',
      review = view === 'review',
      files = view === 'files',
      browser = view === 'browser',
      terminal = view === 'terminal',
      sideTask = view === 'side-task';
    $('#sidePanelLauncher').hidden = !launcher;
    $('#reviewPanelContent').hidden = !review;
    $('#browserPanel').hidden = !browser;
    $('#sideTerminalPanel').hidden = !terminal;
    $('#sideTaskPanel').hidden = !sideTask;
    $('#filesPanel').hidden = !files;
    for (const tab of document.querySelectorAll<HTMLElement>('.side-panel-tab')) {
      const selected = tab.dataset.sidePanelTab === view;
      tab.classList.toggle('active', selected);
      tab.setAttribute('aria-selected', String(selected));
    }
    $('#newTab').hidden = false;
    if (files || browser || terminal || sideTask) $('#utilityTab').hidden = false;
    $('#sidePanelTitle').textContent =
      title || (launcher ? 'New tab' : review ? 'Review' : $('#utilityTab').textContent);
    renderChanges();
    if (files) renderSideFiles(true);
    if (browser) runtimeView.open('browser');
    if (terminal)
      requestAnimationFrame(() => {
        initializeTerminal(terminalStates.side);
        fitTerminal(terminalStates.side);
        terminalStates.side.term?.focus();
      });
    if (sideTask) renderSideTasks();
    if (overlayPanelsEnabled() && document.body.classList.contains('side-panel-open'))
      requestAnimationFrame(() => $('#closeSidePanel').focus());
  }
  function openReviewPanel(review: AgentData | null = null) {
    state.activeReview = review || [...state.turnDiffs.values()].at(-1) || state.activeReview;
    setSidePanelOpen(true, false);
    setSidePanelView('review', 'Review');
  }
  let sideFilesRoot: string | undefined;
  let sideFilesController: AbortController | undefined;
  function showFileTreeStatus(container: HTMLElement, message: string) {
    const status = document.createElement('div');
    status.className = 'files-tree-status';
    status.setAttribute('role', 'status');
    status.textContent = t(message);
    container.replaceChildren(status);
  }
  async function loadFileTreeLevel(container: HTMLElement, root: string, path: string, signal: AbortSignal, offset = 0) {
    if (!offset) showFileTreeStatus(container, 'Loading files…');
    try {
      const query = new URLSearchParams({ workspaceRoot: root, path, offset: String(offset) });
      const response = await fetch(`/api/folders?${query}`, { signal, cache: 'no-store' });
      if (!response.ok) throw new Error('Could not load files');
      const { folders, files = [], nextOffset } = await response.json();
      if (signal.aborted) return false;
      const entries = document.createDocumentFragment();
      for (const folder of folders) {
        const directory = document.createElement('details');
        const summary = document.createElement('summary');
        summary.className = 'files-tree-row';
        summary.innerHTML = `${codexIcon('chevronRight', 'files-tree-chevron')}${codexIcon('folderOpen')}<span>${escapeHtml(folder.name)}</span>`;
        const children = document.createElement('div');
        children.className = 'files-tree-children';
        directory.append(summary, children);
        directory.ontoggle = async () => {
          if (!directory.open || directory.dataset.loaded || signal.aborted) return;
          directory.dataset.loaded = 'true';
          if (!(await loadFileTreeLevel(children, root, folder.path, signal))) delete directory.dataset.loaded;
        };
        entries.append(directory);
      }
      for (const file of files) {
        const link = document.createElement('a');
        link.className = 'files-tree-row files-tree-file';
        link.href = localDownloadUrl(encodeURIComponent(file.path), root);
        link.download = file.name;
        link.innerHTML = `${codexIcon('file')}<span>${escapeHtml(file.name)}</span>`;
        entries.append(link);
      }
      if (offset) container.append(entries);
      else if (entries.childNodes.length) container.replaceChildren(entries);
      else showFileTreeStatus(container, 'This folder is empty');
      if (nextOffset != null) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'files-tree-row';
        more.textContent = t('Load more');
        more.onclick = async () => {
          more.disabled = true;
          if (await loadFileTreeLevel(container, root, path, signal, nextOffset)) more.remove();
          else more.disabled = false;
        };
        container.append(more);
      }
      return true;
    } catch {
      if (!signal.aborted) {
        if (offset) toast(t('Could not load more files. Try again.'));
        else showFileTreeStatus(container, 'Could not load files');
      }
      return false;
    }
  }
  function renderSideFiles(force = false) {
    if ($('#filesPanel').hidden || $('#sidePanel').hidden) return;
    const root = state.active
      ? state.active.projectless
        ? null
        : state.active.cwd
      : state.projectless
        ? null
        : state.workspaceContext?.cwd;
    if (!force && root === sideFilesRoot) return;
    sideFilesRoot = root;
    sideFilesController?.abort();
    const heading = $('#filesPanelRoot'),
      tree = $('#filesTree');
    heading.hidden = !root;
    heading.textContent = root ? shortPath(root) : '';
    heading.title = root || '';
    if (!root) {
      showFileTreeStatus(tree, 'No project folder for this chat');
      return;
    }
    sideFilesController = new AbortController();
    loadFileTreeLevel(tree, root, root, sideFilesController.signal);
  }
  function openUtilityPanel(kind: string) {
    if (kind === 'browser') {
      openBrowserPanel();
      return;
    }
    const title = { terminal: 'Terminal', 'side-task': 'Side tasks', files: 'Files' }[kind];
    if (!title) return;
    const tab = $('#utilityTab');
    tab.textContent = t(title);
    tab.dataset.sidePanelTab = kind;
    setSidePanelOpen(true, false);
    setSidePanelView(kind, t(title));
  }
  function setSidePanelOpen(open: boolean, reset = true) {
    const panel = $('#sidePanel'),
      trigger = $('#toggleSidePanel'),
      wasOpen = !panel.hidden;
    if (open) {
      setMobileSidebarOpen(false);
      setSummaryPanelOpen(false);
      if (!wasOpen) {
        sidePanelReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : trigger;
        panel.hidden = false;
        document.body.classList.add('side-panel-open');
        trigger.setAttribute('aria-pressed', 'true');
        trigger.setAttribute('aria-expanded', 'true');
      }
      if (reset) setSidePanelView('launcher', 'New tab');
      if (!wasOpen) focusPanel(panel, $('#closeSidePanel'));
    } else {
      const hadFocus = panel.contains(document.activeElement);
      panel.hidden = true;
      document.body.classList.remove('side-panel-open', 'review-split-open');
      trigger.setAttribute('aria-pressed', 'false');
      trigger.setAttribute('aria-expanded', 'false');
      restorePanelFocus(panel, sidePanelReturnFocus ?? trigger, hadFocus);
      sidePanelReturnFocus = null;
    }
  }
  function setSummaryPanelOpen(open: boolean) {
    const panel = $('#summaryPanel'),
      trigger = $('#toggleSummaryPanel');
    if (open) {
      setMobileSidebarOpen(false);
      setSidePanelOpen(false, false);
      summaryPanelReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : trigger;
      panel.hidden = false;
      document.body.classList.add('summary-panel-open');
      trigger.setAttribute('aria-pressed', 'true');
      trigger.setAttribute('aria-expanded', 'true');
      syncSummaryPanel();
      runtimeView.open('computer');
      focusPanel(panel, $('#closeSummaryPanel'));
    } else {
      const hadFocus = panel.contains(document.activeElement);
      panel.hidden = true;
      document.body.classList.remove('summary-panel-open');
      trigger.setAttribute('aria-pressed', 'false');
      trigger.setAttribute('aria-expanded', 'false');
      restorePanelFocus(panel, summaryPanelReturnFocus ?? trigger, hadFocus);
      summaryPanelReturnFocus = null;
    }
  }

  $('#newTab').onclick = () => setSidePanelView('launcher', 'New tab');
  $('#reviewTab').onclick = () => openReviewPanel(state.activeReview);
  $('#utilityTab').onclick = () =>
    setSidePanelView($('#utilityTab').dataset.sidePanelTab, $('#utilityTab').textContent);
  $('#openSidePanelTab').onclick = () => setSidePanelView('launcher', 'New tab');
  for (const action of document.querySelectorAll<HTMLElement>('[data-side-panel-action]'))
    action.onclick = () =>
      action.dataset.sidePanelAction === 'review'
        ? openReviewPanel()
        : openUtilityPanel(action.dataset.sidePanelAction!);
  $('#browserAddressForm').onsubmit = (event) => {
    event.preventDefault();
    navigateBrowser($('#browserUrl').value);
  };
  $('#browserBack').onclick = () => moveBrowserHistory(-1);
  $('#browserForward').onclick = () => moveBrowserHistory(1);
  $('#browserRefresh').onclick = () =>
    browserState.index >= 0 && navigateBrowser(browserState.history[browserState.index], { push: false });
  return {
    syncSummaryPanel,
    updateSummaryPlan,
    clearSummaryPlan,
    allowSummaryPlanRestore,
    renderSideFiles,
    openReviewPanel,
    setOverlayBackgroundInert,
    overlayPanelsEnabled,
    setSummaryPanelOpen,
    setSidePanelOpen,
    syncOverlayPanelMode,
    browserState,
    navigateBrowser,
    runtimeView,
  };
}
