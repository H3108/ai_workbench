import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium, expect } from 'playwright/test';
import { allocateTestPort, fixtureEnvironment, launchOptions, removeTestDirectory, root, stopTestServer } from './browser-runtime.mjs';
import { verifyFixtureModel } from './verified-model-fixture.mjs';
import { waitForAppServer } from '../support/app-server.ts';

const dir = await mkdtemp(join(tmpdir(), 'workbench-wan-'));
const project = join(dir, 'project');
await mkdir(project);
await writeFile(join(project, 'README.md'), 'WAN performance fixture');
const port = await allocateTestPort();
const origin = 'http://127.0.0.1:' + port;
const server = Bun.spawn([process.execPath, Bun.argv.includes('--built') ? 'dist/server.js' : 'server/index.ts'], {
  cwd: root,
  env: { ...fixtureEnvironment(dir), HOST: '127.0.0.1', PORT: String(port), AI_WORKBENCH_PROJECT_DIR: project },
  stdout: 'ignore', stderr: 'pipe',
});
const errors = new Response(server.stderr).text();
let browser;

async function measure(page, path, label) {
  const started = performance.now();
  await page.goto(origin + path, { waitUntil: 'domcontentloaded' });
  if (path === '/') await expect(page.locator('.navigation')).toBeVisible();
  else await expect(page.locator('#statusDot')).toHaveClass(/connected/, { timeout: 30000 });
  const readyMs = Math.round(performance.now() - started);
  await page.waitForTimeout(400);
  const transfer = await page.evaluate(() => {
    const entries = [...performance.getEntriesByType('navigation'), ...performance.getEntriesByType('resource')];
    return { requests: entries.length, bytes: entries.reduce((sum, entry) => sum + entry.transferSize, 0) };
  });
  console.log(JSON.stringify({ label, readyMs, ...transfer }));
  return transfer;
}

try {
  await waitForAppServer(server, origin);
  await verifyFixtureModel(origin, async model => {
    const html = await fetch(origin + '/codex').then(response => response.text());
    const versioned = html.match(/\/app\.bundle\.js\?v=[a-f0-9]+/)[0];
    const identity = await fetch(origin + versioned, { headers: { 'accept-encoding': 'identity' } });
    const gzip = await fetch(origin + versioned, { headers: { 'accept-encoding': 'gzip' } });
    const br = await fetch(origin + versioned, { headers: { 'accept-encoding': 'br' } });
    assert.match(br.headers.get('cache-control'), /immutable/);
    assert.equal(br.headers.get('content-encoding'), 'br');
    assert.equal(gzip.headers.get('content-encoding'), 'gzip');
    assert.equal(br.headers.get('vary'), 'Accept-Encoding');
    assert.equal(await br.text(), await identity.text());
    assert.ok(Number(gzip.headers.get('content-length')) < Number(identity.headers.get('content-length')) * 0.5);
    assert.equal((await fetch(origin + versioned, {
      headers: { 'accept-encoding': 'gzip', 'if-none-match': gzip.headers.get('etag') },
    })).status, 304);
    const api = await fetch(origin + '/api/config');
    assert.equal(api.headers.get('cache-control'), 'no-store');
    browser = await chromium.launch(launchOptions());
    const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: Number(process.env.WAN_TEST_LATENCY_MS || 180),
      downloadThroughput: Number(process.env.WAN_TEST_DOWNLOAD_MBPS || 5) * 125000,
      uploadThroughput: Number(process.env.WAN_TEST_UPLOAD_MBPS || 2) * 125000,
      connectionType: 'cellular4g',
    });
    const requests = [];
    page.on('request', request => requests.push(new URL(request.url()).pathname));
    await measure(page, '/', 'workbench-cold');
    const cold = await measure(page, '/codex', 'codex-cold');
    await expect(page.locator('#modelLabel')).toHaveText(model);
    assert.ok(!requests.includes('/vendor/xterm/xterm.css'));
    assert.ok(!requests.includes('/vendor/katex/katex.min.css'));
    await measure(page, '/', 'workbench-revisit');
    const warm = await measure(page, '/codex', 'codex-revisit');
    assert.ok(cold.bytes < 400000 && warm.bytes < cold.bytes * 0.5, JSON.stringify({ cold, warm }));
    await expect(page.locator('#modelLabel')).toHaveText(model);
    await page.evaluate(async () => {
      const id = '0123456789abcdef0123456789abcdef';
      const received = { ws: [], sse: [] };
      const ws = new WebSocket(location.origin.replace('http', 'ws') + '/ws');
      ws.onmessage = event => received.ws.push(JSON.parse(event.data));
      await new Promise(resolve => ws.addEventListener('open', resolve, { once: true }));
      ws.send(JSON.stringify({ type: 'subscribe', threadId: null }));
      const sse = new EventSource('/api/events?clientId=' + id);
      sse.onmessage = event => received.sse.push(JSON.parse(event.data));
      await new Promise(resolve => sse.addEventListener('open', resolve, { once: true }));
      const response = await fetch('/api/events/subscription', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientId: id, revision: 1, threadId: null }) });
      if (!response.ok) throw new Error('SSE subscription failed');
      globalThis.wanWatchers = { received, ws, sse };
    });
    await page.locator('#prompt').fill('WAN test conversation');
    await page.locator('#sendButton').click();
    await expect(page.locator('#conversation')).toContainText('OK', { timeout: 30000 });
    const threadId = await page.evaluate(() => globalThis.__codexWebuiDebug.state.active.id);
    const snapshot = async revision => {
      const response = await fetch(origin + '/api/rpc', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 1, method: 'host/thread/snapshot', params: { threadId, revision } }),
      });
      assert.equal(response.status, 200);
      const reply = await response.json();
      assert.equal(reply.type, 'rpc/result');
      return reply.result;
    };
    await expect.poll(async () => (await snapshot()).turn?.status, { timeout: 15000 }).toBe('completed');
    await page.waitForFunction(() => Object.values(globalThis.wanWatchers.received).every(events =>
      events.some(event => event.payload?.method === 'turn/completed')));
    const filtered = await page.evaluate(() => {
      const { received, ws, sse } = globalThis.wanWatchers;
      ws.close(); sse.close();
      return Object.values(received).map(events => ({
        detailed: events.filter(event => event.payload?.method?.startsWith('item/')).length,
        items: events.find(event => event.payload?.method === 'turn/completed')?.payload?.params?.turn?.items,
      }));
    });
    assert.ok(filtered.every(result => result.detailed === 0 && result.items === undefined));
    const full = await snapshot();
    const unchanged = await snapshot(full.revision);
    assert.equal(unchanged.unchanged, true);
    assert.ok(!('turn' in unchanged));
    // A closed WS falls back to SSE and returns to WS automatically when the route is reachable.
    await page.evaluate(() => globalThis.__codexWebuiDebug.state.ws.close());
    await page.waitForFunction(() => globalThis.__codexWebuiDebug.state.transport === 'sse' && globalThis.__codexWebuiDebug.state.connected);
    await page.waitForFunction(() => globalThis.__codexWebuiDebug.state.transport === 'ws' && globalThis.__codexWebuiDebug.state.connected, null, { timeout: 30000 });
    await expect(page.locator('#conversation')).toContainText('OK');
    await page.locator('#toggleBottomPanel').click();
    await page.locator('[data-bottom-panel-action="terminal"]').click();
    await expect(page.locator('#terminalHost')).toHaveAttribute('data-connected', 'true', { timeout: 15000 });
    assert.ok(requests.includes('/vendor/xterm/xterm.css'));
    await page.locator('#terminalHost .xterm-helper-textarea').focus();
    await page.keyboard.type('echo WAN_TERMINAL_OK');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const buffer = globalThis.__codexTerminal?.term.buffer.active;
      return buffer && Array.from({ length: buffer.length }, (_, index) => buffer.getLine(index)?.translateToString(true).trim()).includes('WAN_TERMINAL_OK');
    }, null, { timeout: 15000 });
    await page.keyboard.type('cd ..');
    await page.keyboard.press('Enter');
    await page.keyboard.type('echo SESSION_READY');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => {
      const buffer = globalThis.__codexTerminal?.term.buffer.active;
      return buffer && Array.from({ length: buffer.length }, (_, index) => buffer.getLine(index)?.translateToString(true).trim()).includes('SESSION_READY');
    });
    const terminalSession = await page.evaluate(() => globalThis.__codexTerminal.state.sessionId);
    await page.evaluate(() => globalThis.__codexTerminal.state.ws.close());
    await page.waitForFunction(() => globalThis.__codexTerminal.state.ws === null);
    await page.waitForFunction(() => globalThis.__codexTerminal.state.ws?.readyState === WebSocket.OPEN);
    assert.equal(await page.evaluate(() => globalThis.__codexTerminal.state.sessionId), terminalSession);
    await page.locator('#terminalHost .xterm-helper-textarea').focus();
    await page.keyboard.type(process.platform === 'win32' ? 'Write-Output (Get-Location).Path' : 'pwd');
    await page.keyboard.press('Enter');
    await page.waitForFunction(expected => {
      const buffer = globalThis.__codexTerminal?.term.buffer.active;
      return buffer && Array.from({ length: buffer.length }, (_, index) => buffer.getLine(index)?.translateToString(true).trim()).includes(expected);
    }, dir, { timeout: 15000 });
    const metrics = await fetch(origin + '/api/metrics').then(response => response.json());
    assert.ok(metrics.httpRequests > 0 && metrics.httpResponseBytes > 0 && metrics.httpP95Ms >= 0);
    assert.ok(metrics.wsConnections >= 2);
    assert.ok(metrics.terminalResumes >= 1);
    assert.ok(metrics.rpcPending >= 0 && metrics.rpcQueued >= 0 && metrics.rpcTimeouts >= 0);
    assert.ok(metrics.eventLoopDelayMaxMs >= 0);
    assert.ok(metrics.liveSessionCacheBytes <= metrics.resourceLimits.liveSessionBytes);
    assert.ok(metrics.snapshotCacheBytes <= metrics.resourceLimits.snapshotBytes);
    if (process.env.AI_WORKBENCH_MEMORY_LIMIT_MB === '1024') {
      assert.equal(metrics.resourceLimits.rpcConcurrent, 8);
      assert.equal(metrics.resourceLimits.terminalSessions, 4);
    }
    await page.locator('#toggleBottomPanel').click();
    await page.evaluate(() => {
      const node = document.createElement('div');
      node.id = 'wan-formula';
      node.innerHTML = globalThis.__renderAssistantMarkdown('Formula $E=mc^2$');
      document.querySelector('#conversation').append(node);
    });
    await expect(page.locator('#wan-formula .katex')).toBeVisible();
    assert.ok(requests.includes('/vendor/katex/katex.min.css'));

    await page.evaluate(() => {
      const api = globalThis.__codexWebuiDebug;
      api.notify('item/started', { turnId: 'wan-long-output', item: { id: 'wan-command', type: 'commandExecution', command: 'bun test' } });
      api.notify('item/commandExecution/outputDelta', { turnId: 'wan-long-output', itemId: 'wan-command', delta: 'START\n' + 'long output\n'.repeat(10000) + 'END' });
    });
    const commandRow = page.locator('[data-item-id="wan-command"]');
    if (await commandRow.getAttribute('aria-expanded') !== 'true') await commandRow.click();
    const output = page.locator('[data-item-id="wan-command"] + .activity-output');
    const outputText = output.locator('pre');
    assert.equal((await outputText.textContent()).length, 16384);
    await output.locator('.command-output-toggle').click();
    assert.ok((await outputText.textContent()).startsWith('START\n'));
    await output.locator('.command-output-toggle').click();
    assert.equal((await outputText.textContent()).length, 16384);
    await page.evaluate(() => {
      const api = globalThis.__codexWebuiDebug;
      const diff = 'diff --git a/large.txt b/large.txt\n--- a/large.txt\n+++ b/large.txt\n@@ -1 +1,1200 @@\n-old\n' + '+new\n'.repeat(1200);
      api.recordTurnReview('wan-large-diff', diff, 'native');
    });
    await page.locator('#toggleSidePanel').click();
    await page.locator('#reviewTab').click();
    const diffPanel = page.locator('#changeList .review-file');
    const diffHead = diffPanel.locator('.review-file-head');
    if (await diffHead.getAttribute('aria-expanded') !== 'true') await diffHead.click();
    await expect(diffPanel.locator('.review-line')).toHaveCount(500);
    await diffPanel.locator('.diff-more').click();
    await expect(diffPanel.locator('.review-line')).toHaveCount(1000);
    await diffPanel.locator('.diff-more').click();
    await expect(diffPanel.locator('.diff-more')).toBeHidden();
    await page.locator('#reviewExpand').click();
    await expect(diffPanel.locator('.review-line')).toHaveCount(0);
    await page.locator('#toggleSidePanel').click();

    const imagePath = join(project, 'large-preview.png');
    const original = await sharp(randomBytes(1600 * 1000 * 3), {
      raw: { width: 1600, height: 1000, channels: 3 },
    }).png().toBuffer();
    await writeFile(imagePath, original);
    const imageUrl = '/api/images/local?' + new URLSearchParams({ path: imagePath, cwd: project });
    const thumbnail = await fetch(origin + imageUrl + '&thumbnail=1');
    assert.equal(thumbnail.headers.get('content-type'), 'image/webp');
    const imageBytes = Buffer.from(await thumbnail.arrayBuffer());
    const dimensions = await sharp(imageBytes).metadata();
    assert.ok(dimensions.width <= 640 && dimensions.height <= 640 && imageBytes.length < original.length / 4);
    assert.deepEqual(Buffer.from(await fetch(origin + imageUrl).then(response => response.arrayBuffer())), original);
    console.log(JSON.stringify({ originalImage: original.length, thumbnail: imageBytes.length }));

    const content = randomBytes(2 * 1024 * 1024 + 123);
    const offsets = [];
    let offsetQueries = 0;
    let lost = false;
    await page.route(url => url.pathname === '/api/files/upload-chunk', async route => {
      if (route.request().method() === 'GET') {
        offsetQueries++;
        return route.continue();
      }
      offsets.push(Number(new URL(route.request().url()).searchParams.get('offset')));
      if (!lost) {
        lost = true;
        const committed = await route.fetch();
        assert.equal(committed.status(), 200);
        await route.abort('internetdisconnected');
      } else await route.continue();
    });
    await page.locator('#composerFileInput').setInputFiles({ name: 'wan-upload.bin', mimeType: 'application/octet-stream', buffer: content });
    await expect(page.locator('#composerUploadStatus')).toBeVisible();
    await expect(page.locator('#composerContextTray')).toContainText('wan-upload.bin', { timeout: 40000 });
    await expect(page.locator('#composerUploadStatus')).toBeHidden();
    assert.deepEqual(offsets, [0, 1024 * 1024, 2 * 1024 * 1024]);
    assert.ok(offsetQueries >= 1);
    const attachment = await page.evaluate(() => globalThis.__codexWebuiDebug.state.composerMentions.find(item => item.title === 'wan-upload.bin').path);
    assert.deepEqual(await readFile(attachment), content);
    const folder = join(project, 'folder-fixture');
    await mkdir(join(folder, 'nested'), { recursive: true });
    await writeFile(join(folder, 'nested', 'large.bin'), content);
    await writeFile(join(folder, 'empty.txt'), '');
    await page.locator('#composerFolderInput').setInputFiles(folder);
    await expect(page.locator('#composerContextTray')).toContainText('folder-fixture', { timeout: 40000 });
    const uploadedFolder = await page.evaluate(() => globalThis.__codexWebuiDebug.state.composerMentions.find(item => item.title === 'folder-fixture').path);
    assert.deepEqual(await readFile(join(uploadedFolder, 'nested', 'large.bin')), content);
    assert.equal((await readFile(join(uploadedFolder, 'empty.txt'))).length, 0);
    await context.close();
    console.log('Compression, conditional caching, WAN revisit, chat snapshots, transport recovery, lazy terminal/math, thumbnails and resumable upload passed');
  });
} finally {
  await browser?.close();
  await stopTestServer(server);
  const stderr = await errors;
  if (stderr) console.error(stderr.slice(-1500));
  await removeTestDirectory(dir);
}
