import { codexTestUrl, launchOptions } from './browser-runtime.mjs';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';

const browser = await chromium.launch(launchOptions());
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark', locale: 'en-US' });
const errors = [];
page.on('pageerror', error => errors.push(error.message));

const vimFile = '/tmp/codex-webui-terminal-' + randomUUID() + '.txt';
const windowsShell = (process.env.CODEX_WEBUI_TEST_PLATFORM || process.platform) === 'win32';
await page.goto(codexTestUrl(), { waitUntil: 'networkidle' });
await page.fill('#prompt', '检查输入框横线与终端键盘支持');

const composer = await page.evaluate(() => ({
  value: document.querySelector('#prompt')?.value,
  borderTop: getComputedStyle(document.querySelector('.composer-dock')).borderTop,
}));

await page.click('#toggleBottomPanel');
await page.click('[data-bottom-panel-action="terminal"]');
await page.waitForSelector('#terminalHost .xterm', { timeout: 10_000 });
await page.locator('#terminalHost .xterm-helper-textarea').focus();
await page.waitForFunction(()=>document.querySelector('#terminalHost')?.dataset.connected==='true');
await page.keyboard.type(windowsShell
  ? "Write-Host -NoNewline ANSI_RED -ForegroundColor Red; Write-Host ' ANSI_GREEN' -ForegroundColor Green"
  : "printf '\\033[31mANSI_RED\\033[0m \\033[32mANSI_GREEN\\033[0m\\n'");
await page.keyboard.press('Enter');
await page.waitForFunction(() => {
  const term = globalThis.__codexTerminal?.term;
  return term && [...Array(term.buffer.active.length)].some((_, index) => term.buffer.active.getLine(index)?.translateToString(true).includes('ANSI_RED ANSI_GREEN'));
});

const ansi = await page.evaluate(() => {
  const row = [...document.querySelectorAll('#terminalHost .xterm-rows > div')].find(node => node.textContent?.includes('ANSI_RED ANSI_GREEN'));
  const spans = [...(row?.querySelectorAll('span') || [])];
  const red = spans.find(node => node.textContent?.includes('ANSI_RED'));
  const green = spans.find(node => node.textContent?.includes('ANSI_GREEN'));
  return {
    red: red ? getComputedStyle(red).color : null,
    green: green ? getComputedStyle(green).color : null,
    text: row?.textContent || '',
  };
});

if (windowsShell) {
  await page.keyboard.type('echo KEYBOARD_WINDOX');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('WS_OK');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => {
    const buffer = globalThis.__codexTerminal?.term.buffer.active;
    return buffer && Array.from({ length: buffer.length }, (_, index) => buffer.getLine(index)?.translateToString(true).trim()).includes('KEYBOARD_WINDOWS_OK');
  });
  await browser.close();
  if (!ansi.red || !ansi.green || ansi.red === ansi.green || errors.length) process.exitCode = 1;
  process.exit(process.exitCode || 0);
}

await page.keyboard.type(`vim -Nu NONE -i NONE -n ${vimFile}`);
await page.keyboard.press('Enter');
await page.waitForFunction(() => globalThis.__codexTerminal.term.buffer.active.type === 'alternate');
await page.keyboard.press('i');
await page.keyboard.type('value=10');
await page.keyboard.press('Enter');
await page.keyboard.type('second');
await page.keyboard.press('Enter');
await page.keyboard.type('third');
await page.keyboard.press('Escape');
await page.keyboard.type('gg0');
await page.keyboard.press('ArrowDown');
await page.keyboard.press('ArrowUp');
await page.keyboard.press('Control+x');
await page.keyboard.press('A');
await page.keyboard.type(' CTRL_C_OK');
// Vim flushes pending input on Ctrl+C. Wait for the remote editor to leave insert mode.
await page.waitForFunction(() => document.querySelector('#terminalHost .xterm-rows')?.textContent?.includes('value=9 CTRL_C_OK'));
await page.keyboard.press('Control+c');
await page.waitForFunction(() => !document.querySelector('#terminalHost .xterm-rows')?.textContent?.includes('-- INSERT --'));
await page.keyboard.type(':wq');
await page.keyboard.press('Enter');
await page.waitForFunction(() => globalThis.__codexTerminal.term.buffer.active.type === 'normal');

await page.keyboard.type(`printf 'VIM_FILE='; cat ${vimFile}; rm -f -- ${vimFile}`);
await page.keyboard.press('Enter');
await page.waitForFunction(() => {
  const term = globalThis.__codexTerminal?.term;
  return term && [...Array(term.buffer.active.length)].some((_, index) => term.buffer.active.getLine(index)?.translateToString(true).includes('VIM_FILE=value=9 CTRL_C_OK'));
}, null, { timeout: 10_000 });

const terminal = await page.evaluate(() => ({
  title: document.querySelector('#bottomPanelTab')?.textContent?.trim(),
  xterm: Boolean(document.querySelector('#terminalHost .xterm')),
  rows: document.querySelector('#terminalHost .xterm-rows')?.textContent || '',
  connected: document.querySelector('#terminalHost')?.dataset.connected,
}));

console.log(JSON.stringify({ composer, ansi, terminal, errors }, null, 2));
await page.screenshot({ path: '.artifacts/terminal-open.png' });
await browser.close();

if (composer.value !== '检查输入框横线与终端键盘支持') process.exit(1);
if (composer.borderTop !== '0px none rgb(242, 242, 242)' && !composer.borderTop.startsWith('0px')) process.exit(1);
if (!terminal.xterm || terminal.title !== 'Terminal' || terminal.connected !== 'true') process.exit(1);
if (!ansi.text.includes('ANSI_RED') || !ansi.text.includes('ANSI_GREEN') || ansi.red === ansi.green) process.exit(1);
if (!terminal.rows.includes('VIM_FILE=value=9 CTRL_C_OK') || errors.length) process.exit(1);
