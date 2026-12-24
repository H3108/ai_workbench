import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { codexTestUrl, launchOptions, testOrigin } from './browser-runtime.mjs';

const threadId = process.env.CODEX_WEBUI_TEST_THREAD_ID;
assert.ok(threadId, 'Set CODEX_WEBUI_TEST_THREAD_ID to a completed chat in the test workspace');

const browser = await chromium.launch(launchOptions());
const errors = [];
async function openPage() {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(7000);
  await page.addInitScript(() => {
    if (window === window.top) localStorage.setItem('codex-webui-locale', 'en');
  });
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(codexTestUrl());
  await page.waitForFunction(() => globalThis.__codexWebuiDebug?.state.connected);
  return page;
}

function row(page) {
  return page.locator('.thread-item[data-id="' + threadId + '"]');
}

async function expandThreadGroup(page) {
  await row(page).waitFor({ state: 'attached' });
  const group = page.locator('.sidebar-project-group').filter({ has: row(page) });
  const heading = group.locator('.sidebar-project-row');
  const list = group.locator('.sidebar-project-threads');
  if (await heading.getAttribute('aria-expanded') === 'false') {
    assert.equal(await list.evaluate(element => element.inert), true);
    await heading.click();
  }
  assert.equal(await list.evaluate(element => element.inert), false);
}

async function rpc(method, params) {
  const response = await fetch(new URL('/api/rpc', testOrigin), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 1, method, params }),
  });
  assert.ok(response.ok);
  return response.json();
}

const original = await rpc('thread/read', { threadId, includeTurns: true });
assert.equal(original.type, 'rpc/result');
assert.equal(original.result.thread.turns.at(-1)?.status, 'completed');
const requestedName = '归档验收 ' + Date.now();
let archivedByTest = false;
try {
  const page = await openPage();
  const other = await openPage();
  await expandThreadGroup(page);
  await expandThreadGroup(other);
  await row(page).click();
  await page.locator('#conversation .user-message').first().waitFor();
  const rename = await rpc('thread/name/set', { threadId, name: requestedName });
  assert.equal(rename.type, 'rpc/result', rename.error);
  await row(other).getByText(requestedName).waitFor();
  assert.equal(await page.locator('#threadTitle').innerText(), requestedName);

  await row(page).getByRole('button', { name: 'Archive chat', exact: true }).click();
  await row(page).waitFor({ state: 'detached' });
  archivedByTest = true;
  await row(other).waitFor({ state: 'detached' });
  await page.goto(new URL('/settings/data-controls', testOrigin).href);
  const archived = page.locator('#archivedThreads [data-thread-id="' + threadId + '"]');
  await archived.getByText(requestedName).waitFor();
  await archived.getByRole('button', { name: 'Restore' }).click();
  await archived.waitFor({ state: 'detached' });
  archivedByTest = false;

  await page.goto(codexTestUrl());
  await expandThreadGroup(page);
  await row(page).click();
  await page.locator('#conversation .user-message').first().waitFor();
  assert.equal(await page.locator('#threadTitle').innerText(), requestedName);
  assert.deepEqual(errors, []);
  console.log('Rename, cross-tab update, archive, reload, restore and original history passed');
} finally {
  if (archivedByTest) await rpc('thread/unarchive', { threadId }).catch(() => {});
  await browser.close();
}
