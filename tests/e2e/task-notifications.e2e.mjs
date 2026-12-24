import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { codexTestUrl, launchOptions } from './browser-runtime.mjs';

const browser = await chromium.launch(launchOptions());
const context = await browser.newContext({ ignoreHTTPSErrors: true });
const errors = [];
const threads = ['first', 'second'].map(id => ({
  id, name: id === 'first' ? 'First chat' : 'Second chat',
  cwd: '/tmp/notifications', status: { type: 'idle' },
}));

await context.addInitScript(() => {
  if (window !== top) return;
  localStorage.setItem('codex-webui-locale', 'en');
  const mode = new URL(location.href).searchParams.get('notificationTest');
  const control = window.notificationTest = {
    permission: mode === 'denied' ? 'denied' : 'default',
    result: 'granted', requests: 0, messages: [], focused: false,
    windowFocused: false, constructorError: false,
  };
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => !control.focused });
  document.hasFocus = () => control.focused;
  window.focus = () => { control.windowFocused = true; };
  if (mode === 'insecure') Object.defineProperty(window, 'isSecureContext', { value: false });
  if (mode === 'unsupported') {
    Object.defineProperty(window, 'Notification', { value: undefined, configurable: true });
    return;
  }
  window.Notification = class {
    static get permission() { return control.permission; }
    static async requestPermission() {
      control.requests++;
      control.permission = control.result;
      return control.permission;
    }
    constructor(title, options) {
      if (control.constructorError) throw new TypeError('Notification unavailable');
      Object.assign(this, options, { title });
      control.messages.push(this);
    }
    close() { this.closed = true; }
  };
});
await context.route('**/api/config', route => route.fulfill({ json: {
  defaultCwd: threads[0].cwd, home: '/tmp', fixedProject: true,
} }));
await context.routeWebSocket('**/ws', socket => {
  socket.onMessage(raw => {
    const { id, method, params } = JSON.parse(raw);
    let result = { data: [] };
    if (method === 'thread/list') result = { data: threads };
    if (method === 'thread/read' || method === 'thread/resume') {
      result = { thread: { ...threads.find(thread => thread.id === params.threadId), turns: [] } };
    }
    socket.send(JSON.stringify({ type: 'rpc/result', id, result }));
  });
  socket.send(JSON.stringify({ type: 'bridge/status', status: 'connected' }));
});

async function pageFor(mode = '') {
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  const url = new URL(codexTestUrl());
  if (mode) url.searchParams.set('notificationTest', mode);
  await page.goto(url.href);
  await page.waitForFunction(() => globalThis.__codexWebuiDebug?.state.connected);
  await page.evaluate(() => globalThis.__codexWebuiDebug.openSettings('general-settings'));
  return page;
}
const toggle = page => page.locator('#settingsTaskNotifyToggle');
const status = page => page.locator('#settingsTaskNotifyStatus');
const change = page => page.locator('#settingsTaskNotifyRow .settings-switch').click();
const event = (page, turn, threadId = 'second', state = 'completed') =>
  page.evaluate(({ turn, threadId, state }) =>
    globalThis.__codexWebuiDebug.notify('turn/completed', { threadId, turn: { id: turn, status: state, items: [] } }),
  { turn, threadId, state });
const messages = page => page.evaluate(() => window.notificationTest.messages.map(({ title, body, tag }) => ({ title, body, tag })));
const waitForClaim = (page, turn) => page.waitForFunction(async turnId => {
  const opened = indexedDB.open('codex-webui-task-notifications', 1);
  const db = await new Promise((resolve, reject) => {
    opened.onsuccess = () => resolve(opened.result);
    opened.onerror = () => reject(opened.error);
    opened.onupgradeneeded = () => opened.result.createObjectStore('notifications');
  });
  try {
    const request = db.transaction('notifications').objectStore('notifications').get('recent');
    const entries = await new Promise(resolve => { request.onsuccess = () => resolve(request.result ?? []); });
    return entries.some(key => JSON.parse(key)[1] === turnId);
  } finally { db.close(); }
}, turn);

try {
  const page = await pageFor();
  assert.equal(await toggle(page).isChecked(), false);
  assert.match(await status(page).innerText(), /Enable to grant/);
  assert.equal(await page.evaluate(() => notificationTest.requests), 0);
  await page.evaluate(() => { notificationTest.result = 'default'; });
  await change(page);
  assert.equal(await toggle(page).isChecked(), false);
  assert.equal(await page.evaluate(() => notificationTest.requests), 1);
  await page.evaluate(() => { notificationTest.result = 'granted'; });
  await change(page);
  await page.waitForFunction(() => document.querySelector('#settingsTaskNotifyToggle').checked);
  assert.match(await status(page).innerText(), /enabled/);
  await page.evaluate(() => globalThis.__codexWebuiDebug.closeSettings());
  await page.evaluate(() => globalThis.__codexWebuiDebug.openThread('first'));

  const second = await pageFor();
  await second.evaluate(() => { notificationTest.permission = 'granted'; window.dispatchEvent(new Event('focus')); });
  assert.equal(await toggle(second).isChecked(), true);
  assert.equal(await second.evaluate(() => notificationTest.requests), 0);
  await second.evaluate(() => globalThis.__codexWebuiDebug.closeSettings());
  await second.evaluate(() => globalThis.__codexWebuiDebug.openThread('first'));

  await Promise.all([event(page, 'done'), event(second, 'done')]);
  await waitForClaim(page, 'done');
  await page.waitForTimeout(250);
  const firstResults = [...await messages(page), ...await messages(second)];
  assert.equal(firstResults.length, 1);
  assert.equal(firstResults[0].title, 'Task completed');
  assert.equal(firstResults[0].body, 'Second chat');
  const winner = (await messages(page)).length ? page : second;
  await winner.evaluate(() => notificationTest.messages[0].onclick());
  await winner.waitForFunction(() => globalThis.__codexWebuiDebug.state.active?.id === 'second');
  assert.equal(await winner.evaluate(() => notificationTest.windowFocused && notificationTest.messages[0].closed), true);

  await Promise.all([event(page, 'done'), event(second, 'done')]);
  await event(page, 'failure', 'second', 'failed');
  await event(second, 'stopped', 'first', 'interrupted');
  await page.waitForFunction(() => notificationTest.messages.some(message => message.title === 'Task execution failed'));
  await second.waitForFunction(() => notificationTest.messages.some(message => message.title === 'Task interrupted'));
  assert.equal((await messages(page)).length + (await messages(second)).length, 3);

  await page.evaluate(async () => {
    await globalThis.__codexWebuiDebug.openThread('first');
    notificationTest.focused = true;
  });
  await Promise.all([event(page, 'visible', 'first'), event(second, 'visible', 'first')]);
  await waitForClaim(second, 'visible');
  await second.waitForTimeout(250);
  assert.equal((await messages(page)).length + (await messages(second)).length, 3);
  await page.evaluate(() => {
    notificationTest.focused = false;
    globalThis.__codexWebuiDebug.openSettings('general-settings');
  });
  await change(page);
  await second.evaluate(() => globalThis.__codexWebuiDebug.openSettings('general-settings'));
  await second.waitForFunction(() => !document.querySelector('#settingsTaskNotifyToggle').checked);
  await event(second, 'disabled');
  await second.waitForTimeout(200);
  assert.equal((await messages(page)).length + (await messages(second)).length, 3);

  for (const [mode, hint] of [['denied', /blocked/], ['unsupported', /unavailable/], ['insecure', /HTTPS/]]) {
    const other = await pageFor(mode);
    assert.equal(await toggle(other).isChecked(), false);
    assert.equal(await toggle(other).isDisabled(), true);
    assert.match(await status(other).innerText(), hint);
    assert.equal(await other.evaluate(() => notificationTest.requests), 0);
    await other.close();
  }
  await page.bringToFront();
  await page.evaluate(() => { notificationTest.permission = 'granted'; window.dispatchEvent(new Event('focus')); });
  await change(page);
  await page.waitForFunction(() => document.querySelector('#settingsTaskNotifyToggle').checked);
  await page.evaluate(() => {
    notificationTest.constructorError = true;
    globalThis.__codexWebuiDebug.closeSettings();
  });
  await event(page, 'constructor-failure');
  await page.waitForFunction(() => document.querySelector('#settingsTaskNotifyToggle').disabled);
  assert.match(await status(page).textContent(), /unavailable/);
  assert.deepEqual(errors, []);
  console.log('Notification permission, foreground filtering, multi-tab deduplication, results, click navigation and compatibility passed');
} finally {
  await browser.close();
}
