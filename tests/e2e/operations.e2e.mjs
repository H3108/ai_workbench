import assert from 'node:assert/strict';
import { waitForAppServer } from '../support/app-server.ts';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect } from 'playwright/test';
import { allocateTestPort, artifact, fixtureEnvironment, launchOptions, removeTestDirectory, root, stopTestServer } from './browser-runtime.mjs';
import { verifyFixtureModel } from './verified-model-fixture.mjs';

const port = await allocateTestPort();
const origin = `http://127.0.0.1:${port}`;
const stateDir = await mkdtemp(join(tmpdir(), 'workbench-operations-'));
const project = join(stateDir, 'project');
await mkdir(project);
await writeFile(join(project, 'README.md'), 'Queue and workspace fixture\n');
const entry = Bun.argv.includes('--built') ? 'dist/server.js' : 'server/index.ts';
const server = Bun.spawn([process.execPath, entry], {
  cwd: root,
  env: {
    ...fixtureEnvironment(stateDir),
    HOST: '127.0.0.1',
    PORT: String(port),
    AI_WORKBENCH_PROJECT_DIR: project,
  },
  stdout: 'ignore',
  stderr: 'pipe',
});
const serverErrors = new Response(server.stderr).text();

let browser;
const release = Promise.withResolvers();

async function checkPageHeadingFocus(browser) {
  const page = await browser.newPage({ viewport: { width: 320, height: 820 }, isMobile: true, hasTouch: true });
  try {
    await page.goto(origin);
    const link = (dest) => page.locator('.navigation [data-go="' + dest + '"]');
    const heading = page.locator('[data-page]:not([hidden]) h1');
    for (const dest of ['setup', 'diagnostics', 'accounts', 'tasks', 'automation', 'monitoring', 'home']) {
      await link(dest).tap();
      await expect(heading).toBeFocused();
      await expect(heading).toHaveCSS('outline-style', 'none');
    }
    await page.emulateMedia({ colorScheme: 'dark' });
    await link('setup').press('Enter');
    await expect(heading).toBeFocused();
    await expect(heading).toHaveCSS('outline-style', 'none');
    await page.keyboard.press('Tab');
    const authorize = page.locator('[data-action="authorize"]');
    await expect(authorize).toBeFocused();
    await expect(authorize).toHaveCSS('outline-style', 'solid');
    await page.goBack();
    await expect(heading).toHaveText('工作台');
    await expect(heading).toBeFocused();
    await expect(heading).toHaveCSS('outline-style', 'none');
  } finally {
    await page.close();
  }
}

async function checkTaskFilters(page) {
  const root = page.locator('[data-page=tasks]');
  const source = root.locator('[name=source]');
  const next = root.locator('[name=more]');
  const search = root.locator('[name=q]');
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const requests = [];
  const pattern = '**/api/tasks?*';
  await page.route(pattern, async route => {
    const query = new URL(route.request().url()).searchParams;
    requests.push(query);
    const platform = query.get('source');
    if (platform === 'web') await first.promise;
    if (platform === 'schedule') await second.promise;
    const task = { id: 'one', cwd: project, prompt: 'fixture-' + platform, source: platform, status: 'completed', createdAt: 1 };
    await route.fulfill({ json: { tasks: [task], projects: [], more: !query.get('q') } });
  });
  try {
    await source.selectOption('web');
    await expect.poll(() => requests.length).toBe(1);
    await source.selectOption('schedule');
    first.resolve();
    await expect.poll(() => requests.length).toBe(2);
    await expect(root.locator('.op-list')).not.toContainText('fixture-web');
    second.resolve();
    await expect(root.locator('summary')).toContainText('fixture-schedule');
    await search.fill('unfinished');
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect.poll(() => requests.length).toBe(3);
    assert.equal(requests.at(-1).has('q'), false);
    await next.evaluate(b => { b.click(); b.click(); });
    await expect(root.locator('[data-page-number]')).toHaveText('第 2 页');
    await search.press('Enter');
    await expect(next).toBeHidden();
    assert.equal(requests.at(-1).get('q'), 'unfinished');
    assert.equal(requests.at(-1).get('offset'), '0');
    await page.setViewportSize({ width: 360, height: 800 });
    expect(await root.locator('[name=range]').evaluate(n => n.clientWidth)).toBeGreaterThan(220);
  } finally {
    first.resolve();
    second.resolve();
    await page.unroute(pattern);
  }
}

async function checkTaskConversations(page) {
  const pattern = '**/api/tasks?*';
  const turns = Array.from({ length: 11 }, (_, i) => ({
    id: 'im-' + (11 - i), cwd: project, source: 'feishu', status: i === 0 ? 'running' : 'completed',
    prompt: '指令 ' + (11 - i), createdAt: 100 - i, threadId: 'shared-thread', result: '结果 ' + (11 - i),
  }));
  await page.route(pattern, route => {
    const query = new URL(route.request().url()).searchParams;
    assert.equal(query.get('view'), 'conversations');
    const matched = query.get('q') === '[ok]';
    const offset = Number(query.get('turnOffset.im-11') ?? (matched ? 10 : 0));
    const conversation = {
      id: 'im-1', imId: 1, count: turns.length, title: turns.at(-1).prompt, pageSize: 10, offset,
      turns: turns.slice(offset, offset + 10),
      ...(matched ? { match: { id: 'im-1', field: 'result', count: 1, excerpt: turns.at(-1).result } } : {}),
    };
    return route.fulfill({ json: { tasks: [{ ...turns[0], conversation }], projects: [], more: false } });
  });
  try {
    await page.goto(origin + '/tasks?source=im&range=all');
    const row = page.locator('[data-page=tasks] .task-record');
    await expect(row).toHaveCount(1);
    await expect(row.locator('summary')).toContainText('对话 #1');
    await expect(row.locator('summary')).toContainText('11 轮');
    await row.locator('summary').click();
    await expect(row.locator('a')).toHaveCount(1);
    await expect(row.locator('#run-im-11-cancel')).toBeVisible();
    await row.getByText('较早记录').click();
    await expect(row.getByText('结果 1', { exact: true })).toBeVisible();
    await expect(row.locator('.task-detail-meta')).toHaveCount(1);
    await row.getByText('较新记录').click();
    await expect(row.locator('.task-detail-meta')).toHaveCount(10);
    const search = page.locator('[data-page=tasks] [name=q]');
    turns.at(-1).result = 'literal <img> [OK]';
    await search.fill('[ok]');
    await search.press('Enter');
    await expect(row.locator('summary mark')).toHaveText('[OK]');
    await expect(row.locator('summary')).toContainText('匹配 1 轮 · 回复');
    await row.locator('summary').click();
    await expect(row.locator('.task-result mark')).toHaveText('[OK]');
    await expect(row.locator('img')).toHaveCount(0);
    await expect(row.getByText('2 / 2')).toBeVisible();
    await search.fill('');
    await expect(row.locator('.task-turn')).toHaveCount(10);
    await expect(row.locator('mark')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally {
    await page.unroute(pattern);
  }
}

async function checkHistoryPaging(page) {
  const pattern = '**/api/tasks?*';
  const requests = [];
  await page.route(pattern, route => {
    const q = new URL(route.request().url()).searchParams;
    requests.push(q);
    const offset = Number(q.get('offset')), limit = Number(q.get('limit'));
    const total = q.get('quick') === 'failed' ? 1 : 100021;
    const tasks = Array.from({ length: Math.min(limit, total - offset) }, (_, i) => {
      const id = 'page-' + (i + offset);
      const task = { id, prompt: '测试记录 ' + id, threadId: id, source: 'web', cwd: project, status: 'completed',
        createdAt: Date.now() - 86400000 * (i % 4 === 3 ? 9 : i % 4), result: '详细结果' };
      return { ...task, result: '', conversation: { id, title: task.prompt, count: 1, pageSize: 10, offset: 0,
        turns: q.getAll('expand').includes(id) ? [task] : [] } };
    });
    return route.fulfill({ json: { tasks, total, more: offset + limit < total, projects: [project],
      facets: { all: 100021, running: 0, approval: 0, failed: 1 } } });
  });
  await page.route('**/codex?thread=page-*', route => route.fulfill({ contentType: 'text/html', body: '<p>Codex</p>' }));
  try {
    await page.goto(origin + '/tasks');
    const root = page.locator('[data-page=tasks]');
    const records = root.locator('.task-record');
    await expect(records).toHaveCount(20);
    await expect(root.locator('.task-turn')).toHaveCount(0);
    assert.equal(requests.at(-1).get('summary'), '1');
    await root.locator('[data-quick=failed]').click();
    await expect(records).toHaveCount(1);
    await root.locator('[data-quick=""]').click();
    await expect(records).toHaveCount(20);
    await root.locator('[name=limit]').selectOption('50');
    await expect(records).toHaveCount(50);
    await root.locator('[name=more]').click();
    await expect(root.locator('[data-page-number]')).toHaveText('2 / 2001 页');
    assert.equal(requests.at(-1).get('after'), 'page-49');
    await root.getByLabel('跳转页码').fill('2001');
    await root.getByRole('button', { name: '跳转' }).click();
    await expect(records).toHaveCount(21);
    assert.equal(requests.at(-1).get('offset'), '100000');
    const chosen = root.locator('#run-page-100015');
    await chosen.locator('summary').click();
    await expect(chosen.locator('.task-result')).toContainText('详细结果');
    const scroll = await page.evaluate(() => scrollY);
    await chosen.getByRole('link').click();
    await page.waitForURL('**/codex?thread=page-100015');
    await page.goBack();
    await expect(chosen.locator('.task-result')).toBeVisible();
    await expect(root.locator('[data-page-number]')).toHaveText('2001 / 2001 页');
    await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(scroll - 60);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally {
    await page.unroute(pattern);
    await page.unroute('**/codex?thread=page-*');
  }
}

async function checkTaskRefreshFocus(page) {
  const task = {
    id: 'focus-fixture', cwd: project, prompt: 'focus fixture', source: 'web',
    status: 'running', createdAt: 1, threadId: 'focus-thread', result: '初始结果',
  };
  const pattern = '**/api/tasks?*';
  await page.route(pattern, route => route.fulfill({ json: { tasks: [task], projects: [], more: false } }));
  try {
    await page.goto(origin + '/tasks');
    const row = page.locator('#run-focus-fixture');
    await row.locator('summary').click();
    const openChat = row.getByRole('link', { name: '打开对话' });
    await openChat.focus();
    task.result = '自动更新的结果';
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(row).toContainText(task.result);
    await expect(openChat).toBeFocused();
    const cancel = row.getByRole('button', { name: '取消任务' });
    await cancel.click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    task.result = '确认期间更新的结果';
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(row).toContainText(task.result);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(cancel).toBeFocused();
  } finally {
    await page.unroute(pattern);
  }
}

async function checkScheduleRefreshFocus(page) {
  const schedule = {
    id: 'focus-plan', cwd: project, name: '焦点测试计划', prompt: '测试计划',
    status: 'pending', enabled: 0, nextAt: Date.now() + 60000, zone: 'Asia/Shanghai',
    cadence: 'once', permission: 'read-only', dailyLimit: 1, timeoutMinutes: 30, note: '初始状态',
    threadId: 'focus-thread',
  };
  const pattern = '**/api/automation';
  await page.route(pattern, route => route.fulfill({ json: { schedules: [schedule], projects: [project], ready: true, modelState: 'ready' } }));
  try {
    await page.goto(origin + '/automation');
    const row = page.locator('article').filter({ hasText: schedule.name });
    const records = row.getByRole('link', { name: '执行记录' });
    await records.focus();
    schedule.note = '自动更新的计划状态';
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(row).toContainText(schedule.note);
    await expect(records).toBeFocused();
    const run = row.getByRole('button', { name: '立即执行' });
    await run.click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    schedule.note = '确认期间更新的计划状态';
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(row).toContainText(schedule.note);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(run).toBeFocused();
    const viewport = page.viewportSize();
    const planPanel = page.getByRole('region', { name: '执行计划' });
    await page.setViewportSize({ width: 1280, height: 840 });
    await expect(row.locator('.schedule-meta span')).toHaveCount(5);
    await expect(row.locator('.schedule-meta')).toContainText('计划时区');
    await row.locator('h3').click();
    await planPanel.screenshot({ path: artifact('automation-plan.png') });
    await page.setViewportSize({ width: 320, height: 640 });
    await page.emulateMedia({ colorScheme: 'dark' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    for (const action of await row.locator('.schedule-actions :is(button, a)').all()) {
      await expect(action).toBeVisible();
      const bounds = await action.boundingBox();
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(320);
    }
    await planPanel.screenshot({ path: artifact('automation-plan-mobile.png') });
    await page.emulateMedia({ colorScheme: null });
    await page.setViewportSize(viewport);
  } finally {
    await page.unroute(pattern);
  }
}
try {
  await waitForAppServer(server, origin);
  const inputs = [];
  await verifyFixtureModel(
    origin,
    async () => {
      browser = await chromium.launch(launchOptions());
      await checkPageHeadingFocus(browser);
      const page = await browser.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route(url => url.pathname === '/workbench.js', route => route.fulfill({ status: 502, body: '' }), { times: 1 });
      await page.goto(origin + '/tasks');
      const retry = page.getByRole('link', { name: '重新加载工作台' });
      await expect(retry).toBeVisible({ timeout: 10000 });
      await retry.click();
      const nav = (dest) => page.locator('.navigation [data-go="' + dest + '"]').click();
      const mobile = async () => {
        await page.setViewportSize({ width: 375, height: 800 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.setViewportSize({ width: 1280, height: 840 });
      };
      await expect(page.locator('[data-page=tasks] .op-list')).toContainText('暂无');
      await expect(page.getByText('本机访问', { exact: true })).toBeVisible();
      await expect(page.locator('.account-menu')).toBeHidden();
      await expect(page.locator('.task-pagination')).toBeHidden();
      await checkTaskFilters(page);
      await checkTaskConversations(page);
      await checkHistoryPaging(page);
      await checkTaskRefreshFocus(page);
      await checkScheduleRefreshFocus(page);
      await page.goto(origin + '/tasks');
      await expect(page.locator('[data-page=tasks] .op-list')).toContainText('暂无');
      await mobile();
      await nav('monitoring');
      await expect(page.locator('[data-charts] svg')).toHaveCount(4);
      await expect(page.locator('[data-connection]')).toHaveText('已连接');
      await expect(page.locator('[data-model-verification]')).toHaveText('验证通过');
      await expect(page.locator('[data-history-latency]')).toHaveText(/^\d+(\.\d+)? ms$/);
      const robotStatuses = page.locator('[data-bot-statuses]');
      await expect(robotStatuses.locator('.service-bot')).toHaveText(['飞书未配置', '钉钉未配置']);
      await expect(page.locator('[data-pending-row]')).toBeHidden();
      const monitorPattern = '**/api/monitoring?*';
      await page.route(monitorPattern, async route => {
        const response = await route.fetch();
        const data = await response.json();
        await route.fulfill({ response, json: {
          ...data, modelState: 'timeout', pendingChecks: 2,
          bots: [
            { platform: 'feishu', state: 'online', ownerBound: true },
            { platform: 'dingtalk', state: 'waiting', ownerBound: false },
          ],
        } });
      });
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await expect(robotStatuses.locator('.service-bot')).toHaveText(['飞书已连接', '钉钉等待重连']);
      await expect(page.locator('[data-model-verification]')).toHaveText('验证超时');
      await expect(page.locator('[data-pending-row]')).toBeVisible();
      await expect(page.locator('[data-pending-checks]')).toHaveText('2');
      await page.setViewportSize({ width: 320, height: 640 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(robotStatuses.locator('.service-bot').first()).toBeVisible();
      await page.emulateMedia({ colorScheme: null });
      await page.setViewportSize({ width: 1280, height: 840 });
      await expect(page.getByRole('link', { name: '机器人管理' })).toHaveAttribute('href', '/accounts#chat-robots');
      await page.unroute(monitorPattern);
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await expect(robotStatuses.locator('.service-bot')).toHaveText(['飞书未配置', '钉钉未配置']);
      await expect(page.locator('[data-pending-row]')).toBeHidden();
      await page.getByRole('link', { name: '机器人管理' }).click();
      await expect(page).toHaveURL(origin + '/accounts#chat-robots');
      await expect(page.locator('#chat-robots')).toBeVisible();
      await nav('monitoring');
      await expect(page.locator('[data-health]')).toBeVisible();
      const range = page.getByRole('group', { name: '趋势范围' });
      const initialRange = range.getByRole('radio', { name: '近 1 小时', exact: true });
      await expect(initialRange).toBeChecked();
      await initialRange.press('ArrowRight');
      await expect(range.getByRole('radio', { name: '近 24 小时' })).toBeChecked();
      const weekRequest = page.waitForResponse((response) => response.url().endsWith('/api/monitoring?hours=168'));
      const week = range.getByRole('radio', { name: '近 7 天' });
      await week.click();
      assert.equal((await weekRequest).ok(), true);
      await expect(week).toBeChecked();
      const services = page.locator('[data-services]');
      await expect(services.getByRole('link', { name: '连接诊断' })).toHaveAttribute('href', '/diagnostics');
      await expect(services.getByRole('link', { name: '任务记录' })).toHaveAttribute('href', '/tasks?range=day');
      await services.getByRole('link', { name: '任务记录' }).click();
      await expect(page.locator('[data-page=tasks] [name=range]')).toHaveValue('day');
      await mobile();
      await nav('automation');
      const panel = page.locator('[data-page=automation]');
      const click = (name) => panel.getByRole('button', { name, exact: true }).click();
      const form = panel.locator('form');
      await click('新建计划');
      await form.locator('[name=name]').fill('discarded-plan');
      await click('取消');
      await expect(form).toBeHidden();
      const add = async (name) => {
        await click('新建计划');
        await expect(form.locator('[name=name]')).toHaveValue('');
        await form.locator('[name=name]').fill(name);
        await form.locator('[name=prompt]').fill(name);
        await form.locator('[name=start]').fill('2040-01-01T00:00');
        await form.locator('[name=cadence]').selectOption('daily');
        await expect(form.locator('[name=cwd]')).toHaveValue(project);
        const advanced = panel.getByText('高级选项', { exact: true });
        const timeout = form.locator('[name=timeoutMinutes]');
        await advanced.click();
        await timeout.fill('0');
        await advanced.click();
        await click('保存计划');
        await expect(timeout).toBeVisible();
        await expect(form.locator('.app-field-error')).toHaveText(['请输入大于或等于 1 的值。']);
        await expect(timeout).toBeFocused();
        await timeout.fill('30');
        await expect(form.locator('.app-field-error')).toHaveCount(0);
        await mobile();
        await click('保存计划');
        await expect(panel.locator('article')).toContainText('已暂停');
      };
      const stored = Promise.withResolvers();
      const deliver = Promise.withResolvers();
      await page.route('**/api/automation', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        const response = await route.fetch();
        stored.resolve();
        await deliver.promise;
        await route.fulfill({ response });
      });
      const creating = add('sample-operation');
      try {
        await Promise.race([stored.promise, creating]);
        await nav('tasks');
        await nav('automation');
        await expect(panel.locator('article')).toHaveCount(1);
      } finally {
        deliver.resolve();
      }
      await creating;
      await expect(form).toBeHidden();
      await expect(form.locator('[name=name]')).toHaveValue('');
      await page.unroute('**/api/automation');
      await click('编辑');
      await expect(form.locator('[name=name]')).toHaveValue('sample-operation');
      await form.locator('[name=name]').fill('sample-operation-edited');
      await click('保存计划');
      await expect(panel.locator('article h3')).toHaveText('sample-operation-edited');
      await click('启用');
      await click('暂停');
      await click('立即执行');
      await page.locator('.app-confirmation button[value="confirm"]').click();
      await expect(panel.locator('article')).toContainText('已完成', { timeout: 20000 });
      expect(inputs.filter((text) => text === 'sample-operation')).toHaveLength(1);
      await panel.getByText('执行记录').click();
      const tasks = page.locator('[data-page=tasks]');
      await expect(tasks.locator('details')).toHaveCount(1);
      await tasks.locator('summary').click();
      await expect(tasks.locator('details')).toContainText('sample-operation');
      await expect(tasks.locator('details a')).toHaveAttribute('href', /thread=/);
      await tasks.locator('[name=source]').selectOption('web');
      await expect(tasks.locator('.op-list')).toContainText('暂无');
      await tasks.locator('[name=source]').selectOption('schedule');
      await expect(tasks.locator('summary')).toContainText('已完成');
      await nav('automation');
      await click('删除');
      await page.locator('.app-confirmation button[value="confirm"]').click();
      await expect(panel.locator('article')).toHaveCount(0);
      // Simulate a committed write whose response never reached the browser.
      let lost = false;
      await page.route('**/api/automation', async route => {
        if (route.request().method() !== 'POST' || lost) return route.continue();
        lost = true;
        expect((await route.fetch()).ok()).toBe(true);
        await route.abort();
      });
      await add('cancel-fixture');
      await expect(form).toBeVisible();
      await click('保存计划');
      await expect(form).toBeHidden();
      await expect(panel.locator('article')).toHaveCount(1);
      expect((await page.request.get(origin + '/api/automation').then(r => r.json())).schedules).toHaveLength(1);
      await page.unroute('**/api/automation');
      await click('立即执行');
      await page.locator('.app-confirmation button[value="confirm"]').click();
      await expect.poll(() => inputs.includes('cancel-fixture'), { timeout: 10000 }).toBe(true);
      await nav('tasks');
      const target = tasks.locator('details').filter({ hasText: 'cancel-fixture' });
      await target.locator('summary').click();
      await target.getByRole('button', { name: '取消任务' }).click();
      await page.locator('.app-confirmation button[value="confirm"]').click();
      await expect(target).toContainText('已取消', { timeout: 16000 });
      release.resolve();
      assert.deepEqual(errors, []);
      console.log(
        'Three operations pages, mobile, monitor, schedules, history, filtering and cancellation passed',
      );
    },
    {
      async beforeResponse(payload) {
        const text = payload.input.filter((i) => i.role === 'user').at(-1)?.content?.[0]?.text;
        inputs.push(text);
        if (text === 'cancel-fixture') await Promise.race([release.promise, Bun.sleep(25000)]);
      },
    },
  );
} finally {
  release.resolve();
  await browser?.close();
  await stopTestServer(server);
  const errors = await serverErrors;
  if (errors) console.error(errors.slice(-2000));
  await removeTestDirectory(stateDir);
}
