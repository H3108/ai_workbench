import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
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
const directory = await mkdtemp(join(tmpdir(), 'workbench-goal-mcp-'));
const project = join(directory, 'project');
await mkdir(project);
const entry = Bun.argv.includes('--built') ? 'dist/server.js' : 'server/index.ts';
const server = Bun.spawn([process.execPath, entry], {
  cwd: root,
  env: {
    ...fixtureEnvironment(directory), HOST: '127.0.0.1', PORT: String(port),
    AI_WORKBENCH_PROJECT_DIR: project,
  },
  stdout: 'ignore', stderr: 'pipe',
});
const stderr = new Response(server.stderr).text();
const gate = Promise.withResolvers();
let hold = false;
let browser;
let mcp;
async function rpc(method, params = {}) {
  return fetch(origin + '/api/rpc', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 1, method, params }),
  }).then(response => response.json());
}

try {
  const deadline = Date.now() + 20_000;
  while (!(await fetch(origin + '/api/health').then(r => r.json()).catch(() => null))?.codex) {
    assert.ok(Date.now() < deadline && server.exitCode === null);
    await Bun.sleep(100);
  }
  await verifyFixtureModel(origin, async (model, _, requests) => {
    browser = await chromium.launch(launchOptions());
    const page = await browser.newPage();
    await page.addInitScript(() => localStorage.setItem('codex-webui-locale', 'en'));
    let creationAttempts = 0;
    let goalThreadStarts = 0;
    let interceptedRefresh = false;
    let suppressGoalUpdates = false;
    let holdMcpStatus = false;
    let releaseMcpStatus;
    let failMcpStatus = false;
    await page.routeWebSocket('**/ws', browserSocket => {
      const serverSocket = browserSocket.connectToServer();
      let delayedSet;
      let refreshId;
      browserSocket.onMessage(raw => {
        const { id, method } = JSON.parse(raw);
        if (method === 'mcpServerStatus/list' && holdMcpStatus) {
          holdMcpStatus = false;
          releaseMcpStatus = () => serverSocket.send(raw);
          return;
        }
        if (method === 'mcpServerStatus/list' && failMcpStatus) {
          failMcpStatus = false;
          browserSocket.send(JSON.stringify({ type: 'rpc/error', id, error: 'Fixture connection timeout' }));
          return;
        }
        if (method === 'thread/start') goalThreadStarts++;
        if (method === 'thread/goal/set' && creationAttempts < 2) {
          creationAttempts++;
          if (creationAttempts === 1) {
            browserSocket.send(JSON.stringify({ type: 'rpc/error', id, error: 'Fixture goal save failed' }));
          } else {
            delayedSet = raw;
            suppressGoalUpdates = true;
            for (const status of ['disconnected', 'connected']) {
              browserSocket.send(JSON.stringify({ type: 'bridge/status', status }));
            }
          }
          return;
        }
        if (method === 'thread/goal/get' && delayedSet !== undefined) refreshId = id;
        serverSocket.send(raw);
      });
      serverSocket.onMessage(raw => {
        const message = JSON.parse(raw);
        if (suppressGoalUpdates && message.type === 'codex/notification' &&
            message.payload.method === 'thread/goal/updated') return;
        browserSocket.send(raw);
        if (refreshId !== undefined && message.id === refreshId && message.type === 'rpc/result') {
          assert.equal(message.result.goal, null);
          interceptedRefresh = true;
          serverSocket.send(delayedSet);
          delayedSet = undefined;
          refreshId = undefined;
        }
      });
    });
    await page.goto(codexTestUrl(origin));
    await expect(page.locator('#modelLabel')).toHaveText(model);
    const prompt = page.locator('#prompt');
    await prompt.fill('/goal Check workspace status');
    await prompt.press('Enter');
    await expect(page.locator('#goalDialog')).toBeVisible();
    await expect(page.locator('#goalObjective')).toHaveValue('Check workspace status');
    await page.locator('#goalBudget').fill('5000');
    hold = true;
    const startGoal = page.getByRole('button', { name: 'Start goal', exact: true });
    await startGoal.click();
    await expect(page.locator('#goalError')).toHaveText('Fixture goal save failed');
    await expect(page.locator('#goalObjective')).toHaveValue('Check workspace status');
    await expect(page.locator('#goalBudget')).toHaveValue('5000');
    const id = await page.evaluate(() => globalThis.__codexWebuiDebug.state.active.id);
    await startGoal.click();
    await expect(page.locator('#goalDialog')).toBeHidden();
    await expect(page.locator('#composerGoal')).toContainText('Check workspace status');
    suppressGoalUpdates = false;
    assert.ok(interceptedRefresh);
    assert.equal(goalThreadStarts, 1);
    assert.equal(await page.evaluate(() => globalThis.__codexWebuiDebug.state.active.id), id);
    await expect(prompt).toHaveValue('');
    await expect.poll(() => requests.length).toBeGreaterThan(1);
    assert.equal((await rpc('thread/goal/get', { threadId: id })).result.goal.status, 'active');
    await page.locator('#composerGoal').click();
    await page.locator('#goalPause').click();
    await expect(page.locator('#composerGoal')).toContainText('Paused');
    const url = new URL(codexTestUrl(origin));
    url.searchParams.set('thread', id);
    await page.goto(url.href);
    await expect(page.locator('#composerGoal')).toContainText('Paused');
    await page.locator('#composerGoal').click();
    await page.locator('#goalObjective').fill('Check restored workspace status');
    await page.getByRole('button', { name: 'Resume goal', exact: true }).click();
    await expect(page.locator('#composerGoal')).toContainText('Check restored workspace status');
    await page.locator('#composerGoal').click();
    await page.locator('#goalRemove').click();
    await expect(page.locator('#composerGoal')).toBeHidden();
    assert.equal((await rpc('thread/goal/get', { threadId: id })).result.goal, null);
    hold = false;
    gate.resolve();

    holdMcpStatus = true;
    await page.goto(origin + '/settings/connections');
    await expect.poll(() => Boolean(releaseMcpStatus)).toBe(true);
    await expect(page.locator('#integrationListStatus')).toHaveText('Checking MCP server status…');
    await expect(page.getByRole('button', { name: 'Add MCP server', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Add MCP server', exact: true }).click();
    const editor = page.locator('#integrationEditor');
    const heading = editor.getByRole('heading', { name: 'Add MCP server', exact: true });
    await expect(heading).toBeVisible();
    releaseMcpStatus();
    releaseMcpStatus = undefined;
    await expect(page.locator('#integrationListStatus')).toHaveText('No MCP servers configured');
    assert.ok((await heading.boundingBox()).width > 200);
    const enabled = editor.getByRole('checkbox', { name: 'Enabled' });
    assert.ok((await enabled.boundingBox()).width <= 24);
    assert.notEqual(await editor.locator('select').evaluate(select => getComputedStyle(select).backgroundImage), 'none');
    const originalViewport = page.viewportSize();
    await page.setViewportSize({ width: 320, height: 380 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await editor.getByRole('button', { name: 'Save', exact: true }).scrollIntoViewIfNeeded();
    const mobile = await editor.evaluate(dialog => {
      const bounds = dialog.getBoundingClientRect();
      return { left: bounds.left, right: bounds.right, bottom: bounds.bottom, overflow: dialog.scrollWidth - dialog.clientWidth };
    });
    assert.ok(mobile.left >= 0 && mobile.right <= 320 && mobile.bottom <= 380 && mobile.overflow <= 1);
    // Verify validation and notifications while a modal is open, in Chinese.
    await page.evaluate(() => globalThis.__codexWebuiI18n.setPreference('zh-CN'));
    const nameInput = editor.locator('input[pattern]');
    const urlInput = editor.locator('input[type=url]');
    const saveButton = editor.locator('button[type=submit]');
    await saveButton.click();
    await expect(editor.locator('.app-field-error')).toHaveText(['请填写此项。', '请填写此项。']);
    await expect(nameInput).toBeFocused();
    await expect(nameInput).toHaveAttribute('aria-invalid', 'true');
    await nameInput.fill('fixture-invalid');
    await urlInput.fill('invalid-url');
    await saveButton.click();
    await expect(editor.locator('.app-field-error')).toHaveText(['请输入有效的网址。']);
    await expect(urlInput).toBeFocused();
    assert.deepEqual((await rpc('host/mcp/config/list')).result.entries, []);
    await editor.locator('select').selectOption('stdio');
    await expect(urlInput).toBeDisabled();
    await expect(editor.locator('.app-field-error')).toHaveCount(0);
    await editor.locator('select').selectOption('http');
    await urlInput.fill('https://example.com/mcp');
    await expect(editor.locator('.app-field-error')).toHaveCount(0);
    await page.evaluate(() => globalThis.__codexWebuiDebug.notify('error', { message: 'Codex error' }));
    const notification = page.locator('#integrationEditor #toast:popover-open');
    await expect(notification).toHaveText('Codex 执行出错');
    await expect(notification).toBeVisible();
    const toastBounds = await notification.boundingBox();
    assert.ok(toastBounds.x >= 0 && toastBounds.x + toastBounds.width <= 320 && toastBounds.y >= 0);
    await page.keyboard.press('Escape');
    await expect(editor).toBeHidden();
    await expect(page.locator('#toast:popover-open')).toHaveCount(0);
    await expect(page.locator('body > #toast')).toHaveCount(1);
    await expect(page.locator('.app-field-error')).toHaveCount(0);
    await page.evaluate(() => globalThis.__codexWebuiI18n.setPreference('en'));
    await page.setViewportSize(originalViewport);
    await page.emulateMedia({ colorScheme: null });
    await page.getByRole('button', { name: 'Add MCP server', exact: true }).click();
    await editor.getByLabel('Server name').fill('fixture-disabled');
    await editor.getByLabel('MCP URL').fill('http://127.0.0.1:1/mcp');
    await editor.getByLabel('Bearer token environment variable').fill('FIXTURE_MCP_TOKEN');
    await editor.getByLabel('Enabled').uncheck();
    holdMcpStatus = true;
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    const row = page.locator('#integrationListItems .integration-row').filter({ hasText: 'fixture-disabled' });
    await expect(row).toContainText('Disabled');
    await expect.poll(() => Boolean(releaseMcpStatus)).toBe(true);
    await expect(row.getByRole('button', { name: 'Edit', exact: true })).toBeEnabled();
    const first = (await rpc('host/mcp/config/list')).result;
    assert.deepEqual(first.entries, [{ name: 'fixture-disabled', enabled: false, transport: 'http' }]);
    await row.getByRole('button', { name: 'Edit', exact: true }).click();
    releaseMcpStatus();
    releaseMcpStatus = undefined;
    await editor.getByLabel('MCP URL').fill('http://127.0.0.1:2/mcp');
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(editor).toBeHidden();
    const config = await readFile(join(directory, 'codex', 'config.toml'), 'utf8');
    assert.match(config, /127\.0\.0\.1:2\/mcp/);
    assert.match(config, /FIXTURE_MCP_TOKEN/);
    assert.equal((await rpc('host/mcp/config/remove', { name: 'fixture-disabled', revision: first.revision })).type, 'rpc/error');
    failMcpStatus = true;
    await page.reload();
    await expect(row).toBeVisible();
    await expect(page.locator('#integrationListStatus')).toHaveText('Could not check MCP server status. Refresh to try again.');
    await expect(row.getByRole('button', { name: 'Remove', exact: true })).toBeEnabled();
    await page.setViewportSize({ width: 320, height: 340 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await row.getByRole('button', { name: 'Remove', exact: true }).click();
    const confirmation = page.locator('.app-confirmation');
    await expect(confirmation).toBeVisible();
    await expect(confirmation.locator('button[value="cancel"]')).toBeFocused();
    const confirmationBounds = await confirmation.boundingBox();
    assert.ok(confirmationBounds.x >= 0 && confirmationBounds.x + confirmationBounds.width <= 320);
    assert.ok(confirmationBounds.y >= 0 && confirmationBounds.y + confirmationBounds.height <= 340);
    await page.keyboard.press('Escape');
    await expect(confirmation).toHaveCount(0);
    await expect(row).toBeVisible();
    await page.setViewportSize(originalViewport);
    await page.emulateMedia({ colorScheme: null });
    await row.getByRole('button', { name: 'Remove', exact: true }).click();
    await page.locator('.app-confirmation button[value="cancel"]').click();
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: 'Remove', exact: true }).click();
    await page.locator('.app-confirmation button[value="confirm"]').click();
    await expect(row).toHaveCount(0);
    assert.deepEqual((await rpc('host/mcp/config/list')).result.entries, []);
    assert.equal((await rpc('config/read')).type, 'rpc/error');

    // Losing the HTTP reply after the write must confirm the stored configuration
    // without submitting a second write.
    let droppedSave = false;
    let saveRequests = 0;
    await page.route('**/api/rpc', async route => {
      const payload = route.request().postDataJSON();
      if (payload.method !== 'host/mcp/config/save' || payload.params.name !== 'fixture-lost-reply') return route.continue();
      saveRequests++;
      const response = await route.fetch();
      assert.equal((await response.json()).type, 'rpc/result');
      droppedSave = true;
      await route.abort('failed');
    });
    await page.evaluate(() => { globalThis.__codexWebuiDebug.state.transport = 'sse'; });
    await page.getByRole('button', { name: 'Add MCP server', exact: true }).click();
    await editor.getByLabel('Server name').fill('fixture-lost-reply');
    await editor.getByLabel('MCP URL').fill('http://127.0.0.1:1/mcp');
    await editor.getByLabel('Enabled').uncheck();
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(editor).toBeHidden();
    assert.equal(droppedSave, true);
    assert.equal(saveRequests, 1);
    await expect(page.locator('#integrationMcpNotice')).toContainText('MCP configuration saved');
    const recovered = await rpc('host/mcp/config/list');
    const confirmed = await rpc('host/mcp/config/list', {check:{
      operation:'save', create:true, name:'fixture-lost-reply', transport:'http',
      enabled:false, url:'http://127.0.0.1:2/mcp',
    }});
    assert.equal(confirmed.result.matches, false);
    await rpc('host/mcp/config/remove', {name:'fixture-lost-reply', revision:recovered.result.revision});
    await page.reload();

    const mcpMethods = [];
    mcp = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      async fetch(request) {
        if (request.method !== 'POST') return new Response(null, { status: 405 });
        const message = await request.json();
        mcpMethods.push(message.method);
        if (message.id === undefined) return new Response(null, { status: 202 });
        const result = message.method === 'initialize' ? {
          protocolVersion: message.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'goal-mcp-fixture', version: '1' },
        } : { tools: [{ name: 'fixture_ping', inputSchema: { type: 'object' } }] };
        return Response.json({ jsonrpc: '2.0', id: message.id, result });
      },
    });
    await page.getByRole('button', { name: 'Add MCP server', exact: true }).click();
    await editor.getByLabel('Server name').fill('fixture-online');
    await editor.getByLabel('MCP URL').fill(mcp.url.origin + '/mcp');
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(editor).toBeHidden();
    await expect.poll(() => mcpMethods).toContain('tools/list');
    const onlineRow = page.locator('#integrationListItems .integration-row').filter({ hasText: 'fixture-online' });
    await expect(onlineRow).toContainText('1 tools');
    await expect(onlineRow).toContainText('Connected');
    await onlineRow.getByRole('button', { name: 'Edit', exact: true }).click();
    await editor.getByLabel('Enabled').uncheck();
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(onlineRow).toContainText('Disabled');
    await onlineRow.getByRole('button', { name: 'Edit', exact: true }).click();
    await editor.getByLabel('Enabled').check();
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(onlineRow).toContainText('Connected');

    await page.getByRole('button', { name: 'Add MCP server', exact: true }).click();
    await editor.getByLabel('Server name').fill('fixture-stdio');
    await editor.getByLabel('Transport').selectOption('stdio');
    await editor.getByLabel('Server executable').fill('node');
    await editor.getByLabel('Arguments (JSON)').fill('["--version"]');
    await editor.getByLabel('Enabled').uncheck();
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('#integrationListItems .integration-row').filter({ hasText: 'fixture-stdio' })).toContainText('Disabled');
    assert.ok((await rpc('host/mcp/config/list')).result.entries.some(entry => entry.transport === 'stdio'));
    await page.locator('[data-settings-page="agent"]').click();
    const search = page.getByLabel('Web search');
    await expect(search).toBeEnabled();
    const searchSettings = (await rpc('host/web-search/read', { cwd: project })).result;
    await search.selectOption('disabled');
    await expect(page.getByText('Effective mode: Disabled', { exact: true })).toBeVisible();
    assert.equal((await rpc('host/web-search/save', {
      cwd: project, mode: 'cached', revision: searchSettings.revision,
    })).type, 'rpc/error');
    await page.reload();
    await expect(search).toHaveValue('disabled');
    await expect(search).toBeEnabled();
    await search.selectOption('');
    await expect(page.getByText('Effective mode: Codex default', { exact: true })).toBeVisible();
    assert.ok((await rpc('host/mcp/config/list')).result.entries.some(entry => entry.name === 'fixture-online'));
    console.log('Native goal lifecycle, MCP management and web search settings passed in the browser');
  }, { async beforeResponse() { if (hold) await gate.promise; } });
} finally {
  gate.resolve();
  await browser?.close();
  await mcp?.stop(true);
  if (server.exitCode === null) {
    if (process.platform === 'win32') {
      await Bun.spawn(['taskkill.exe', '/PID', String(server.pid), '/T', '/F'], { stdout: 'ignore', stderr: 'ignore' }).exited;
    } else server.kill();
  }
  await server.exited;
  const errors = await stderr;
  if (errors) console.error(errors.slice(-1500));
  await removeTestDirectory(directory);
}
