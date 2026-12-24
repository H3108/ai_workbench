import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { launchOptions, testOrigin } from './browser-runtime.mjs';

const browser = await chromium.launch(launchOptions());
try {
  const context = await browser.newContext({ viewport: { width: 320, height: 820 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const state = {
    account: 'signed-out', appServer: true, model: 'unchecked', gateway: null, login: null, loginError: '',
    runtime: { hostname: 'fixture-vps', platform: 'linux' },
    desktop: { target: 'dev@example.test', port: 22, project: '/projects/fixture' },
  };
  let statusFailed = true;
  let listingFailed = false;
  let verificationFailed = false;
  await page.route('**/api/workbench/**', async route => {
    const path = new URL(route.request().url()).pathname.replace('/api/workbench/', '');
    switch (path) {
      case 'status':
        return statusFailed ? route.fulfill({ status: 503, json: { error: '暂时无法读取状态' } }) : route.fulfill({ json: state });
      case 'login':
        state.login = { code: 'TEST-1234', url: 'https://auth.example.test/device' };
        break;
      case 'login/cancel':
        state.login = null;
        break;
      case 'login/custom-api/models':
        return listingFailed
          ? route.fulfill({ status: 422, json: { error: '服务商暂时拒绝读取模型列表。' } })
          : route.fulfill({ json: { baseUrl: 'https://example.test/v1', models: ['model-one', 'model-two'] } });
      case 'login/custom-api': {
        const { baseUrl, model, extraModels } = route.request().postDataJSON();
        state.account = 'customApi';
        state.gateway = { baseUrl, model, extraModels };
        break;
      }
      case 'verify':
        if (verificationFailed) return route.fulfill({ status: 503, json: { error: '暂时无法读取验证结果。' } });
        state.model = 'ready';
        state.verification = { finishedAt: '2026-12-18T00:00:00.000Z', durationMs: 312 };
        break;
      default:
        throw new Error('Unexpected workbench request ' + path);
    }
    return route.fulfill({ json: state });
  });

  let authenticated = true;
  await page.route('**/api/auth/status', route => route.fulfill({
    json: {
      authenticated, canLogout: authenticated, passwordRequired: true, setupRequired: false,
      identity: authenticated ? { kind: 'feishu', displayName: '测试飞书账号的显示名称很长也可以完整查看' } : null,
      methods: [{ provider: 'feishu', state: 'ready' }, { provider: 'dingtalk', state: 'unbound' }],
    },
  }));
  await page.route('**/api/auth/login', route => route.fulfill({ status: 401, json: { error: 'Incorrect password' } }));
  let settingsReads = 0;
  const loginSettings = { enabled: true, publicOrigin: 'https://fixture.test', providers: [
    { provider: 'feishu', editable: true, callback: 'https://fixture.test/api/auth/feishu/callback',
      configured: true, bound: true, name: '测试账号', clientId: 'fixture-id' },
    { provider: 'dingtalk', editable: true, callback: 'https://fixture.test/api/auth/dingtalk/callback',
      configured: false, bound: false },
    { provider: 'cloud', editable: false },
  ] };
  await page.route('**/api/auth/accounts', route => {
    if (++settingsReads === 1) return route.fulfill({ status: 502, json: { error: 'Account request failed. Please try again.' } });
    return route.fulfill({ json: loginSettings });
  });
  let feishuChanges = 0;
  await page.route('**/api/auth/feishu/app', route => {
    feishuChanges++;
    return route.fulfill({ json: loginSettings });
  });
  let savedApp;
  await page.route('**/api/auth/dingtalk/app', route => {
    assert.equal(route.request().method(), 'PUT');
    savedApp = route.request().postDataJSON();
    Object.assign(loginSettings.providers[1], { configured: true, clientId: savedApp.clientId });
    return route.fulfill({ json: loginSettings });
  });

  const snapshot = {
    project: '/projects/fixture', tasks: [],
    bots: [{ platform: 'feishu', appId: '', state: 'unconfigured', groups: [] },
      { platform: 'dingtalk', appId: '', state: 'unconfigured', groups: [] }],
  };
  let pendingRefresh;
  await page.route('**/api/im', route => { pendingRefresh = route; });
  await page.route('**/api/im/feishu', route => {
    snapshot.bots[0] = { ...snapshot.bots[0], appId: 'fixture-bot', state: 'online' };
    return route.fulfill({ json: snapshot });
  });

  const checkWidth = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.goto(testOrigin);
  await page.getByText('暂时无法读取状态', { exact: true }).waitFor();
  await page.locator('.account-menu summary').waitFor();
  statusFailed = false;
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await page.getByRole('heading', { name: '工作台', exact: true }).waitFor();
  assert.deepEqual(await page.locator('.navigation a:visible').allTextContents(), [
    '工作台', '模型设置', '连接诊断', '机器人集成', '任务记录', '自动化', '运行状态',
  ]);
  await checkWidth();
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    const accountMenu = page.locator('.account-menu');
    await accountMenu.locator('summary').click();
    await accountMenu.getByRole('link', { name: '机器人集成' }).waitFor();
    await accountMenu.getByText('飞书登录', { exact: true }).waitFor();
    await checkWidth();
    const dropdown = await accountMenu.locator('.account-dropdown').boundingBox();
    assert.ok(dropdown.x >= 0 && dropdown.x + dropdown.width <= 320);
    await page.locator('.top .brand').click();
    assert.equal(await accountMenu.getAttribute('open'), null);
    const navigation = await page.locator('.navigation a:visible, .session-navigation > :visible')
      .evaluateAll(nodes => nodes.map(node => {
        const style = getComputedStyle(node);
        return { label: node.textContent.trim(), background: style.backgroundColor, border: style.borderTopWidth };
      }));
    for (const { label, background, border } of navigation) {
      assert.equal(background, 'rgba(0, 0, 0, 0)', `${colorScheme}: ${label} uses a text-only style`);
      assert.equal(border, '0px', `${colorScheme}: ${label} has no border`);
    }
    const buttons = await page.locator('.tool-actions .outline:visible')
      .evaluateAll(nodes => nodes.map(node => {
        const style = getComputedStyle(node);
        return { label: node.textContent.trim(), background: style.backgroundColor, border: style.borderTopColor };
      }));
    for (const { label, background, border } of buttons) {
      assert.notEqual(background, 'rgba(0, 0, 0, 0)', `${colorScheme}: ${label} should have a background before hover`);
      assert.notEqual(border, 'rgba(0, 0, 0, 0)', `${colorScheme}: ${label} should have a border before hover`);
    }
    const primary = await page.locator('[data-action="next"]').evaluate(async button => {
      await Promise.all(button.getAnimations().map(animation => animation.finished));
      return getComputedStyle(button).backgroundColor;
    });
    assert.equal(primary, colorScheme === 'light' ? 'rgb(0, 101, 79)' : 'rgb(139, 226, 187)');
  }
  await page.emulateMedia({ colorScheme: 'light' });
  for (const name of ['Codex 桌面版连接', 'Claude Code 桌面版连接']) {
    await page.getByRole('button', { name }).click();
    await page.getByRole('dialog').waitFor();
    await page.getByRole('button', { name: '关闭', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.equal(await page.getByRole('button', { name }).evaluate(button => button === document.activeElement), true);
  }

  await page.getByRole('link', { name: '模型设置', exact: true }).click();
  await checkWidth();
  assert.equal(await page.title(), '模型设置 · 云开发工作台');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'dev-setup-title');
  await page.locator('[data-action="authorize"]').click();
  await page.getByText('TEST-1234', { exact: true }).waitFor();
  await page.getByRole('button', { name: '取消授权' }).click();
  await page.locator('#chatgpt-authorization').waitFor({ state: 'hidden' });
  await page.locator('[data-action="show-custom-api"]').click();
  await page.getByLabel('Base URL').fill('https://example.test');
  await page.getByLabel('服务商 API Key').fill('fixture-only');
  await page.getByRole('button', { name: '获取模型列表' }).click();
  const model = page.locator('#custom-api-model');
  await model.selectOption('model-two');
  listingFailed = true;
  await page.getByRole('button', { name: '获取模型列表' }).click();
  await page.getByText('服务商暂时拒绝读取模型列表。').waitFor();
  assert.equal(await model.inputValue(), 'model-two');
  await page.getByRole('button', { name: '保存第三方 API 配置' }).click();
  await page.getByText('第三方 API 配置已保存。下一步请验证模型连接。').waitFor();
  await page.locator('[data-action="verify-setup"]').click();
  await page.locator('[data-action="start"]').waitFor();
  await page.getByRole('link', { name: '连接诊断', exact: true }).click();
  await page.getByText('最近一次模型验证通过').waitFor();
  await page.locator('[data-view="diagnostic-host"]').filter({ hasText: 'fixture-vps · Linux' }).waitFor();
  assert.equal(await page.locator('[data-view="diagnostic-workbench"]').textContent(), '已响应');
  assert.ok(await page.getByRole('button', { name: '刷新服务状态' }).isVisible());
  assert.ok(await page.locator('[data-view="diagnostic-time"]').isVisible());
  const verificationDetails = page.getByText('验证详情');
  assert.ok((await verificationDetails.boundingBox())?.height >= 44);
  await verificationDetails.click();
  await page.getByText('312 毫秒').waitFor();
  await checkWidth();
  statusFailed = true;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.getByRole('heading', { name: '无法读取服务状态', exact: true }).waitFor();
  assert.equal(await page.locator('[data-view="diagnostic-workbench"]').textContent(), '读取失败');
  statusFailed = false;
  await page.getByRole('button', { name: '刷新服务状态' }).click();
  await page.getByText('最近一次模型验证通过').waitFor();
  verificationFailed = true;
  await page.getByRole('button', { name: '重新验证模型' }).click();
  await page.locator('[data-page="diagnostics"]').getByText('暂时无法读取验证结果。', { exact: true }).waitFor();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.getByText('最近一次模型验证通过').waitFor();
  await page.locator('.navigation a[data-go="coding"]:visible').waitFor();

  await page.getByRole('link', { name: '机器人集成', exact: true }).click();
  await checkWidth();
  assert.equal(await page.locator('#web-login').count(), 0);
  assert.equal(settingsReads, 0);
  const bot = page.locator('[data-im-platform="feishu"]');
  await bot.getByLabel('App ID').fill('fixture-bot');
  await bot.getByLabel('App Secret').fill('fixture-secret');
  assert.ok(pendingRefresh, 'A background refresh should still be in flight');
  await bot.getByRole('button', { name: '保存并连接' }).click();
  await bot.getByText('已连接，待绑定', { exact: true }).waitFor();
  const toast = page.locator('.workbench-toast:popover-open');
  await toast.getByText('机器人设置已保存。', { exact: true }).waitFor();
  await toast.getByRole('button', { name: '关闭通知' }).click();
  await toast.waitFor({ state: 'hidden' });
  await page.route('**/api/im/feishu/pairing', route => route.fulfill({ json: { command: '绑定 fixture-code' } }));
  await bot.getByRole('button', { name: '生成绑定指令' }).click();
  const pairingCode = bot.locator('[data-im-field="code"]');
  await bot.getByLabel('发给机器人的私聊指令').waitFor();
  assert.ok(await bot.getByRole('button', { name: '重新生成绑定指令' }).isEnabled());
  assert.match(await bot.locator('[data-im-field=code-clock]').textContent(), /剩余有效时间/);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } }));
  await page.setViewportSize({ width: 1280, height: 820 });
  await bot.getByRole('button', { name: '复制指令' }).scrollIntoViewIfNeeded();
  const positions = () => page.locator('[data-im-platform] form').evaluateAll(forms => forms.map(form => form.getBoundingClientRect().top + scrollY));
  const beforeCopy = await positions();
  assert.equal(beforeCopy[0], beforeCopy[1]);
  await bot.getByRole('button', { name: '复制指令' }).click();
  await toast.getByText('绑定指令已复制。请将指令发给机器人。').waitFor();
  assert.deepEqual(await positions(), beforeCopy);
  await toast.waitFor({ state: 'hidden' });
  assert.deepEqual(await positions(), beforeCopy);
  await page.setViewportSize({ width: 320, height: 820 });
  const project = page.locator('[data-im-workspace]');
  await project.locator('summary').click();
  await project.getByText('/projects/fixture', { exact: true }).waitFor();
  await checkWidth();
  const stale = { ...snapshot, bots: snapshot.bots.map(bot => ({ ...bot, appId: '', state: 'unconfigured' })) };
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/im')),
    pendingRefresh.fulfill({ json: stale }),
  ]);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
  assert.equal(await bot.getByLabel('App ID').inputValue(), 'fixture-bot');

  await page.unroute('**/api/im');
  snapshot.conversations = [{
    id: 1, platform: 'feishu', cwd: '/projects/fixture', projectless: false,
    threadId: 'original/thread', prompt: '首次任务', turnCount: 2,
    turns: [
      { id: 2, status: '运行中', prompt: '检查环境', result: '', createdAt: 2000 },
      { id: 1, status: '已完成', prompt: '首次任务', result: '已完成第一轮', createdAt: 1000 },
    ],
  }];
  snapshot.projects = [
    { cwd: '/projects/fixture', name: '默认项目' },
    { cwd: '/projects/alternate', name: '另一个项目' },
  ];
  snapshot.bots[0] = {
    ...snapshot.bots[0], ownerBound: true,
    groups: [{ chatId: 'bound-group', label: '验收群', confirmed: 1, cwd: '/projects/fixture' }],
  };
  await page.route('**/api/im', route => route.fulfill({ json: snapshot }));
  await page.locator('[data-im-refresh]').click();
  const conversations = page.locator('[data-im-tasks]');
  await conversations.getByText('对话 #1', { exact: true }).waitFor();
  assert.equal(await conversations.locator('li').count(), 1);
  assert.equal(await conversations.locator('a').getAttribute('href'), '/codex?thread=original%2Fthread');
  await conversations.getByText('2 轮执行记录').click();
  await conversations.getByText('已完成第一轮').waitFor();
  snapshot.conversations[0].turns[0].result = '第二轮完成';
  snapshot.conversations[0].turns[0].status = '已完成';
  await page.locator('[data-im-refresh]').click();
  await conversations.getByText('第二轮完成').waitFor();
  await checkWidth();
  const manage = bot.getByRole('button', { name: '管理群聊' });
  await manage.click();
  assert.equal(await pairingCode.inputValue(), '');
  const groups = page.locator('#im-group-dialog');
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }));
  await groups.getByRole('button', { name: '复制指令' }).click();
  await toast.getByText('指令已复制。', { exact: true }).waitFor();
  const pasteTarget = await groups.evaluateHandle(dialog => {
    const input = document.createElement('input');
    dialog.append(input);
    input.focus();
    return input;
  });
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+v' : 'Control+v');
  assert.equal(await pasteTarget.evaluate(input => input.value), '绑定此群');
  await pasteTarget.evaluate(input => input.remove());
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } }));
  const boundGroup = groups.locator('[data-group-id="bound-group"]');
  await boundGroup.getByRole('button', { name: '项目', exact: true }).click();
  const select = boundGroup.getByLabel('执行项目');
  await select.selectOption('/projects/alternate');
  await select.focus();
  snapshot.bots[0].groups.push({ chatId: 'new-group', label: '新群聊请求', confirmed: 0 });
  await groups.getByText('新群聊请求', { exact: true }).waitFor();
  assert.equal(await select.inputValue(), '/projects/alternate');
  assert.equal(await select.evaluate(control => document.activeElement === control), true);
  await checkWidth();
  let savedProject;
  await page.route('**/api/im/feishu/group', route => {
    savedProject = route.request().postDataJSON();
    snapshot.bots[0].groups[0].cwd = savedProject.cwd;
    return route.fulfill({ json: snapshot });
  });
  await boundGroup.getByRole('button', { name: '保存项目' }).click();
  await boundGroup.getByText('另一个项目', { exact: true }).waitFor();
  await toast.getByText('群聊执行项目已更新。', { exact: true }).waitFor();
  assert.equal(await toast.evaluate(node => node.closest('dialog')?.id), 'im-group-dialog');
  await checkWidth();
  assert.equal(savedProject.cwd, '/projects/alternate');
  await page.keyboard.press('Escape');
  await groups.waitFor({ state: 'hidden' });
  assert.equal(await manage.evaluate(control => document.activeElement === control), true);

  await bot.getByLabel('App Secret').fill('clear-on-navigation');
  await page.locator('nav [data-go="home"]').click();
  assert.equal(await bot.locator('input[name="secret"]').inputValue(), '');
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/im'), { timeout: 3000 }),
    page.locator('nav [data-go="accounts"]').click(),
  ]);
  assert.equal(settingsReads, 0);
  await page.locator('.account-menu summary').click();
  await page.getByRole('button', { name: '第三方登录设置' }).click();
  const dialog = page.locator('#login-dialog');
  await dialog.getByRole('button', { name: '重试' }).click();
  await dialog.getByText('已绑定 测试账号').waitFor();
  const provider = dialog.getByLabel('登录平台');
  assert.deepEqual(await provider.locator('option').allTextContents(), ['飞书', '钉钉']);
  await dialog.getByLabel('App ID').fill('another-id');
  await dialog.getByLabel('App Secret').fill('discard-me');
  await dialog.getByRole('button', { name: '保存应用' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: '取消' }).click();
  await page.getByRole('alertdialog').waitFor({ state: 'hidden' });
  assert.equal(feishuChanges, 0);
  await provider.selectOption('dingtalk');
  const secret = dialog.getByLabel('Client Secret');
  assert.equal(await secret.inputValue(), '');
  await dialog.getByLabel('Client ID').fill('fixture-login');
  await secret.fill('fixture-secret');
  await dialog.getByRole('button', { name: '保存应用' }).click();
  await dialog.getByText('待绑定', { exact: true }).waitFor();
  assert.deepEqual(savedApp, { clientId: 'fixture-login', clientSecret: 'fixture-secret' });
  assert.equal(await secret.inputValue(), '');
  await dialog.getByRole('button', { name: '授权并绑定所有者' }).waitFor();
  assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth));
  await secret.fill('discard-on-close');
  await page.keyboard.press('Escape');
  await page.locator('.account-menu summary:focus').waitFor();
  assert.equal(await dialog.locator('[name="clientSecret"]').inputValue(), '');
  assert.equal(await bot.getByLabel('App ID').inputValue(), 'fixture-bot');

  await page.route('**/api/auth/dingtalk/start', route => {
    assert.deepEqual(route.request().postDataJSON(), { bind: true, returnTo: '/accounts' });
    return route.fulfill({ json: { url: testOrigin + '/accounts?provider=dingtalk&accountResult=cancelled' } });
  });
  await page.locator('.account-menu summary').click();
  await page.getByRole('button', { name: '第三方登录设置' }).click();
  await provider.selectOption('dingtalk');
  await dialog.getByRole('button', { name: '授权并绑定所有者' }).click();
  await dialog.getByRole('status').filter({ hasText: /取消/ }).waitFor();
  await dialog.getByRole('button', { name: '授权并绑定所有者' }).waitFor();
  assert.equal(await provider.inputValue(), 'dingtalk');
  assert.equal(new URL(page.url()).search, '');
  await dialog.getByRole('button', { name: '关闭登录设置' }).click();

  authenticated = false;
  await page.goto(testOrigin + '/login?next=/codex');
  await page.getByRole('button', { name: '飞书登录' }).waitFor();
  assert.equal(await page.locator('[data-login-provider="dingtalk"]').isVisible(), false);
  await page.getByText('首次使用飞书或钉钉？', { exact: true }).click();
  assert.equal(await page.getByRole('link', { name: '绑定钉钉' }).getAttribute('href'), '/accounts?provider=dingtalk');
  await checkWidth();
  const password = page.getByLabel('实例密码', { exact: true });
  await password.fill('wrong-fixture-password');
  await page.getByRole('button', { name: '显示密码' }).click();
  assert.equal(await password.getAttribute('type'), 'text');
  await page.getByRole('button', { name: '隐藏密码' }).click();
  assert.equal(await password.getAttribute('type'), 'password');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('alert').waitFor();
  assert.equal(await password.getAttribute('aria-invalid'), 'true');
  assert.equal(await password.evaluate(input => input === document.activeElement), true);
  await password.fill('new-fixture-password');
  assert.equal(await page.getByRole('alert').isVisible(), false);
  assert.deepEqual(errors, []);
  console.log('Workbench mobile navigation, dialogs, authorization, model retry, diagnostics, account retry, robot refresh and login passed');
} finally {
  await browser.close();
}
