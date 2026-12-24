declare module '*/app.bundle.js';
declare module 'lottie-web/build/player/lottie_light.js' {
  export { default } from 'lottie-web';
}
declare var __renderAssistantMarkdown: typeof import('./codex/conversation/rendering').renderAssistantMarkdown;
declare var __codexWebuiI18n: ReturnType<typeof import('./common/i18n').createI18n>;
declare var __codexWebuiDomI18n: ReturnType<typeof import('./common/i18n').createDomI18n>;
declare var __codexWebuiDebug: Record<string, unknown>;
declare var __codexInitialConfig: Promise<import('../shared/contracts').WorkspaceConfig | null> | undefined;
declare var __codexTerminals: Record<string, import('./codex/panels/terminal').TerminalState>;
declare var __codexTerminal: {
  term: import('@xterm/xterm').Terminal;
  fit: import('@xterm/addon-fit').FitAddon;
  state: import('./codex/panels/terminal').TerminalState;
};
declare var DOMPurify: typeof import('dompurify').default;
