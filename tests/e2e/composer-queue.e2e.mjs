import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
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
const stateDir = await mkdtemp(join(tmpdir(), 'workbench-composer-queue-'));
const project = join(stateDir, 'project');
await mkdir(project);
await writeFile(join(project, 'README.md'), 'Queue and workspace fixture\n');
function git(...args) {
  const result = Bun.spawnSync(['git', ...args], { cwd: project });
  assert.equal(result.exitCode, 0, result.stderr.toString());
  return result.stdout.toString().trim();
}
git('init', '-b', 'main');
git('add', 'README.md');
git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'Fixture');
const commit = git('rev-parse', 'HEAD');
const remote = join(stateDir, 'remote.git');
git('init', '--bare', remote);
git('remote', 'add', 'origin', remote);
git('push', '-u', 'origin', 'main');
git('config', 'user.name', 'Fixture');
git('config', 'user.email', 'fixture@example.com');
const entry = Bun.argv.includes('--built') ? 'dist/server.js' : 'server/index.ts';
const server = Bun.spawn([process.execPath, entry], {
  cwd: root,
  env: {
    ...fixtureEnvironment(stateDir), HOST: '127.0.0.1', PORT: String(port),
    AI_WORKBENCH_PROJECT_DIR: project, AI_WORKBENCH_PROJECT_ROOTS: project,
  },
  stdout: 'ignore', stderr: 'pipe',
});
const serverErrors = new Response(server.stderr).text();
const first = 'Hold the first turn';
const second = 'Start the queued turn';
const original = 'Original queued message';
const removed = 'Remove before sending';
const paused = 'Wait until resume';
const waiting = new Map([[first, Promise.withResolvers()], [second, Promise.withResolvers()]]);
const modelInputs = [];
const planSteps = [{ step: 'Inspect the project', status: 'completed' }, { step: 'Run tests', status: 'in_progress' }];
const planLabels = [/Inspect the project.*Completed/, /Run tests.*In progress/];
const planCallId = 'workbench_fixture_plan';
let browser;
try {
  const deadline = Date.now() + 20_000;
  while (true) {
    const health = await fetch(origin + '/api/health').then(response => response.json()).catch(() => null);
    if (health?.codex) break;
    assert.ok(server.exitCode === null && Date.now() < deadline, 'Test app-server did not start');
    await Bun.sleep(100);
  }
  await verifyFixtureModel(origin, async model => {
    browser = await chromium.launch(launchOptions());
    const context = await browser.newContext();
    await context.addInitScript(() => localStorage.setItem('codex-webui-locale', 'en'));
    const page = await context.newPage();
    let forkRequests = 0;
    let sideTaskId;
    let historyReadIntercepted = false;
    const failedHistoryRead = Promise.withResolvers();
    await page.routeWebSocket('**/ws', browserSocket => {
      const serverSocket = browserSocket.connectToServer();
      let forkRequest;
      browserSocket.onMessage(raw => {
        const { id, method, params } = JSON.parse(raw);
        if (method === 'thread/fork' && params.attachToSource) {
          forkRequest = id;
          forkRequests++;
        }
        if (method === 'thread/read' && sideTaskId && params.threadId === sideTaskId && !historyReadIntercepted) {
          historyReadIntercepted = true;
          void failedHistoryRead.promise.then(() => browserSocket.send(JSON.stringify({
            type: 'rpc/error', id, error: 'Fixture history read failed',
          })));
          return;
        }
        serverSocket.send(raw);
      });
      serverSocket.onMessage(raw => {
        const message = JSON.parse(raw);
        if (forkRequest !== undefined && message.id === forkRequest && message.type === 'rpc/result') {
          sideTaskId = message.result.thread.id;
        }
        browserSocket.send(raw);
      });
    });
    const projectRecord = await fetch(origin + '/api/rpc', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 1, method: 'host/project/add', params: { cwd: project } }),
    }).then(response => response.json());
    assert.equal(projectRecord.type, 'rpc/result', projectRecord.error);
    await page.goto(codexTestUrl(origin));
    await expect(page.locator('#modelLabel')).toHaveText(model);
    await page.locator('#composerProjectButton').click();
    await page.locator('#composerProjectOptions button').filter({ hasText: projectRecord.result.name }).click();
    const prompt = page.locator('#prompt');
    const send = page.locator('#sendButton');
    const queue = page.locator('#composerQueue');
    const rows = queue.locator('li');
    const resume = queue.getByRole('button', { name: 'Resume' });
    const draft = text => prompt.fill(text);
    const add = () => page.getByRole('button', { name: 'Queue', exact: true }).click();

    await draft(first);
    await expect(send).toHaveAttribute('data-submit-mode', 'send');
    await prompt.press('Enter');
    await expect.poll(() => modelInputs.slice(-1)).toEqual([first]);
    const threadId = await page.evaluate(() => globalThis.__codexWebuiDebug.state.active.id);
    const { result } = await fetch(origin + '/api/rpc', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 1, method: 'thread/read', params: { threadId, includeTurns: false } }),
    }).then(response => response.json());
    const timestamp = new Date().toISOString();
    // This fixture model's tool catalog omits update_plan. Supply its recorded call and result.
    await appendFile(result.thread.path, [
      { type: 'function_call', name: 'update_plan', arguments: JSON.stringify({ plan: planSteps }), call_id: planCallId },
      { type: 'function_call_output', call_id: planCallId, output: 'Plan updated' },
    ].map(payload => JSON.stringify({ type: 'response_item', timestamp, payload }) + '\n').join(''));
    await page.locator('#toggleSummaryPanel').click();
    await expect(page.locator('#summaryPlan li')).toHaveText(planLabels);
    await page.locator('#closeSummaryPanel').click();
    await draft(original);
    const shortcut = await page.locator('#composerQueueAdd').getAttribute('aria-keyshortcuts');
    await expect(page.locator('#composerQueueAdd')).toBeEnabled();
    await prompt.press(shortcut);
    await expect(rows).toHaveText([original]);
    await expect(prompt).toHaveValue('');
    await draft(removed);
    await add();
    await expect(rows).toHaveText([original, removed]);
    await rows.first().getByRole('button', { name: 'Edit queued message' }).click();
    await page.locator('#queueEditText').fill(second);
    await page.locator('#queueEditDialog').getByRole('button', { name: 'Save' }).click();
    await expect(rows).toHaveText([second, removed]);
    await rows.first().getByRole('button', { name: 'Move queued message down' }).click();
    await expect(rows).toHaveText([removed, second]);
    await rows.first().getByRole('button', { name: 'Remove queued message' }).click();
    await expect(rows).toHaveText([second]);

    const client = await page.context().newPage();
    const threadUrl = new URL(codexTestUrl(origin));
    threadUrl.searchParams.set('thread', threadId);
    await client.goto(threadUrl.href);
    await expect(client.locator('#composerQueueItems li')).toHaveText([second]);
    await client.locator('#toggleSummaryPanel').click();
    await expect(client.locator('#summaryPlan li')).toHaveText(planLabels);
    await client.reload();
    await client.locator('#toggleSummaryPanel').click();
    await expect(client.locator('#summaryPlan li')).toHaveText(planLabels);
    await client.close();
    waiting.get(first).resolve();
    await expect.poll(() => modelInputs.slice(-2)).toEqual([first, second]);
    await expect(queue).toBeHidden();

    await page.evaluate(() => globalThis.__codexWebuiDebug.openSettings('general-settings'));
    await page.locator('#followUpBehavior').selectOption('queue');
    await page.locator('#closeSettingsNav').click();
    await draft(paused);
    await expect(send).toHaveAttribute('data-submit-mode', 'queue');
    await prompt.press('Enter');
    await expect(rows).toHaveText([paused]);
    await expect(send).toHaveAttribute('data-submit-mode', 'stop');
    await send.click();
    await expect(resume).toBeEnabled();
    await expect(queue.locator('#composerQueueStatus')).toHaveText('Queue paused');
    waiting.get(second).resolve();
    await page.locator('#newTask').click();
    await expect(queue).toBeHidden();
    assert.equal(modelInputs.includes(paused), false);

    await page.goto(threadUrl.href);
    await expect(rows).toHaveText([paused]);
    await resume.click();
    await expect.poll(() => modelInputs.filter(text => text === paused)).toEqual([paused]);
    await expect(queue).toBeHidden();
    await expect(send).toHaveAttribute('data-submit-mode', 'send');
    assert.deepEqual(modelInputs.filter(text => [first, second, removed, paused].includes(text)), [first, second, paused]);

    await page.locator('#toggleSidePanel').click();
    await page.locator('[data-side-panel-action="side-task"]').click();
    await page.locator('#createSideTask').click();
    await expect.poll(() => historyReadIntercepted).toBe(true);
    await expect(page.locator('#sideTaskStatus')).toHaveText('Opening side task…');
    assert.equal(await page.evaluate(() => globalThis.__codexWebuiDebug.state.active?.id), threadId);
    assert.ok(sideTaskId);
    failedHistoryRead.resolve();
    await expect(page.locator('#createSideTask')).toBeEnabled();
    await expect(page.locator('#sideTaskStatus')).toHaveText('Side task created. Select it below to try opening it again.');
    const sideTask = page.locator('#sideTaskList .side-task-card');
    await expect(sideTask).toHaveAttribute('data-thread-id', sideTaskId);
    await sideTask.click();
    await expect.poll(() => page.evaluate(() => globalThis.__codexWebuiDebug.state.active?.attachedToThreadId)).toBe(threadId);
    assert.equal(await page.evaluate(() => globalThis.__codexWebuiDebug.state.active?.id), sideTaskId);
    assert.equal(forkRequests, 1);
    await page.locator('#openSideTaskParent').click();
    await expect.poll(() => page.evaluate(() => globalThis.__codexWebuiDebug.state.active?.id)).toBe(threadId);
    await expect(page.locator('#sideTaskList .side-task-card')).toHaveCount(1);
    await page.evaluate(() => globalThis.__codexWebuiDebug.openSettings('worktrees'));
    await page.getByRole('button', { name: 'Create worktree' }).click();
    await page.getByRole('button', { name: 'Choose parent folder' }).click();
    await page.getByRole('button', { name: 'Use this folder' }).click();
    await page.getByLabel('New folder path').fill('linked-worktree');
    await page.getByLabel('New branch').fill('linked-branch');
    await page.locator('#integrationEditor').getByRole('button', { name: 'Save' }).click();
    const linked = page.locator('#integrationListItems .integration-row').filter({ hasText: 'linked-branch' });
    await expect(linked).toBeVisible();
    await linked.getByRole('button', { name: 'New chat here' }).click();
    await expect(page.locator('#composerProjectButton')).toHaveAttribute('title', join(project, 'linked-worktree'));
    await draft('Worktree fixture');
    await prompt.press('Enter');
    await expect.poll(() => modelInputs.includes('Worktree fixture')).toBe(true);
    await expect(send).toHaveAttribute('data-submit-mode', 'send');
    await page.goto(threadUrl.href);
    await expect.poll(() => page.evaluate(() => globalThis.__codexWebuiDebug?.state.active?.id)).toBe(threadId);
    await page.evaluate(() => globalThis.__codexWebuiDebug.openSettings('worktrees'));
    await linked.getByRole('button', { name: 'Remove worktree' }).click();
    await page.locator('.app-confirmation button[value="confirm"]').click();
    await expect(linked).toHaveCount(0);
    assert.equal(git('worktree', 'list').includes('linked-worktree'), false);

    await page.locator('[data-settings-page="git-settings"]').click();
    await expect(page.locator('#integrationListSummary')).toContainText('main');
    await page.getByRole('button', { name: 'Switch branch' }).click();
    await page.locator('#integrationEditor select').selectOption('linked-branch');
    await page.locator('#integrationEditor button[type="submit"]').click();
    await expect(page.locator('#integrationListSummary')).toHaveText('linked-branch');
    await page.getByRole('button', { name: 'Switch branch' }).click();
    await page.locator('#integrationEditor select').selectOption('main');
    await page.locator('#integrationEditor button[type="submit"]').click();
    await expect(page.locator('#integrationListSummary')).toContainText('main');
    await appendFile(join(project, 'README.md'), 'Git fixture\n');
    await page.locator('#integrationRefresh').click();
    await expect(page.locator('#integrationListItems')).toContainText('README.md');
    await page.getByRole('button', { name: 'Stage all changes' }).click();
    await page.locator('.app-confirmation button[value="confirm"]').click();
    await expect.poll(() => git('diff', '--cached', '--name-only')).toBe('README.md');
    await page.getByRole('button', { name: 'Commit staged changes' }).click();
    await page.getByLabel('Commit message').fill('Git fixture');
    await page.locator('#integrationEditor button[type="submit"]').click();
    await expect.poll(() => git('log', '-1', '--format=%s')).toBe('Git fixture');
    await page.getByRole('button', { name: 'Push', exact: true }).click();
    await page.locator('.app-confirmation button[value="confirm"]').click();
    await expect.poll(() => git('ls-remote', 'origin', 'refs/heads/main').split('\t')[0]).toBe(git('rev-parse', 'HEAD'));
    await page.getByRole('button', { name: 'Pull', exact: true }).click();
    await expect(page.locator('#integrationListStatus')).toHaveText('Working tree clean');

    await page.locator('[data-settings-page="hooks-settings"]').click();
    await page.getByRole('button', { name: 'Edit project hooks' }).click();
    const hooks = { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo hooks-fixture' }] }] } };
    await page.locator('#integrationEditor textarea').fill(JSON.stringify(hooks, null, 2));
    await page.locator('#integrationEditor').getByRole('button', { name: 'Save' }).click();
    await expect(page.locator('#integrationEditor')).toBeHidden();
    assert.deepEqual(JSON.parse(await readFile(join(project, '.codex', 'hooks.json'), 'utf8')), hooks);
    await expect(page.locator('#integrationListSummary')).toContainText('Trust the project configuration');
    await page.getByRole('button', { name: 'Trust project configuration' }).click();
    await page.locator('.app-confirmation button[value="confirm"]').click();
    await expect(page.locator('#integrationListItems')).toContainText('untrusted');
    await page.getByRole('button', { name: 'Trust hook', exact: true }).click();
    await page.locator('.app-confirmation button[value="confirm"]').click();
    await expect(page.locator('#integrationListItems small')).toContainText(/\btrusted$/);

    await page.locator('[data-settings-page="code-review"]').click();
    await page.locator('#workspaceReviewTarget').selectOption('baseBranch');
    await expect(page.locator('#workspaceReviewRefs option[value="main"]')).toHaveCount(1);
    await page.locator('#workspaceReviewTarget').selectOption('commit');
    await expect(page.locator(`#workspaceReviewRefs option[value="${commit}"]`)).toHaveCount(1);
    await page.locator('#workspaceReviewRef').fill(commit);
    await page.getByRole('button', { name: 'Start review' }).click();
    await expect(page.locator('#settingsDialog')).toBeHidden();
    await expect(send).toHaveAttribute('data-submit-mode', 'stop');
    await send.click();

    await page.locator('#toggleSummaryPanel').click();
    await page.locator('#scheduleEditor summary').click();
    const scheduled = 'Run the scheduled fixture';
    await page.locator('#schedulePrompt').fill(scheduled);
    const date = new Date(Date.now() + 6000);
    const localDate = new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
    await page.locator('#scheduleStart').fill(localDate);
    await page.locator('#scheduleForm button[type="submit"]').click();
    await expect(page.locator('#summarySchedules')).toContainText(scheduled);
    await expect.poll(() => modelInputs.includes(scheduled), { timeout: 14_000 }).toBe(true);
    await expect(page.locator('#summarySchedules')).toContainText('Completed', { timeout: 12_000 });
    await page.evaluate(() => globalThis.__codexWebuiDebug.openSettings('hooks-settings'));
    await expect(page.locator('#integrationDetails')).toContainText('Recent hook runs');
    await expect(page.locator('#integrationDetails')).toContainText('userPromptSubmit · completed');
    console.log('Queue, plan, side task, worktree chat, Git, Hooks execution, commit review and scheduled run passed');
  }, {
    async beforeResponse(payload) {
      const text = payload.input.filter(item => item.role === 'user').at(-1)?.content?.[0]?.text;
      modelInputs.push(text);
      await waiting.get(text)?.promise;
    },
  });
} finally {
  for (const gate of waiting.values()) gate.resolve();
  await browser?.close();
  if (server.exitCode === null) {
    if (process.platform === 'win32') {
      await Bun.spawn(['taskkill.exe', '/PID', String(server.pid), '/T', '/F'], { stdout: 'ignore' }).exited;
    } else server.kill();
  }
  await server.exited;
  const errors = await serverErrors;
  if (errors) console.error(errors.slice(-2000));
  await removeTestDirectory(stateDir);
}
