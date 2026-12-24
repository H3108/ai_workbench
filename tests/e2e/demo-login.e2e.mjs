import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { fixtureEnvironment, launchOptions, removeTestDirectory, root } from './browser-runtime.mjs';

const listener = createServer();
await new Promise((done, fail) => listener.once('error', fail).listen(0, '127.0.0.1', done));
const { port } = listener.address();
await new Promise(done => listener.close(done));
const origin = 'http://127.0.0.1:' + port;
const directory = await mkdtemp(join(tmpdir(), 'workbench-demo-auth-'));
const env = {
  ...fixtureEnvironment(directory), HOST: '127.0.0.1', PORT: String(port), PATH: directory,
};
const launch = options => Bun.spawn([process.execPath, 'server/index.ts', '--demo-login'], {
  cwd: root, env: { ...env, ...options }, stdout: 'ignore', stderr: 'pipe',
});
let server;
let browser;
try {
  server = launch({ AI_WORKBENCH_PASSWORD: 'fixture-only-password' });
  const timeout = setTimeout(() => server.kill(), 8000);
  const stderr = await new Response(server.stderr).text();
  clearTimeout(timeout);
  assert.notEqual(await server.exited, 0);
  assert.match(stderr, /Demo login requires/);
  server = launch({});
  const deadline = Date.now() + 15000;
  while (!(await fetch(origin + '/api/auth/status').catch(() => null))?.ok) {
    assert.ok(server.exitCode === null && Date.now() < deadline, 'Demo login did not start');
    await Bun.sleep(80);
  }
  browser = await chromium.launch(launchOptions());
  const context = await browser.newContext();
  context.setDefaultTimeout(6500);
  const page = await context.newPage();
  await page.goto('http://localhost:' + port + '/login?next=/tasks');
  await page.waitForURL(origin + '/login?next=/tasks');
  await page.locator('#cloud-button').waitFor();
  assert.equal(await page.locator('#password-form').isVisible(), false);
  assert.equal((await context.request.get(origin + '/api/health')).status(), 401);
  await page.locator('#cloud-button').click();
  await page.waitForURL(origin + '/tasks');
  await page.reload();
  await page.locator('.account-menu summary').click();
  assert.ok((await context.request.get(origin + '/api/health')).ok());
  await page.getByRole('button', {name:'退出登录'}).click();
  await page.locator('#session-notice').waitFor();
  assert.equal((await context.request.get(origin + '/api/health')).status(), 401);
  await page.goto(origin + '/codex?thread=dev-demo');
  await page.waitForURL(url => url.pathname === '/login' && url.searchParams.get('next') === '/codex?thread=dev-demo');
  console.log('Demo login isolation, localhost redirect, reload, logout and Codex return path passed');
} finally {
  await browser?.close();
  if (server?.exitCode === null) server.kill();
  await server?.exited;
  await removeTestDirectory(directory);
}
