import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { launchOptions, codexTestUrl } from './browser-runtime.mjs';

const browser = await chromium.launch(launchOptions());
try {
  const page = await browser.newPage({viewport: {width: 1280, height: 800}});
  await page.goto(codexTestUrl(), {waitUntil: 'networkidle'});
  await page.waitForFunction(() => globalThis.__codexWebuiDebug?.state.connected);
  const results = await page.evaluate(async () => {
    const api = globalThis.__codexWebuiDebug, {state} = api;
    const cwd = state.config.defaultCwd;
    const shop = {id: 'shop', name: 'Shop'}, mobile = {id: 'mobile', name: 'Mobile'};
    const chat = {id: 'chat', cwd, sidebarProject: shop, updatedAt: 1};
    const other = {id: 'other', cwd: cwd+'/other', sidebarProject: mobile, updatedAt: 2};
    const projects = [{...shop, cwd, roots:[cwd]}, {...mobile, cwd:other.cwd, roots:[other.cwd]}];
    let data = [chat, other];
    const read = Promise.withResolvers(), turn = Promise.withResolvers();
    state.transport = 'ws';
    state.ws = {readyState: WebSocket.OPEN, send(raw) {
      const {id, method, params} = JSON.parse(raw);
      queueMicrotask(() => {
        const pending = state.pending.get(id);
        state.pending.delete(id);
        if (method === 'host/project/list') pending.resolve({data: projects});
        else if (method === 'thread/list') pending.resolve({data: structuredClone(data)});
        else if (method === 'host/project/list') pending.resolve({data: [
          {...shop, cwd, roots: [cwd]}, {...mobile, cwd: other.cwd, roots: [other.cwd]},
        ]});
        else if (method === 'thread/read') pending.resolve(params.threadId === 'chat' ? read.promise : {thread: {id: params.threadId, cwd, turns: []}});
        else if (method === 'thread/start') {
          const thread = {id: 'submitted', cwd, projectId:params.projectId};
          api.notify('thread/started', {thread});
          pending.resolve({thread});
        } else if (method === 'turn/start') {
          turn.resolve(params);
          pending.resolve({});
        } else pending.resolve({data: []});
      });
    }};
    const group = id => document.querySelector('.thread-item[data-id="'+id+'"]')?.closest('section').dataset.project;
    const first = () => document.querySelector('.sidebar-project-group');
    await api.loadInitial();
    api.startNewTask();
    document.querySelector('#composerProjectButton').click();
    document.querySelector('#composerProjectOptions button').click();
    document.querySelector('#prompt').value = 'Test grouping';
    document.querySelector('#composer').requestSubmit();
    const timer = setTimeout(() => turn.reject(new Error('Expected turn/start after submitting a new chat')), 5000);
    const params = await turn.promise;
    clearTimeout(timer);
    const submitted = group('submitted');
    const rows = document.querySelectorAll('.thread-item[data-id="submitted"]').length;
    const started = {id: 'started', cwd};
    for (const thread of [started, {id: 'assigned', cwd, projectId: 'mobile'}, {id: 'task', cwd, workspaceKind: 'projectless'}]) {
      api.notify('thread/started', {thread});
    }
    const groups = ['started', 'assigned', 'task'].map(group);
    await api.openThread('older');
    const older = first().dataset.project;
    const opened = api.openThread('chat');
    const duringOpen = first().dataset.project;
    const selected = document.querySelector('.thread-item.active').dataset.id;
    data = [{...chat, sidebarProject: mobile}, {...other, sidebarProject: shop}];
    await api.loadInitial();
    read.resolve({thread: {...chat, turns: []}});
    await opened;
    const afterRead = first().dataset.project;
    state.active = {...state.active, sidebarProject: shop};
    api.notify('thread/name/updated', {threadId: 'chat', name: 'Renamed'});
    await api.loadInitial();
    const afterPoll = first();
    const expanded = [...document.querySelectorAll('.sidebar-project-row')].map(row => row.getAttribute('aria-expanded'));
    await api.loadInitial();
    const stable = afterPoll === first();
    afterPoll.querySelector('.sidebar-project-row').click();
    data = data.map(thread => ({ ...thread, updatedAt: thread.updatedAt + 1 }));
    await api.loadInitial();
    const manual = [...document.querySelectorAll('.sidebar-project-row')].map(row => row.getAttribute('aria-expanded'));
    const heading = () => document.querySelector('[data-project="project:shop"] .sidebar-project-row');
    heading().click();
    data.push(...Array.from({length: 500}, (_, i) => ({ ...chat, id: 'bulk-' + i })));
    await api.loadInitial();
    const deferred = !group('bulk-499');
    heading().focus();
    return {
      deferred, submitted, rows, groups, older, duringOpen, selected, afterRead, afterPoll: afterPoll.dataset.project, expanded,
      stable, manual, sameCwd: state.active.cwd === cwd && params.cwd === cwd
    };
  });
  assert.deepEqual(results, {
    submitted: 'project:shop', rows: 1, groups: ['project:shop', 'project:mobile', '__tasks__'],
    older: 'project:mobile', duringOpen: 'project:mobile', selected: 'chat',
    afterRead: 'project:shop', afterPoll: 'project:shop', expanded: ['false', 'true'], stable: true,
    manual: ['true', 'true'], sameCwd: true, deferred: true
  });
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.locator('[data-project="project:shop"] .thread-item').count(), 501);
  await page.keyboard.press('ArrowDown');
  const focused = () => page.evaluate(() => document.activeElement.dataset.id);
  const before = await focused();
  assert.ok(before);
  await page.evaluate(() => globalThis.__codexWebuiDebug.notify('thread/name/updated', {
    threadId: document.activeElement.dataset.id, name: 'Updated during navigation'
  }));
  assert.equal(await focused(), before);
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.locator('[data-project="project:shop"] .sidebar-project-row').getAttribute('aria-expanded'), 'false');
} finally {
  await browser.close();
}
