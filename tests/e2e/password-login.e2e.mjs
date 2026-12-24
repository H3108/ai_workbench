import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { artifact, fixtureEnvironment, launchOptions, removeTestDirectory, root } from './browser-runtime.mjs';

const password = 'correct horse battery staple';
const host = Object.values(networkInterfaces()).flat().find(entry => entry?.family === 'IPv4' && !entry.internal)?.address;
assert.ok(host, 'A LAN IPv4 address is required');
const port = await new Promise((resolve, reject) => {
  const socket = createServer().once('error', reject);
  socket.listen(0, '127.0.0.1', () => {
    const { port } = socket.address();
    socket.close(error => error ? reject(error) : resolve(port));
  });
});
const origin = `http://${host}:${port}`;
const state = await mkdtemp(join(tmpdir(), 'workbench-password-login-'));
const server = Bun.spawn([process.execPath, 'server/index.ts'], {
  cwd: root,
  env: { ...fixtureEnvironment(state), HOST: '0.0.0.0', PORT: String(port),
    CODEX_WEBUI_AUTH_STORE: join(state, 'auth.json'), AI_WORKBENCH_PASSWORD: password },
  stdout: 'ignore', stderr: 'ignore',
});
let browser;
try {
  const deadline = Date.now() + 10_000;
  while (!(await fetch(`http://127.0.0.1:${port}/api/health`).catch(() => null))?.ok) {
    assert.ok(Date.now() < deadline && server.exitCode === null, 'Test server failed to start');
    await Bun.sleep(50);
  }
  for (const route of ['/api/health', '/api/events', '/app.bundle.js']) {
    assert.equal((await fetch(origin + route)).status, 401);
  }
  assert.equal((await fetch(origin + '/favicon.svg')).status, 200);

  const options = launchOptions();
  browser = await chromium.launch({ ...options, args: [...(options.args || []), '--no-proxy-server'] });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(6000);
  await page.goto(origin + '/login?next=/codex');
  await page.locator('#instance-password').waitFor();
  assert.equal(new URL(page.url()).pathname, '/login');
  assert.equal(await page.locator('#confirm-password').isVisible(), false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.locator('#instance-password').fill('wrong password');
  await page.locator('#password-submit').click();
  await page.locator('#login-feedback').waitFor();
  assert.match(await page.locator('#login-feedback').textContent(), /密码/);

  await page.locator('#instance-password').fill(password);
  await page.locator('#password-submit').click();
  await page.waitForURL(url => url.pathname !== '/login');
  const cookie = (await page.context().cookies()).find(entry => entry.name === 'codex_webui_session');
  assert.equal(cookie?.httpOnly, true);
  assert.equal(cookie?.sameSite, 'Strict');
  assert.equal((await page.request.get(origin + '/api/health')).status(), 200);
  assert.equal((await page.request.get(origin + '/app.bundle.js')).status(), 200);
  const direct = await browser.newPage({ locale: 'en-US', viewport: { width: 320, height: 480 } });
  await direct.addInitScript(() => localStorage.setItem('codex-webui-locale', 'en'));
  await direct.route('**/api/auth/status', route => route.fulfill({ status: 503, json: { error: 'Fixture outage' } }), { times: 1 });
  await direct.goto(origin + '/codex');
  const retry = direct.getByRole('button', { name: 'Retry' });
  await retry.waitFor();
  assert.match(await direct.locator('#codexStartupError').innerText(), /Could not check login status/);
  assert.equal(await direct.locator('#app').isVisible(), false);
  assert.equal(await retry.evaluate(button => button === document.activeElement), true);
  await direct.screenshot({ path: artifact('codex-startup-retry.png') });
  await retry.press('Enter');
  await direct.locator('#passwordInput').fill(password);
  await direct.locator('#passwordLoginButton').click();
  await direct.locator('#passwordGate').waitFor({ state: 'hidden' });
  assert.equal((await direct.request.get(origin + '/api/health')).status(), 200);
  console.log('Current LAN password page, validation and session verified');
} finally {
  await browser?.close();
  if (process.platform === 'win32')
    await Bun.spawn(['taskkill.exe', '/PID', String(server.pid), '/T', '/F'], { stdout: 'ignore', stderr: 'ignore' }).exited;
  else server.kill();
  await server.exited;
  await removeTestDirectory(state);
}
