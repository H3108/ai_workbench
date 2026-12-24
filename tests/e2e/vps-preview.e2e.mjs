import assert from 'node:assert/strict';
import { networkInterfaces } from 'node:os';
import { chromium } from 'playwright';
import { launchOptions } from './browser-runtime.mjs';

// Restrict the optional LAN check to a private address assigned to this host.
const lan = process.argv.find(arg => arg.startsWith('--lan='))?.slice(6);
const local = process.argv.includes('--local');
const usePassword = process.argv.includes('--password');
if (process.argv.some(arg => arg.startsWith('--lan'))) {
  assert.ok(lan && !local && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(lan) &&
    Object.values(networkInterfaces()).flat().some(ip => ip?.family === 'IPv4' && ip.address === lan),
    'Pass a private IPv4 address assigned to this machine with --lan=<address>');
}
if (usePassword && (local || lan)) throw new Error('Password checks only run on the loopback simulator');
const origin = lan ? 'http://' + lan + ':18887' : local ? 'http://127.0.0.1:7878' : 'http://127.0.0.1:18787';
const password = process.env.WORKBENCH_TEST_PASSWORD;
if (usePassword && !password) throw new Error('Set WORKBENCH_TEST_PASSWORD for the local simulator');
delete process.env.WORKBENCH_TEST_PASSWORD;
const browser = await chromium.launch({
  ...launchOptions(),
  ...(lan ? { args: ['--no-proxy-server'] } : {}),
});
try {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.name));
  await page.route('**/*', route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  const status = () => page.request.get(origin + '/api/workbench/status', { maxRedirects: 0 });
  const metrics = () => page.request.get(origin + '/api/metrics', { maxRedirects: 0 });
  assert.equal((await status()).status(), 401);
  assert.equal((await metrics()).status(), 401);
  const [auth] = await Promise.all([
    page.waitForResponse(origin + '/api/auth/status'),
    page.goto(origin + '/login'),
  ]);
  assert.equal(auth.status(), 200);
  const { passwordRequired, methods } = await auth.json();
  if (!lan && !local) assert.equal(passwordRequired, true);
  assert.ok(methods.some(method => method.provider === 'cloud' && method.state === 'ready'));
  await page.locator('#cloud-button').waitFor();
  assert.equal(await page.isVisible('#password-form'), false);
  if (usePassword) {
    await page.click('#password-option');
    await page.fill('#instance-password', password);
    await page.click('#password-submit');
  } else {
    await page.click('#cloud-button');
  }
  await page.waitForURL(origin + '/');
  await page.reload();
  const session = await (await page.request.get(origin + '/api/auth/status')).json();
  assert.equal(session.identity?.kind, usePassword ? 'password' : 'cloud');
  const response = await status();
  assert.equal(response.status(), 200);
  const { appServer, account, model } = await response.json();
  const ready = appServer && ['chatgpt', 'apiKey', 'customApi'].includes(account) && model === 'ready';
  for (const name of ['home', 'setup', 'diagnostics', 'accounts', 'tasks', 'automation', 'monitoring']) {
    const link = page.locator('nav [data-go="' + name + '"]');
    await link.click();
    await page.locator('[data-page="' + name + '"] h1').waitFor();
    assert.equal(new URL(page.url()).pathname, await link.getAttribute('href'));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name);
    if (name === 'tasks') {
      await page.locator('[data-page=tasks] .task-record, [data-page=tasks] .op-empty:not([role=status])').first().waitFor();
      assert.equal(await page.locator('[data-page=tasks] .op-error').isVisible(), false);
    }
    if (name === 'home') assert.equal(await page.isEnabled('[data-action="open-codex"]'), ready);
  }
  const sample = await metrics();
  assert.equal(sample.status(), 200);
  assert.match(sample.headers()['cache-control'] ?? '', /no-store/i);
  const { historyListRequests, historyListP95Ms } = await sample.json();
  assert.ok(Number.isInteger(historyListRequests) && historyListRequests > 0 && historyListRequests <= 128);
  assert.ok(Number.isFinite(historyListP95Ms) && historyListP95Ms >= 0);
  console.log('任务列表 P95', historyListP95Ms, 'ms，样本数', historyListRequests);
  const entry = await page.request.get(origin + '/codex');
  assert.equal(new URL(entry.url()).pathname, ready ? '/codex' :
    (!appServer || ['failed', 'timeout'].includes(model) ? '/diagnostics' : '/setup'));
  if (ready) {
    await page.goto(origin + '/settings/plugins-settings');
    const rows = page.locator('#integrationListItems .integration-row');
    const refresh = page.locator('#integrationRefresh');
    await refresh.waitFor();
    const first = await rows.first().elementHandle({ timeout: 30000 });
    await refresh.click();
    // The list rebuilds its rows after a fresh RPC response.
    await page.waitForFunction(previous => !previous.isConnected, first);
    await rows.first().waitFor({ timeout: 30000 });
    assert.equal(await page.locator('#integrationListStatus').innerText(), '');
    console.log('插件目录刷新通过，当前条目数', await rows.count());
    await page.goto(origin + '/');
  }
  await page.click('.account-menu summary');
  await page.click('[data-view="session-logout"]');
  await page.waitForURL(origin + '/login');
  assert.equal((await status()).status(), 401);
  assert.equal((await metrics()).status(), 401);
  assert.deepEqual(errors, []);
  console.log((usePassword ? '实例密码' : '演示云账号') + '登录、七个工作台页面、Codex 入口检查和退出验证通过。');
  console.log(ready ? '模型连接已验证，尚未试跑真实任务。' : '仅可演示管理功能，模型入口尚未就绪。');
  if (!ready && process.argv.includes('--require-model')) process.exitCode = 1;
} finally {
  await browser.close();
}
