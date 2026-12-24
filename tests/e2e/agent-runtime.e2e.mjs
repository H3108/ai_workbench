import assert from 'node:assert/strict';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { allocateTestPort, fixtureEnvironment, launchOptions, root, removeTestDirectory, stopTestServer } from './browser-runtime.mjs';
import { waitForAppServer } from '../support/app-server.ts';
import { verifyFixtureModel } from './verified-model-fixture.mjs';

const directory = await mkdtemp(join(tmpdir(), 'workbench-runtime-'));
const project = join(directory, 'project');
await mkdir(project);
const port = await allocateTestPort();
const origin = `http://127.0.0.1:${port}`;
const site = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('<title>Runtime fixture</title><h1>Browser connection</h1><input aria-label="Name">', { headers: { 'content-type': 'text/html' } }) });
const options = launchOptions();
const desktopDisplay = process.env.AI_WORKBENCH_TEST_COMPUTER_DISPLAY || '';
const server = Bun.spawn([process.execPath, 'server/index.ts'], {
  cwd: root, stdout: 'ignore', stderr: 'inherit', env: {
    ...fixtureEnvironment(directory), PORT: String(port), HOST: '127.0.0.1', AI_WORKBENCH_PROJECT_DIR: project,
    AI_WORKBENCH_BROWSER_EXECUTABLE: options.executablePath || chromium.executablePath(), AI_WORKBENCH_COMPUTER_DISPLAY: desktopDisplay,
  },
});
let browser;
try {
  await waitForAppServer(server, origin);
  let callsSent = 0, resultReceived = false, desktopReceived = false;
  await verifyFixtureModel(origin, async () => {
    browser = await chromium.launch(options);
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/codex');
    await page.waitForFunction(() => globalThis.__codexWebuiDebug?.state.connected);
    await page.locator('#prompt').fill('Run browser runtime fixture');
    await page.locator('#sendButton').click();
    const approval = page.locator('[data-codex-approval-surface]').filter({ hasText: 'Browser operation' });
    await approval.waitFor({ timeout: 90000 });
    assert.match(await approval.textContent(), /Go to URL/);
    await approval.getByRole('button', { name: 'Allow', exact: true }).click();
    await page.waitForFunction(() => globalThis.__codexWebuiDebug?.state.active && !document.querySelector('#browserAgentImage').hidden, null, { timeout: 90000 });
    assert.match(await page.locator('#browserAgentStatus').textContent(), /Runtime fixture/);
    assert.match(await page.locator('#browserAgentMeta').textContent(), /Runtime fixture/);
    const tabState = await page.locator('#browserAgentTabs').evaluate(element => ({ hidden: element.hidden, text: element.textContent }));
    assert.equal(tabState.hidden, false, JSON.stringify(tabState));
    await page.locator('.runtime-operation-card').filter({ hasText: 'Completed' }).waitFor({ timeout: 10000 });
    const runtimeHistory = await page.evaluate(async () => {
      const threadId = globalThis.__codexWebuiDebug.state.active.id;
      const response = await fetch('/api/runtime/history?threadId=' + encodeURIComponent(threadId));
      return response.json();
    });
    assert.equal(runtimeHistory.operations.at(-1).status, 'completed');
    await page.locator('#toggleSidePanel').click();
    await page.locator('[data-side-panel-action="browser"]').click();
    assert.equal(await page.locator('#browserAgentImage').isVisible(), true);
    assert.match(await page.locator('#browserAgentImage').getAttribute('src'), /^data:image\/jpeg;base64,/);
    if (desktopDisplay) {
      const computerApproval = page.locator('[data-codex-approval-surface]').filter({ hasText: 'Computer operation' });
      await computerApproval.waitFor({ timeout: 90000 });
      await computerApproval.getByRole('button', { name: 'Allow', exact: true }).click();
      await page.locator('#toggleSummaryPanel').click();
      await page.locator('#computerRuntimeImage').waitFor({ timeout: 90000 });
      assert.match(await page.locator('#computerRuntimeImage').getAttribute('src'), /^data:image\/jpeg;base64,/);
    }
    await page.waitForFunction(() => !document.querySelector('#sendButton').dataset.turnId, null, { timeout: 90000 });
    assert.equal(resultReceived, true);
    if (desktopDisplay) assert.equal(desktopReceived, true);
    assert.deepEqual(errors, []);
    console.log('Actual App Server dynamic browser tool, confirmation, screenshot response and panel passed');
  }, {
    responseEvents(payload) {
      if (!JSON.stringify(payload.input).includes('Run browser runtime fixture')) return;
      const input = JSON.stringify(payload.input);
      if (callsSent) resultReceived ||= input.includes('Runtime fixture');
      if (callsSent > 1) desktopReceived ||= input.includes('Desktop,');
      if (callsSent >= (desktopDisplay ? 2 : 1)) return;
      const tool = payload.tools.find(tool => tool.name === (callsSent ? 'workbench_computer' : 'workbench_browser'));
      assert.ok(tool, 'App Server did not advertise the runtime tool');
      const args = callsSent ? { action: 'observe' } : { action: 'navigate', url: site.url.href };
      callsSent++;
      const item = { id: `fc_runtime_${callsSent}`, type: 'function_call', name: tool.name, call_id: `call_runtime_${callsSent}`, arguments: JSON.stringify(args), status: 'completed' };
      const response = { id: `resp_runtime_${callsSent}`, object: 'response', status: 'completed', model: payload.model, output: [item], usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } };
      return [
        { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', arguments: '' } },
        { type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 0, delta: item.arguments },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response },
      ];
    },
  });
} finally {
  await browser?.close();
  await stopTestServer(server);
  await site.stop(true);
  await removeTestDirectory(directory);
}
