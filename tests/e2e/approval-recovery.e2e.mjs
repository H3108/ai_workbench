import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { launchOptions, codexTestUrl, testOrigin } from './browser-runtime.mjs';

const browser = await chromium.launch(launchOptions());
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const empty = await page.request.get(testOrigin + '/api/tasks/approvals?threadId=history');
  assert.equal(empty.status(), 200);
  assert.deepEqual(await empty.json(), { approvals: [] });
  await page.goto(codexTestUrl(), { waitUntil: 'networkidle' });
  await page.waitForFunction(() => globalThis.__codexWebuiDebug?.state.connected);
  const approval = (id) => ({
    id,
    method: 'item/commandExecution/requestApproval',
    params: { threadId: 'history', turnId: 't40', itemId: 'cmd' + id, command: 'fixture ' + id },
  });
  const reply = Promise.withResolvers();
  await page.route('**/api/tasks/approvals?threadId=history', async (route) => {
    await reply.promise;
    await route.fulfill({ json: { approvals: [approval(1), approval(2), approval(3)] } });
  });
  await page.evaluate(async (request) => {
    const api = globalThis.__codexWebuiDebug;
    const { state } = api;
    const turns = Array.from({ length: 41 }, (_, i) => ({
      id: 't' + i,
      status: i === 40 ? 'inProgress' : 'completed',
      items: [{ id: 'msg' + i, type: 'agentMessage', text: 'message ' + i, phase: 'final_answer' }],
    }));
    state.transport = 'ws';
    state.ws = {
      readyState: WebSocket.OPEN,
      send(raw) {
        const { method, id, params } = JSON.parse(raw);
        if (method === 'thread/read') {
          if (params.includeTurns) throw new Error('unexpected full history');
          state.pending.get(id)?.resolve({ thread: { id: 'history', cwd: state.config.defaultCwd, turns: [] } });
        } else if (method === 'thread/turns/list') {
          const offset = Number(params.cursor || 0);
          const end = offset + params.limit;
          state.pending
            .get(id)
            ?.resolve({
              data: [...turns].reverse().slice(offset, end),
              nextCursor: end < turns.length ? String(end) : null,
            });
        } else state.pending.get(id)?.resolve({ data: [] });
      },
    };
    if (!(await api.openThread('history'))) throw new Error('Failed to load approval fixture');
    if (state.active.turns.length !== 20) throw new Error('Expected a single page');
    api.request(request);
    api.request(request);
    api.notify('serverRequest/resolved', { requestId: 2 });
  }, approval(1));
  const cards = page.locator('[data-codex-approval-surface]');
  assert.equal(await cards.count(), 1);
  reply.resolve();
  await cards.filter({ hasText: 'fixture 3' }).waitFor({ timeout: 5000 });
  assert.equal(await cards.count(), 2);
  const messages = page.locator('.native-turn-timeline');
  const more = page.locator('.load-older');
  assert.equal(await messages.count(), 20);
  await more.click();
  assert.equal(await messages.count(), 40);
  await more.click();
  assert.equal(await messages.count(), 41);
  assert.equal(await more.count(), 0);
  assert.equal(await messages.first().getAttribute('data-turn-id'), 't0');
  assert.equal(await cards.count(), 2);
  await page.evaluate(() => {
    const api = globalThis.__codexWebuiDebug;
    api.notify('turn/completed', { threadId: 'history', turn: { id: 't39', status: 'completed' } });
    api.notify('serverRequest/resolved', { requestId: 1 });
  });
  assert.equal(await cards.count(), 1);
  assert.equal(await page.locator('#sendButton').getAttribute('data-turn-id'), 't40');
  await page.evaluate(() =>
    globalThis.__codexWebuiDebug.notify('turn/completed', {
      threadId: 'history',
      turn: { id: 't40', status: 'interrupted' },
    }),
  );
  assert.equal(await cards.count(), 0);
  const metrics = await page.request.get(testOrigin + '/api/metrics');
  assert.equal(metrics.status(), 200);
  assert.ok((await metrics.json()).rssBytes > 0);
  const answers = await page.evaluate(async () => {
    const api = globalThis.__codexWebuiDebug;
    const { state } = api;
    const sent = [];
    state.ws.send = (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type !== 'codex/response') return state.pending.get(msg.id)?.resolve({ data: [] });
      sent.push(msg);
      if (sent.length === 1) state.pending.get(msg.id)?.reject(new Error('try again'));
      else state.pending.get(msg.id)?.resolve({});
    };
    const params = {
      threadId: 'history',
      turnId: 't40',
      questions: [{ id: 'flavor', question: 'Choose', options: [{ label: 'blue' }] }],
    };
    api.request({ id: 33, method: 'item/tool/requestUserInput', params });
    const form = document.querySelector('.request-input');
    form.querySelector('select').selectedIndex = 1;
    form.requestSubmit();
    form.requestSubmit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (form.querySelector('button').disabled) throw new Error('could not retry rejected answer');
    form.requestSubmit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    api.request({
      id: 34,
      method: 'mcpServer/elicitation/request',
      params: {
        ...params,
        mode: 'form',
        message: 'Input',
        requestedSchema: { properties: { size: { type: 'integer' } }, required: ['size'] },
      },
    });
    const mcp = document.querySelector('.request-input');
    mcp.querySelector('input').value = '42';
    mcp.requestSubmit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    api.request({ id: 35, method: 'mcpServer/elicitation/request', params: { ...params, mode: 'url' } });
    document.querySelector('.request-input .approval-deny').click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    return sent.map(({ requestId, result }) => [requestId, result]);
  });
  assert.equal(answers.length, 4);
  assert.deepEqual(answers[1], [33, { answers: { flavor: { answers: ['blue'] } } }]);
  assert.deepEqual(answers[2], [34, { action: 'accept', content: { size: 42 }, _meta: null }]);
  assert.deepEqual(answers[3], [35, { action: 'decline', content: null, _meta: null }]);
  assert.equal(await cards.count(), 0);
  assert.deepEqual(errors, []);
  console.log('Approval recovery, stale events and incremental history passed.');
} finally {
  await browser.close();
}
