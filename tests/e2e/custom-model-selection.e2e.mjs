import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect } from 'playwright/test';
import { codexTestUrl, fixtureEnvironment, launchOptions, removeTestDirectory, root } from './browser-runtime.mjs';
import { verifyFixtureModel } from './verified-model-fixture.mjs';

const listener = createServer().listen(0, '127.0.0.1');
await new Promise((resolve, reject) => listener.once('listening', resolve).once('error', reject));
const { port } = listener.address();
await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
const origin = `http://127.0.0.1:${port}`;
const stateDir = mkdtempSync(join(tmpdir(), 'workbench-model-selection-'));
const entry = Bun.argv.includes('--built') ? 'dist/server.js' : 'server/index.ts';
let server;
let browser;
const releaseReply = Promise.withResolvers();
const recoveryPrompt = 'Recover a task without live notifications.';

async function startServer() {
  server = Bun.spawn([process.execPath, entry], {
    cwd: root,
    env: { ...fixtureEnvironment(stateDir), HOST: '127.0.0.1', PORT: String(port) },
    stdout: 'ignore', stderr: 'ignore',
  });
  const deadline = Date.now() + 20_000;
  while (true) {
    const health = await fetch(`${origin}/api/health`).then(response => response.json()).catch(() => null);
    if (health?.codex) break;
    assert.ok(server.exitCode === null && Date.now() < deadline, 'Codex did not start');
    await Bun.sleep(100);
  }
}

async function stopServer() {
  if (!server || server.exitCode !== null) return;
  if (process.platform === 'win32') {
    Bun.spawnSync(['taskkill', '/pid', String(server.pid), '/t', '/f'], { stdout: 'ignore', stderr: 'ignore' });
  } else server.kill();
  await server.exited;
}

try {
  await startServer();
  const discoveredModel = 'gpt-5.4';
  const extraModel = 'fixture-manual-model';
  await verifyFixtureModel(origin, async (defaultModel, requestedModels, responses) => {
    browser = await chromium.launch(launchOptions());
    const page = await browser.newPage();
    await page.addInitScript(() => localStorage.setItem('codex-webui-locale', 'en'));
    page.setDefaultTimeout(7000);
    await page.goto(codexTestUrl(origin));
    await page.waitForFunction(model => document.querySelector('#modelLabel').textContent === model, defaultModel);
    await page.evaluate(() => {
      const contents = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ2cAAAAASUVORK5CYII='), char => char.charCodeAt(0));
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File([contents], 'sample.png', { type: 'image/png' }));
      document.querySelector('#composer').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
    });
    await page.waitForFunction(() => document.querySelector('.composer-image-preview img')?.naturalWidth > 0);
    assert.equal(await page.locator('#sendButton').isEnabled(), true);
    await page.getByRole('button', { name: 'Preview sample.png' }).click();
    await page.waitForFunction(() => document.querySelector('#imageViewer[open] #imageViewerImage')?.naturalWidth > 0);
    await page.locator('#closeImageViewer').click();
    await page.getByRole('button', { name: 'Remove sample.png' }).click();
    assert.equal(await page.locator('#sendButton').isDisabled(), true);

    const options = page.getByRole('menuitemradio');
    await page.locator('#modelButton').click();
    assert.equal(await page.getByRole('slider').count(), 0);
    async function openModelList() {
      await page.locator('#modelSubmenuButton').click();
      await options.first().waitFor();
    }
    await openModelList();
    assert.deepEqual(await options.allTextContents(), [defaultModel, extraModel, discoveredModel]);
    await options.filter({ hasText: discoveredModel }).click();
    const slider = page.getByRole('slider', { name: 'Reasoning effort' });
    await slider.press('End');
    assert.equal(await slider.getAttribute('aria-valuetext'), 'High');
    await page.getByRole('button', { name: 'Reset reasoning effort' }).click();
    assert.equal(await slider.getAttribute('aria-valuetext'), 'Medium');
    await slider.press('ArrowRight');
    assert.equal(await slider.getAttribute('aria-valuetext'), 'High');
    await slider.press('Escape');
    assert.equal(await page.locator('#modelMenu').isVisible(), false);
    await page.locator('#prompt').fill('Reply with a short confirmation.');
    await page.locator('#sendButton').click();
    await page.waitForFunction(() => !!document.querySelector('#conversation')?.textContent.includes('OK') &&
      document.querySelector('#sendButton')?.dataset.submitMode === 'send');
    assert.deepEqual(requestedModels, [defaultModel, discoveredModel]);
    assert.equal(responses[1].reasoning?.effort, 'high');

    await page.locator('#modelButton').click();
    await openModelList();
    await options.filter({ hasText: extraModel }).click();
    assert.equal(await slider.count(), 0);
    await page.locator('#prompt').fill('Reply once more.');
    await page.locator('#sendButton').click();
    const turnDeadline = Date.now() + 10_000;
    while (requestedModels.length < 3 && Date.now() < turnDeadline) await Bun.sleep(50);
    assert.deepEqual(requestedModels, [defaultModel, discoveredModel, extraModel]);
    await expect(page.locator('#sendButton')).toHaveAttribute('data-submit-mode', 'send');

    await stopServer();
    await startServer();
    const openCodex = page.locator('[data-action="open-codex"]');
    await page.locator('.workbench-link').click();
    await expect(openCodex).toBeEnabled();
    await openCodex.click();
    await expect(page).toHaveURL(codexTestUrl(origin));
    await expect(page.locator('#modelLabel')).toHaveText(extraModel);
    assert.deepEqual(requestedModels, [defaultModel, discoveredModel, extraModel]);
    console.log('Each model was applied, and returning to Workbench after a restart kept the verified Codex entry.');

    const recoveryPage = await browser.newPage();
    let droppedTurnEvents = 0;
    await recoveryPage.addInitScript(() => localStorage.setItem('codex-webui-locale', 'en'));
    await recoveryPage.routeWebSocket('**/ws', browserSocket => {
      const serverSocket = browserSocket.connectToServer();
      serverSocket.onMessage(raw => {
        const message = JSON.parse(raw);
        const method = message.payload?.method;
        if (message.type === 'codex/notification' &&
            (method === 'thread/status/changed' || method?.startsWith('turn/') || method?.startsWith('item/'))) {
          if (method === 'turn/started' || method === 'turn/completed') droppedTurnEvents++;
          return;
        }
        browserSocket.send(raw);
      });
    });
    await recoveryPage.goto(codexTestUrl(origin));
    await expect(recoveryPage.locator('#modelLabel')).toHaveText(defaultModel);
    await recoveryPage.locator('#newTask').click();
    await recoveryPage.locator('#prompt').fill(recoveryPrompt);
    await recoveryPage.locator('#prompt').press('Enter');
    await expect.poll(() => requestedModels.length).toBe(4);
    await expect(recoveryPage.locator('#sendButton')).toHaveAttribute('data-submit-mode', 'stop');
    releaseReply.resolve();
    await expect(recoveryPage.locator('#conversation')).toContainText('OK');
    await expect(recoveryPage.locator('#sendButton')).toHaveAttribute('data-submit-mode', 'send');
    assert.equal(requestedModels.length, 4);
    assert.ok(droppedTurnEvents >= 2);
    await recoveryPage.reload();
    await expect(recoveryPage.locator('#conversation')).toContainText(recoveryPrompt);
    await expect(recoveryPage.locator('#conversation')).toContainText('OK');
    console.log('A new chat recovered both execution and completion after live notifications were dropped.');
  }, { discoveredModels: [{
    id: discoveredModel,
    supported_reasoning_efforts: ['low', 'medium', 'high'],
    default_reasoning_effort: 'medium',
  }], extraModels: [extraModel], async beforeResponse(payload) {
    if (payload.input.some(item => item.role === 'user' &&
        item.content?.some(part => part.text === recoveryPrompt))) await releaseReply.promise;
  } });
} finally {
  releaseReply.resolve();
  await browser?.close();
  await stopServer();
  await removeTestDirectory(stateDir);
}
