import { chromium, expect } from 'playwright/test';
import { codexTestUrl, launchOptions } from './browser-runtime.mjs';

const browser = await chromium.launch(launchOptions());
try {
  const context = await browser.newContext();
  const first = await context.newPage();
  const second = await context.newPage();
  const draft = 'Unsent in first tab';
  const url = codexTestUrl();
  async function send(page, text) {
    await page.fill('#prompt', text);
    await page.click('#sendButton');
    await expect(page.locator('#conversation')).toContainText('OK', { timeout: 15000 });
    return page.evaluate(() => globalThis.__codexWebuiDebug.state.active.id);
  }
  async function restored(page, id, text) {
    await page.waitForFunction(id => {
      const state = globalThis.__codexWebuiDebug?.state;
      return state?.connected && (state.active?.id ?? null) === id;
    }, id, { timeout: 10000 });
    await expect(page.locator('#prompt')).toHaveValue(text);
  }
  await first.goto(url);
  await first.click('#newTask');
  const a = await send(first, 'First tab');
  await first.fill('#prompt', draft);
  await second.goto(url);
  await restored(second, a, '');
  await second.click('#newTask');
  const b = await send(second, 'Second tab');
  expect(a).not.toBe(b);
  await first.reload();
  await restored(first, a, draft);
  await second.reload();
  await restored(second, b, '');
  await first.goto(url + '?thread=' + b);
  await restored(first, b, '');
  await first.locator('.thread-item[data-id="' + a + '"]').click();
  await restored(first, a, draft);
  expect(new URL(first.url()).searchParams.get('thread')).toBe(a);
  await first.click('#newTask');
  await first.fill('#prompt', 'New draft');
  await second.goto(url + '?thread=' + b);
  await restored(second, b, '');
  await first.reload();
  await restored(first, null, 'New draft');
} finally {
  await browser.close();
}
