import { currentComposerCwd, state, $, t } from '../core/runtime.ts';
import type { Terminal } from '@xterm/xterm';
import { terminalTheme } from '../settings/appearance-settings.ts';
import type { FitAddon } from '@xterm/addon-fit';
import { codexIcon } from '../core/codex-icons.ts';

export interface TerminalState {
  hostId: string;
  panelId: string;
  term: Terminal | null;
  fit: FitAddon | null;
  ws: WebSocket | null;
  cwd: string | null;
  resizeObserver: ResizeObserver | null;
  reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  loading?: Promise<void>;
  sizeSent?: string;
  reconnectDelay?: number;
  sessionId?: string;
  outputOffset?: number;
}

export function createTerminal({
  usesDarkTheme,
  openFolderPicker,
}: {
  usesDarkTheme: () => boolean;
  openFolderPicker: (event?: Event | string) => void;
}) {
  let bottomPanelLastView: string | null = null;
  const createTerminalState = (hostId: string, panelId: string): TerminalState => ({
    hostId,
    panelId,
    term: null,
    fit: null,
    ws: null,
    cwd: null,
    resizeObserver: null,
    reconnectTimer: undefined,
  });
  const terminalStates = {
    bottom: createTerminalState('terminalHost', 'bottomPanel'),
    side: createTerminalState('sideTerminalHost', 'sidePanel'),
  };
  function currentTerminalCwd() {
    return currentComposerCwd() || state.config.defaultCwd || '';
  }
  function terminalIsVisible(terminalState: TerminalState) {
    const host = $(`#${terminalState.hostId}`),
      panel = $(`#${terminalState.panelId}`);
    return host && panel && !host.closest('[hidden]');
  }
  function terminalStatus(terminal: TerminalState, status: string, message: string, retry = false) {
    const indicator = $(`#${terminal.hostId}Status`);
    indicator.dataset.state = status;
    indicator.querySelector('[role="status"]')!.textContent = message;
    const button = indicator.querySelector('button')!;
    button.hidden = !retry;
    button.onclick = retry ? () => initializeTerminal(terminal) : null;
  }
  function fitTerminal(terminalState: TerminalState) {
    const host = $(`#${terminalState.hostId}`);
    if (!terminalState.fit || !terminalIsVisible(terminalState) || host.clientWidth < 1 || host.clientHeight < 1)
      return;
    try {
      terminalState.fit.fit();
    } catch {}
  }
  function sendTerminalResize(terminalState: TerminalState) {
    const ws = terminalState.ws,
      term = terminalState.term;
    if (ws?.readyState !== WebSocket.OPEN || !term) return;
    const size = term.cols + 'x' + term.rows;
    if (terminalState.sizeSent === size) return;
    terminalState.sizeSent = size;
    ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
  }
  function syncTerminalWorkspace(cwd = currentTerminalCwd()) {
    for (const terminal of Object.values(terminalStates)) {
      if (terminal.cwd === null || terminal.cwd === cwd) continue;
      clearTimeout(terminal.reconnectTimer);
      const previous = terminal.ws;
      terminal.ws = null;
      terminal.cwd = null;
      if (previous?.readyState === WebSocket.OPEN) previous.send(JSON.stringify({ type: 'close' }));
      terminal.sessionId = undefined;
      terminal.outputOffset = 0;
      previous?.close();
      $(`#${terminal.hostId}`).dataset.connected = 'false';
      terminalStatus(terminal, 'connecting', 'Connecting terminal…');
      terminal.term?.reset();
      if (terminalIsVisible(terminal)) connectTerminal(terminal, cwd);
    }
  }
  function connectTerminal(terminal: TerminalState, cwd = currentTerminalCwd()) {
    if (terminal.ws && ([WebSocket.OPEN, WebSocket.CONNECTING] as number[]).includes(terminal.ws.readyState))
      return;
    clearTimeout(terminal.reconnectTimer);
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:',
      host = $(`#${terminal.hostId}`);
    terminal.sessionId ??= Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    const query = new URLSearchParams({ cwd, session: terminal.sessionId, since: String(terminal.outputOffset ?? 0) });
    const ws = new WebSocket(`${proto}//${location.host}/terminal?${query}`);
    terminal.ws = ws;
    terminal.sizeSent = undefined;
    terminal.cwd = cwd;
    ws.binaryType = 'arraybuffer';
    host.dataset.connected = 'false';
    terminalStatus(terminal, terminal.reconnectDelay && terminal.reconnectDelay > 1000 ? 'reconnecting' : 'connecting',
      terminal.reconnectDelay && terminal.reconnectDelay > 1000 ? 'Reconnecting terminal…' : 'Connecting terminal…');
    ws.onopen = () => {
      if (terminal.ws !== ws) return;
      host.dataset.connected = 'true';
      terminalStatus(terminal, 'connected', 'Terminal connected');
      terminal.reconnectDelay = 1000;
      requestAnimationFrame(() => {
        fitTerminal(terminal);
        sendTerminalResize(terminal);
        terminal.term?.focus();
      });
    };
    ws.onmessage = (event) => {
      if (terminal.ws !== ws) return;
      try {
        const data = JSON.parse(String(event.data));
        if (data.type === 'reset') {
          terminal.term?.reset();
          terminal.outputOffset = 0;
        } else if (data.type === 'output' && typeof data.text === 'string') {
          terminal.outputOffset = data.offset;
          terminal.term?.write(data.text);
        } else if (data.type === 'exit') terminal.term?.write(data.text);
      } catch {
        terminal.term?.write(event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : String(event.data));
      }
    };
    ws.onerror = () => ws.close();
    ws.onclose = (event) => {
      if (terminal.ws !== ws) return;
      host.dataset.connected = 'false';
      terminal.ws = null;
      if (event.reason === 'Terminal exited' || event.code === 1008) {
        terminal.sessionId = undefined;
        terminal.outputOffset = 0;
        terminal.reconnectDelay = 1000;
        terminalStatus(terminal, 'ended', event.reason === 'Terminal exited' ? 'Terminal session ended' : 'Terminal connection rejected', true);
        return;
      }
      if (event.code === 1013 && event.reason === 'Terminal session limit') {
        terminal.term?.writeln(
          '\r\n[' + t('Terminal session limit reached. Reconnect the terminal to try again.') + ']',
        );
        terminalStatus(terminal, 'limited', 'Terminal session limit reached', true);
        return;
      }
      terminalStatus(terminal, 'reconnecting', 'Reconnecting terminal…', true);
      if (terminalIsVisible(terminal)) {
        const delay = terminal.reconnectDelay ?? 1000;
        terminal.reconnectDelay = Math.min(delay * 2, 15000);
        terminal.reconnectTimer = setTimeout(() => {
          if (terminalIsVisible(terminal)) connectTerminal(terminal);
        }, delay);
      }
    };
  }
  function initializeTerminal(terminalState: TerminalState) {
    if (terminalState.term) {
      connectTerminal(terminalState);
      requestAnimationFrame(() => fitTerminal(terminalState));
      return;
    }
    if (terminalState.loading) return;
    terminalStatus(terminalState, 'connecting', 'Connecting terminal…');
    const css = '/vendor/xterm/xterm.css';
    if (!document.querySelector(`link[href="${css}"]`)) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = css;
      document.head.append(link);
    }
    terminalState.loading = Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')])
      .then(([{ Terminal }, { FitAddon }]) => {
        if (terminalIsVisible(terminalState)) mountTerminal(terminalState, Terminal, FitAddon);
      }).catch(error => {
        console.error('Could not load the terminal', error);
        terminalStatus(terminalState, 'failed', 'Terminal failed to load', true);
      }).finally(() => { terminalState.loading = undefined; });
  }
  function mountTerminal(terminalState: TerminalState, Terminal: typeof import('@xterm/xterm').Terminal,
    FitAddon: typeof import('@xterm/addon-fit').FitAddon) {
    const dark = usesDarkTheme(),
      host = $(`#${terminalState.hostId}`),
      term = new Terminal({
        cursorBlink: true,
        cursorStyle: 'block',
        fontFamily: 'ui-monospace, "SFMono-Regular", "SF Mono", Menlo, Consolas, monospace',
        fontSize: 12,
        lineHeight: 1.2,
        scrollback: 5000,
        theme: terminalTheme(dark),
      }),
      fit = new FitAddon();
    host.replaceChildren();
    term.loadAddon(fit);
    term.open(host);
    terminalState.term = term;
    terminalState.fit = fit;
    term.onData((data) => {
      const ws = terminalState.ws;
      if (ws?.readyState === WebSocket.OPEN) ws.send(new TextEncoder().encode(data));
    });
    term.onResize(() => sendTerminalResize(terminalState));
    terminalState.resizeObserver = new ResizeObserver(() =>
      requestAnimationFrame(() => fitTerminal(terminalState)),
    );
    terminalState.resizeObserver.observe(host);
    connectTerminal(terminalState);
    globalThis.__codexTerminals = terminalStates;
    if (terminalState === terminalStates.bottom) globalThis.__codexTerminal = { term, fit, state: terminalState };
  }
  function setBottomPanelView(kind = 'launcher') {
    const launcher = kind === 'launcher',
      terminal = kind === 'terminal',
      labels: Record<string, string[]> = {
        browser: ['Browser', 'globe', 'Open Browser from the right panel to keep it beside the chat.'],
        files: ['Files', 'folderOpen', 'Choose or switch the local project folder available to this WebUI.'],
      };
    $('#bottomPanelLauncher').hidden = !launcher;
    $('#terminalHost').hidden = !terminal;
    $('#terminalHostStatus').hidden = !terminal;
    $('#bottomPanelUtility').hidden = launcher || terminal;
    $('#bottomPanelTab').textContent = launcher
      ? 'New tab'
      : terminal
        ? 'Terminal'
        : labels[kind]?.[0] || 'New tab';
    if (launcher) return;
    bottomPanelLastView = kind;
    if (terminal) {
      initializeTerminal(terminalStates.bottom);
      requestAnimationFrame(() => {
        fitTerminal(terminalStates.bottom);
        terminalStates.bottom.term?.focus();
      });
      return;
    }
    const [title, icon, description] = labels[kind];
    $('#bottomPanelIcon').innerHTML = codexIcon(icon);
    $('#bottomPanelUtilityTitle').textContent = title;
    $('#bottomPanelDescription').textContent = description;
    const action = $('#bottomPanelAction');
    action.hidden = kind !== 'files';
    action.textContent = 'Choose project folder';
    action.onclick = kind === 'files' ? openFolderPicker : null;
  }
  function setBottomPanelOpen(open: boolean) {
    const panel = $('#bottomPanel'), trigger = $('#toggleBottomPanel');
    const hadFocus = panel.contains(document.activeElement);
    panel.hidden = !open;
    document.body.classList.toggle('bottom-panel-open', open);
    trigger.setAttribute('aria-pressed', String(open));
    trigger.setAttribute('aria-expanded', String(open));
    if (open) setBottomPanelView(bottomPanelLastView || 'launcher');
    else if (hadFocus) trigger.focus({ preventScroll: true });
  }
  return {
    syncTerminalWorkspace,
    setBottomPanelView,
    setBottomPanelOpen,
    terminalStates,
    fitTerminal,
    initializeTerminal,
  };
}
