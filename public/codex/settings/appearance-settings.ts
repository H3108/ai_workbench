const themes = new Set(['system', 'light', 'dark']);
const sizes = new Set(['standard', 'large', 'extra-large']);
const themeKey = 'codex-webui-theme';
const sizeKey = 'codex-webui-chat-text-size';

export function mountAppearanceSettings({ onThemeChange }: { onThemeChange: (dark: boolean) => void }) {
  const root = document.documentElement;
  const themeInput = document.querySelector<HTMLSelectElement>('#appearanceTheme')!;
  const sizeInput = document.querySelector<HTMLSelectElement>('#appearanceTextSize')!;
  const systemTheme = matchMedia('(prefers-color-scheme:dark)');
  let theme = localStorage.getItem(themeKey) ?? 'system';
  if (!theme || !themes.has(theme)) theme = 'system';
  let size = localStorage.getItem(sizeKey) ?? 'standard';
  if (!sizes.has(size)) size = 'standard';

  function applyTheme() {
    root.dataset.codexTheme = theme;
    onThemeChange(theme === 'dark' || (theme === 'system' && systemTheme.matches));
  }

  (themeInput as HTMLSelectElement).value = theme;
  sizeInput.value = size;
  root.dataset.codexTextSize = size;
  themeInput.onchange = () => {
    theme = themeInput.value;
    localStorage.setItem(themeKey, theme);
    applyTheme();
  };
  sizeInput.onchange = () => {
    localStorage.setItem(sizeKey, sizeInput.value);
    root.dataset.codexTextSize = sizeInput.value;
  };
  systemTheme.addEventListener('change', applyTheme);
  applyTheme();
}

export function terminalTheme(dark: boolean) {
  return dark
    ? { background: '#181818', foreground: '#f2f2f2', cursor: '#f2f2f2', selectionBackground: '#3b4a5a' }
    : { background: '#ffffff', foreground: '#0d0d0d', cursor: '#0d0d0d', selectionBackground: '#c8dcf4' };
}
