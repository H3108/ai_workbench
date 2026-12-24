import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, expect } from 'playwright/test';
import { launchOptions, artifacts } from './browser-runtime.mjs';
import { withDesktopFixture } from './desktop-fixture.mjs';

const phase = Bun.argv.includes('--before') ? 'before' : 'after';
const folder = join(artifacts, 'ui-quality', phase);
await mkdir(folder, { recursive: true });
const workbench = [['home', '/'], ['setup', '/setup'], ['diagnostics', '/diagnostics'], ['accounts', '/accounts'], ['tasks', '/tasks'], ['automation', '/automation'], ['monitoring', '/monitoring']];
const settings = ['general-settings', 'appearance', 'agent', 'keyboard-shortcuts', 'plugins-settings', 'skills-settings', 'browser-use', 'connections', 'code-review', 'git-settings', 'hooks-settings', 'worktrees', 'data-controls'];
const sizes = [[1920, 1080], [1440, 900], [1280, 800], [1024, 768], [768, 1024], [430, 860], [390, 844], [375, 740], [320, 640], [320, 300], [1152, 720], [960, 600]];
const records = [], errors = [];

async function inspect(page, surface, theme, width, height) {
  await page.setViewportSize({ width, height });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.waitForTimeout(180);
  const info = await page.evaluate(() => {
    const snapshot = { viewport: innerWidth, scrollWidth: document.documentElement.scrollWidth, clipped: [], small: [] };
    const dialog = document.querySelector('dialog[open]');
    const root = dialog || document.querySelector('[data-page]:not([hidden])') || document.body;
    const visible = node => {
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility !== 'hidden' && !node.closest('[inert]');
    };
    for (const node of root.querySelectorAll('button, a[href], input:not([type=hidden]), select, textarea, summary, h1, h2, .settings-row, .service-value')) {
      if (!visible(node)) continue;
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      const label = node.id || node.getAttribute('aria-label') || node.textContent.trim().slice(0, 45) || node.tagName;
      if (rect.left < -1 || rect.right > innerWidth + 1) {
        let scrollContainer = false;
        for (let parent = node.parentElement; parent && parent !== root; parent = parent.parentElement) {
          if (/auto|scroll/.test(getComputedStyle(parent).overflowX) && parent.scrollWidth > parent.clientWidth) { scrollContainer = true; break; }
        }
        if (!scrollContainer) snapshot.clipped.push({ label, left: Math.round(rect.left), right: Math.round(rect.right) });
      }
      if (node.scrollWidth > node.clientWidth + 2 && style.overflowX === 'visible' && node.matches('button, select, h1, h2, .settings-row, .service-value')) snapshot.clipped.push({ label, width: node.clientWidth, content: node.scrollWidth });
      if (node.matches('button:not(:disabled), a[href], summary') && node.tabIndex >= 0 && rect.height < 32 && !node.closest('.message-text') && !node.matches('.settings-search-clear')) snapshot.small.push({ label, height: Math.round(rect.height) });
    }
    return snapshot;
  });
  records.push({ surface, theme, width, height, ...info });
  if ((width === 320 && height === 640) || (width === 1440 && theme === 'light')) await page.screenshot({ path: join(folder, `${surface}-${theme}-${width}.png`), animations: 'disabled', fullPage: false });
}

await withDesktopFixture(false, async ({ origin }) => {
  const browser = await chromium.launch(launchOptions());
  try {
    for (const theme of ['light', 'dark']) {
      const page = await browser.newPage({ colorScheme: theme, locale: 'zh-CN', viewport: { width: 1440, height: 900 } });
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(() => { if (window === window.top) localStorage.setItem('codex-webui-locale', 'zh-CN'); });
      for (const [name, path] of workbench) {
        await page.goto(origin + path);
        await expect(page.locator(`[data-page="${name}"]`)).toBeVisible();
        if (name === 'setup') await page.locator('[data-action="show-custom-api"]').click();
        if (name === 'monitoring') await expect(page.locator('[data-health]')).toBeVisible();
        for (const [width, height] of sizes) await inspect(page, 'workbench-' + name, theme, width, height);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(origin + '/codex');
      await expect(page.locator('#statusDot')).toHaveClass(/connected/);
      for (const [width, height] of sizes) await inspect(page, 'codex-chat', theme, width, height);
      for (const [width, height] of [[1440, 900], [320, 640], [320, 300]]) {
        await page.setViewportSize({ width, height });
        for (const [trigger, popup, name] of [
          ['#modelButton', '#modelMenu', 'model-menu'],
          ['#modeButton', '#permissionMenu', 'permission-menu'],
          ['#composerProjectButton', '#composerProjectMenu', 'project-menu'],
        ]) {
          await page.locator(trigger).click();
          await expect(page.locator(popup)).toBeVisible();
          await inspect(page, name, theme, width, height);
          await page.keyboard.press('Escape');
          await expect(page.locator(popup)).toBeHidden();
        }
        await page.locator('#composerProjectButton').click();
        await page.locator('#composerAddProject').click();
        await expect(page.locator('#projectCreateDialog')).toBeVisible();
        await inspect(page, 'project-dialog', theme, width, height);
        await page.keyboard.press('Escape');
        await expect(page.locator('#projectCreateDialog')).toBeHidden();
        await page.locator('#composerProjectButton').click();
        await page.locator('#composerOpenFolder').click();
        await expect(page.locator('#folderDialog')).toBeVisible();
        await inspect(page, 'folder-dialog', theme, width, height);
        await page.locator('#folderCancel').click();
        await expect(page.locator('#folderDialog')).toBeHidden();
      }
      for (const name of settings) {
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.goto(origin + '/settings/' + name);
        await expect(page.locator('#settingsDialog')).toBeVisible();
        await expect(page.locator(`[data-settings-page="${name}"]`)).toHaveClass(/active/);
        await expect(page.locator('.settings-page:not([hidden])')).toBeVisible();
        if (name === 'agent') {
          await expect(page.locator('#settingsModel')).toHaveValue('workbench-fixture-model');
          const hidden = await page.locator('#settingsEffort').evaluate(select => select.closest('label').hidden);
          if (hidden) await expect(page.locator('#settingsEffort')).toBeHidden();
        }
        for (const [width, height] of sizes) await inspect(page, 'settings-' + name, theme, width, height);
      }
      await page.close();
    }
  } finally { await browser.close(); }
});
await writeFile(join(folder, 'matrix.json'), JSON.stringify({ records, errors }, null, 2));
const overflowing = records.filter(record => record.scrollWidth > record.viewport || record.clipped.length);
console.log(JSON.stringify({ phase, views: records.length, pageErrors: errors, overflowing: overflowing.map(({ surface, theme, width, height, scrollWidth, clipped }) => ({ surface, theme, width, height, scrollWidth, clipped: clipped.slice(0, 4) })) }, null, 2));
