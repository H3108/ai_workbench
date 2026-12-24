import assert from 'node:assert/strict';
import { chromium, expect } from 'playwright/test';
import { launchOptions, codexTestUrl } from './browser-runtime.mjs';
import { runScenarios, withDesktopFixture } from './desktop-fixture.mjs';

// Create a completed chat on the loopback fixture provider only. Never seed a supplied external URL.
async function seedChat(origin) {
  const browser = await chromium.launch(launchOptions());
  try {
    const page = await browser.newPage();
    await page.goto(codexTestUrl(origin));
    await page.waitForSelector('#statusDot.connected', { state: 'attached' });
    await page.locator('#prompt').fill('Layout fixture');
    await page.locator('#sendButton').click();
    await expect(page.locator('#conversation')).toContainText('OK', { timeout: 30000 });
    await expect(page.locator('#sendButton')).not.toHaveAttribute('data-submit-mode', 'stop');
  } finally {
    await browser.close();
  }
}

export async function checkProjectModes() {
  await withDesktopFixture(false, async ({ origin, env }) => {
    await runScenarios(env, ['projectless-composer.e2e.mjs']);
    await seedChat(origin);
    await runScenarios(env, ['mobile-layout.test.mjs']);
  });
  await withDesktopFixture(true, async ({ origin, env, project }) => {
    await seedChat(origin);
    const response = await fetch(origin + '/api/rpc', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 1, method: 'host/project/add', params: { name: 'Layout', roots: [project] } }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).type, 'rpc/result');
    await runScenarios(env, ['codex-desktop-layout.mjs']);
  });
}

if (import.meta.main) await checkProjectModes();
