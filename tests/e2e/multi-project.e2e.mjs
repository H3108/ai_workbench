import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { delimiter, dirname, join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { fixtureEnvironment, artifacts, launchOptions, removeTestDirectory, root } from './browser-runtime.mjs';
import { verifyFixtureModel } from './verified-model-fixture.mjs';

const directory = realpathSync(mkdtempSync(join(artifacts, 'multi-project-')));
const primary = join(directory, 'primary');
const secondary = join(directory, 'secondary');
const outside = join(directory, 'outside');
const codexHome = join(directory, 'codex-state');
for (const [path, branch] of [[primary, 'primary'], [secondary, 'secondary']]) {
  mkdirSync(path);
  writeFileSync(join(path, 'scope.txt'), branch + '\n');
  const git = Bun.spawnSync(['git', 'init', '-q', '-b', branch, path]);
  assert.equal(git.exitCode, 0, git.stderr.toString());
}
const nested = join(secondary, 'nested');
mkdirSync(nested);
mkdirSync(outside);
const listener = createServer();
await new Promise((done, fail) => {
  listener.once('error', fail);
  listener.listen(0, '127.0.0.1', done);
});
const { port } = listener.address();
await new Promise(done => listener.close(done));
const origin = `http://127.0.0.1:${port}`;
const server = Bun.spawn([process.execPath, 'run', 'server/index.ts'], {
  cwd: root,
  env: {
    ...fixtureEnvironment(join(directory, 'workbench')), HOST: '127.0.0.1', PORT: String(port),
    AI_WORKBENCH_CODEX_HOME: codexHome,
    AI_WORKBENCH_PROJECT_DIR: primary,
    AI_WORKBENCH_PROJECT_ROOTS: [primary, secondary].join(delimiter),
    AI_WORKBENCH_PUBLIC_ORIGIN: '', AI_WORKBENCH_MOCK_CLOUD: '0', AI_WORKBENCH_WATCH_FRONTEND: '0',
    AI_WORKBENCH_PASSWORD: '', AI_WORKBENCH_ACCESS_TOKEN: '',
  },
  stdout: 'inherit', stderr: 'inherit',
});

function get(path, params = {}) {
  const url = new URL(path, origin);
  url.search = new URLSearchParams(params);
  return fetch(url);
}
async function rpc(method, params) {
  const response = await fetch(origin + '/api/rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 1, method, params }),
  });
  assert.equal(response.status, 200);
  return response.json();
}

let browser;
try {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const health = await get('/api/health').then(response => response.json()).catch(() => null);
    if (health?.codex) break;
    if (server.exitCode !== null || Date.now() > deadline) throw new Error('Codex app-server did not start');
    await Bun.sleep(100);
  }
  const config = await get('/api/config').then(response => response.json());
  assert.equal(config.fixedProject, false);
  assert.deepEqual(config.projectRoots, [primary, secondary]);
  assert.deepEqual(config.projectLocations.map(location => location.path), [primary, secondary]);
  assert.equal((await get('/api/folders', {path: outside})).status, 400);
  assert.equal((await get('/api/files/download', {cwd: primary, path: join(secondary, 'scope.txt')})).status, 404);
  assert.equal(await (await get('/api/files/download', {cwd: secondary, path: 'scope.txt'})).text(), 'secondary\n');
  assert.equal((await rpc('thread/start', {cwd: outside})).type, 'rpc/error');
  const primaryFields = {name: 'Primary workspace', roots: [primary]};
  const primaryRequests = await Promise.all([
    rpc('host/project/add', primaryFields),
    rpc('host/project/add', primaryFields),
  ]);
  for (const reply of primaryRequests) assert.equal(reply.type, 'rpc/result', reply.error);
  const primaryProject = primaryRequests[0].result;
  assert.equal(primaryRequests[1].result.id, primaryProject.id);

  await verifyFixtureModel(origin, async () => {
    browser = await chromium.launch(launchOptions());
    const page = await browser.newPage({viewport: {width: 1280, height: 800}, locale: 'en-US'});
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(projectId => {
      if (window === window.top) localStorage.setItem('codex-webui-project-id', projectId);
    }, primaryProject.id);
    await page.goto(origin + '/codex');
    await page.waitForFunction(() => globalThis.__codexWebuiDebug?.state.connected);
    await page.locator('.sidebar-project-row').filter({hasText: primaryProject.name}).waitFor();
    assert.equal(await page.locator('#composerProjectLabel').textContent(), 'Select project');
    await page.click('#composerProjectButton');
    assert.equal(await page.locator('#composerProjectOptions button').count(), 1);
    assert.equal(await page.locator('#composerProjectOptions small').textContent(), primary);
    await page.click('#composerOpenFolder');
    await page.locator('#folderSelectCurrent').waitFor();
    assert.equal(await page.locator('#folderPathInput').inputValue(), primary);
    await page.locator('#folderLocations button').getByText(secondary, {exact: true}).click();
    await page.waitForFunction(cwd => document.querySelector('#folderPathInput').value === cwd, secondary);
    await page.locator('#folderLocations button').getByText(primary, {exact: true}).click();
    await page.waitForFunction(cwd => document.querySelector('#folderPathInput').value === cwd, primary);
    await page.click('#folderSelectCurrent');
    await page.click('#folderConfirm');
    await page.locator('#folderDialog').waitFor({state:'hidden'});
    assert.equal((await rpc('host/project/list', {})).result.data.length, 1);
    await page.click('#composerProjectButton');
    await page.click('#composerClone');
    await page.fill('#cloneUrl', 'file:///tmp/not-allowed');
    await page.click('#folderConfirm');
    await page.locator('#folderStatus').filter({hasText:'public HTTPS'}).waitFor();
    await page.click('#folderCancel');
    await page.reload();
    await page.waitForFunction(name => document.querySelector('#composerProjectLabel').textContent === name, primaryProject.name);
    const terminal = page.locator('#terminalHost');
    await page.click('#toggleBottomPanel');
    await page.click('[data-bottom-panel-action="terminal"]');
    await page.waitForFunction(cwd => {
      const terminal = globalThis.__codexTerminals?.bottom;
      return terminal?.cwd === cwd && terminal.ws?.readyState === WebSocket.OPEN;
    }, primary);

    async function submit(prompt, cwd) {
      await page.waitForFunction(() => {
        const state = globalThis.__codexWebuiDebug.state;
        return state.connected && state.selectedModel;
      });
      await page.locator('#prompt').fill(prompt);
      await page.locator('#composer').evaluate(form => form.requestSubmit());
      await page.waitForFunction(cwd => globalThis.__codexWebuiDebug.state.active?.cwd === cwd, cwd);
      await page.locator('#conversation .message-text').getByText('OK', {exact: true}).waitFor();
      return page.evaluate(() => globalThis.__codexWebuiDebug.state.active.id);
    }

    async function goToFolder(cwd) {
      const path = page.locator('#folderPathInput');
      await path.fill(cwd);
      await path.press('Enter');
      try {
        await page.waitForFunction(value => document.querySelector('#folderSelection').textContent === value, cwd);
      } catch (error) {
        const status = await page.locator('#folderStatus').textContent();
        throw new Error(`Could not select ${cwd}. Path input: ${await path.inputValue()}. Folder status: ${status}`, {cause:error});
      }
    }

    async function expectNoProject() {
      await page.waitForFunction(() =>
        globalThis.__codexWebuiDebug?.state.projectless &&
        !globalThis.__codexWebuiDebug.state.active &&
        document.querySelector('#composerProjectLabel').textContent === 'Select project'
      );
      assert.equal(await page.locator('#threadPath').textContent(), '');
      assert.equal(await page.locator('#composerProjectButton').getAttribute('title'), '');
    }

    const first = await submit('Primary task', primary);
    await page.click('#newTask');
    await expectNoProject();
    await page.locator('#prompt').fill('Secondary task');
    await page.click('#composerProjectButton');
    await page.click('#composerAddProject');
    await page.locator('#projectCreateName').fill('Secondary workspace');
    await page.click('#projectSourceAddFirst');
    await page.locator('#folderSelectCurrent').waitFor();
    assert.equal(await page.locator('#folderConfirm').isEnabled(), false);
    await goToFolder(secondary);
    await page.locator('#folderPathInput').press('ArrowDown');
    const nestedFolder = page.locator('#folderList').getByRole('button', {name: 'nested', exact: true});
    assert.ok(await nestedFolder.evaluate(element => element === document.activeElement));
    await nestedFolder.press('Enter');
    await page.waitForFunction(cwd => document.querySelector('#folderSelection').textContent === cwd, nested);
    await page.click('#folderUp');
    await page.waitForFunction(cwd => document.querySelector('#folderSelection').textContent === cwd, secondary);
    assert.equal(await page.locator('#folderPathInput').inputValue(), secondary);
    await page.getByRole('button', {name:'Use folder', exact:true}).click();
    await page.waitForFunction(() => !document.querySelector('#folderDialog').open);
    await page.locator('#projectSourceRows .project-source-primary').waitFor();
    await page.click('#projectSourceAddMore');
    await goToFolder(primary);
    await page.click('#folderConfirm');
    assert.equal(await page.locator('#projectSourceRows .project-source-row').count(), 2);
    await page.getByRole('button', {name: 'Remove primary'}).click();
    assert.equal(await page.locator('#projectSourceRows .project-source-row').count(), 1);
    await page.click('#projectSourceAddMore');
    await goToFolder(primary);
    await page.click('#folderConfirm');
    await page.click('#projectCreateSubmit');
    await page.waitForFunction(() => !document.querySelector('#projectCreateDialog').open);
    assert.equal(await page.locator('#prompt').inputValue(), 'Secondary task');
    const projects = (await rpc('host/project/list', {})).result.data;
    const project = projects.find(item => item.cwd === secondary);
    assert.ok(project, 'Expected a Codex project before its first chat');
    assert.equal(project.name, 'Secondary workspace');
    assert.deepEqual(project.roots, [secondary, primary]);
    const listedProject = page.locator('.sidebar-project-group').filter({hasText: project.name});
    await listedProject.waitFor();
    await page.click('#composerProjectButton');
    await page.locator('#composerProjectSearch').fill('unknown project');
    assert.equal(await page.locator('#composerProjectOptions button').count(), 0);
    await page.locator('#composerProjectSearch').fill('secondary workspace');
    await page.locator('#composerProjectOptions button').filter({hasText: project.name}).click();
    await page.waitForFunction(cwd => {
      const terminal = globalThis.__codexTerminals?.bottom;
      return terminal?.cwd === cwd && terminal.ws?.readyState === WebSocket.OPEN;
    }, secondary);
    assert.equal(await terminal.getAttribute('data-connected'), 'true');
    await page.evaluate(command => {
      globalThis.__codexTerminals.bottom.ws.send(new TextEncoder().encode(command + '\r'));
    }, process.platform === 'win32' ? 'Get-Content -LiteralPath scope.txt' : 'cat ./scope.txt');
    await page.waitForFunction(() => {
      const buffer = globalThis.__codexTerminals.bottom.term.buffer.active;
      return Array.from({length: buffer.length}, (_, index) => buffer.getLine(index).translateToString(true)).includes('secondary');
    });

    const second = await submit('Secondary task', secondary);
    assert.notEqual(first, second);
    assert.equal((await rpc('turn/start', {threadId: second, cwd: primary})).type, 'rpc/error');
    const history = (await rpc('thread/list', {limit: 20})).result.data;
    assert.equal(history.find(item => item.id === first)?.cwd, primary);
    assert.equal(history.find(item => item.id === second)?.cwd, secondary);
    const read = (await rpc('thread/read', {threadId: second, includeTurns: true})).result.thread;
    assert.equal(read.cwd, secondary);
    assert.equal(read.projectId, project.id);
    assert.ok(read.path.startsWith(join(codexHome, 'sessions')));
    assert.match((await rpc('host/git/status', {cwd: secondary})).result.branch, /secondary$/);

    await page.reload();
    await page.waitForFunction(id => globalThis.__codexWebuiDebug?.state.active?.id === id, second);
    const sidebar = page.locator('.sidebar-project-group');
    const sidebarOrder = () => sidebar.evaluateAll(groups => groups.map(group => ({
      project: group.dataset.project,
      threads: Array.from(group.querySelectorAll('.thread-item'), row => row.dataset.id),
    })));
    const beforeSwitch = await sidebarOrder();
    assert.deepEqual(beforeSwitch.find(group => group.project === `project:${primaryProject.id}`)?.threads, [first]);
    assert.deepEqual(beforeSwitch.find(group => group.project === `project:${project.id}`)?.threads, [second]);
    for (const id of [first, second, first]) {
      const row = page.locator(`.thread-item[data-id="${id}"]`);
      const heading = sidebar.filter({has: row}).locator('.sidebar-project-row');
      if (await heading.getAttribute('aria-expanded') === 'false') await heading.click();
      await row.click();
      await row.and(page.locator('.thread-item.active')).waitFor();
      assert.deepEqual(await sidebarOrder(), beforeSwitch);
    }
    await page.waitForFunction(cwd => globalThis.__codexWebuiDebug?.state.active?.cwd === cwd, primary);
    await page.goto(origin + '/codex?thread=' + first);
    await page.waitForFunction(id => globalThis.__codexWebuiDebug?.state.active?.id === id, first);
    await page.click('#newTask');
    await expectNoProject();
    assert.equal(new URL(page.url()).searchParams.has('thread'), false);
    await page.reload();
    await page.locator('.sidebar-project-row').filter({hasText: project.name}).waitFor();
    await expectNoProject();
    await page.click('#composerProjectButton');
    await page.click('#composerAddProject');
    await page.locator('#projectCreateName').fill('Created from a new folder');
    const initialFolderRequest = Promise.withResolvers();
    await page.route(/\/api\/folders\?path=/, async route => {
      await initialFolderRequest.promise;
      await route.continue();
    }, {times: 1});
    await page.click('#projectSourceAddFirst');
    const pathInput = page.locator('#folderPathInput');
    await pathInput.fill(secondary);
    initialFolderRequest.resolve();
    await page.waitForFunction(cwd => document.querySelector('#folderSelection').textContent === cwd, secondary);
    assert.equal(await pathInput.inputValue(), secondary);
    await page.locator('#folderPathInput').fill(outside);
    assert.equal(await page.locator('#folderConfirm').isEnabled(), false);
    await page.locator('#folderStatus').filter({hasText: 'outside the available locations'}).waitFor();
    assert.equal(await page.locator('#folderConfirm').isEnabled(), false);
    await page.click('#folderCreateOpen');
    assert.equal(await page.locator('#folderPathInput').inputValue(), secondary);
    await page.locator('#folderNameInput').fill('New project');
    await page.click('#folderCreateConfirm');
    const created = join(secondary, 'New project');
    await page.waitForFunction(cwd => document.querySelector('#folderSelection').textContent === cwd, created);
    await page.click('#folderConfirm');
    await page.waitForFunction(() => !document.querySelector('#folderDialog').open);
    await page.click('#projectCreateSubmit');
    await page.waitForFunction(() => !document.querySelector('#projectCreateDialog').open);
    assert.ok((await rpc('host/project/list', {})).result.data.some(project => project.cwd === created));

    await page.click('#newTask');
    await expectNoProject();
    await page.locator('#prompt').fill('Standalone task');
    await page.locator('#composer').evaluate(form => form.requestSubmit());
    await page.locator('#conversation .message-text').getByText('OK', {exact: true}).waitFor();
    const standalone = await page.evaluate(() => globalThis.__codexWebuiDebug.state.active);
    const restored = (await rpc('thread/read', {threadId: standalone.id, includeTurns: true})).result.thread;
    assert.equal(restored.projectless, true);
    assert.equal(restored.projectId, null);
    assert.ok(restored.cwd.startsWith(join(directory, 'workbench', 'standalone', 'chat-')));

    const primaryGroup = page.locator(`[data-project="project:${primaryProject.id}"]`);
    const secondaryGroup = page.locator(`[data-project="project:${project.id}"]`);
    async function projectAction(group, action) {
      await group.locator('.sidebar-project-menu-button').click();
      await page.locator(`#sidebarProjectMenu [data-project-action="${action}"]`).click();
    }
    await projectAction(primaryGroup, 'pin');
    assert.equal((await sidebarOrder())[0].project, `project:${primaryProject.id}`);
    await projectAction(primaryGroup, 'folders');
    await page.waitForFunction(cwd => document.querySelector('#folderPathInput').value === cwd, primary);
    assert.equal(await page.locator('#folderConfirm').isVisible(), false);
    await page.click('#folderCancel');
    const primaryHeading = primaryGroup.locator('.sidebar-project-row');
    await primaryHeading.hover();
    const details = page.locator('#sidebarProjectDetails:popover-open');
    await assert.rejects(details.waitFor({timeout:650}), {name:'TimeoutError'});
    await primaryGroup.getByRole('button', {name:'Edit project'}).click();
    await details.waitFor();
    await page.mouse.move(900, 350);
    assert.equal(await details.locator('#sidebarProjectDetailsName').textContent(), primaryProject.name);
    assert.equal(await details.locator('#sidebarProjectDetailsPath').textContent(), primary);
    await details.getByText('1 chat', {exact:true}).waitFor();
    await details.screenshot({path:join(artifacts, 'project-details.png')});
    await details.getByRole('button', {name:'Edit project'}).click();
    const editor = page.locator('#projectCreateDialog[open]');
    await editor.getByRole('heading', {name:'Edit project'}).waitFor();
    assert.equal(await page.locator('#projectCreateName').inputValue(), primaryProject.name);
    assert.equal(await page.locator('#projectEditRemove').isVisible(), true);
    assert.equal(await page.locator('#projectSourceRows .project-source-primary').count(), 0);
    await editor.screenshot({path:join(artifacts, 'edit-project-dialog.png')});
    await editor.getByRole('button', {name:'Add folder'}).click();
    await page.locator('#folderSelectCurrent').waitFor();
    await goToFolder(nested);
    await page.click('#folderConfirm');
    assert.equal(await editor.locator('#projectSourceRows .project-source-row').count(), 2);
    await page.locator('#projectCreateName').fill('Renamed primary');
    await editor.getByRole('button', {name:'Save', exact:true}).click();
    await primaryGroup.getByText('Renamed primary', {exact: true}).waitFor();
    const savedProject = (await rpc('host/project/list', {})).result.data.find(item => item.id === primaryProject.id);
    assert.deepEqual(savedProject.roots, [primary, nested]);
    if (await primaryHeading.getAttribute('aria-expanded') === 'false') await primaryHeading.click();
    const firstRow = page.locator(`[data-id="${first}"]`);
    assert.equal(await firstRow.locator('button').count(), 2);
    assert.equal(await page.locator('#threadActionsDialog').count(), 0);
    await firstRow.locator('.sidebar-thread-pin').click();
    assert.equal(await firstRow.locator('.sidebar-thread-pin').getAttribute('aria-pressed'), 'true');
    await page.reload();
    await firstRow.waitFor();
    assert.equal(await firstRow.locator('.sidebar-thread-pin').getAttribute('aria-pressed'), 'true');
    await firstRow.locator('.sidebar-thread-archive').click();
    await firstRow.waitFor({state:'detached'});
    assert.ok((await rpc('thread/list', {archived:true, limit:50})).result.data.some(thread => thread.id === first));
    assert.equal((await rpc('thread/unarchive', {threadId:first})).type, 'rpc/result');
    // The CLI can acknowledge restoration before its thread index reflects it.
    // Check membership before exercising the separate batch archive operation.
    const deadline = Date.now() + 5000;
    while (!(await rpc('thread/list', {archived:false, limit:50})).result.data.some(thread =>
      thread.id === first && thread.sidebarProject?.id === primaryProject.id)) {
      assert.ok(Date.now() < deadline, 'Restored chat did not return to the primary project');
      await Bun.sleep(100);
    }
    await projectAction(primaryGroup, 'archive');
    await page.locator('.app-confirmation button[value="confirm"]').click();
    await page.locator('#toast').getByText('Project chats archived').waitFor();
    assert.ok((await rpc('thread/list', {archived:true, limit:50})).result.data.some(thread => thread.id === first));
    await page.click('#newTask');
    await projectAction(secondaryGroup, 'new-chat');
    await page.waitForFunction(name => document.querySelector('#composerProjectLabel').textContent === name, project.name);
    await projectAction(secondaryGroup, 'edit');
    await details.getByRole('button', {name:'Edit project'}).click();
    await editor.getByRole('button', {name:'Remove local project'}).click();
    await page.locator('.app-confirmation button[value="confirm"]').click();
    await editor.waitFor({state:'hidden'});
    await secondaryGroup.waitFor({state:'detached'});
    await page.waitForFunction(() => document.querySelector('#composerProjectLabel').textContent === 'Select project');
    assert.equal((await rpc('thread/read', {threadId:second, includeTurns:true})).result?.thread.id, second);
    assert.equal(await (await get('/api/files/download', {cwd: secondary, path:'scope.txt'})).text(), 'secondary\n');
    await page.locator(`.sidebar-project-group[data-project="__tasks__"] [data-id="${second}"]`).waitFor({state:'attached'});

    await page.click('#composerProjectButton');
    await page.click('#composerAddProject');
    await page.locator('#projectCreateName').fill(project.name);
    await page.click('#projectSourceAddFirst');
    await goToFolder(secondary);
    await page.click('#folderConfirm');
    await page.click('#projectSourceAddMore');
    await goToFolder(primary);
    await page.click('#folderConfirm');
    await page.click('#projectCreateSubmit');
    await page.waitForFunction(() => !document.querySelector('#projectCreateDialog').open ||
      !document.querySelector('#projectCreateError').hidden);
    assert.equal(await editor.count(), 0, (await page.locator('#projectCreateError').textContent()) || 'Creation dialog remained open');
    const projectsAfterRecreate = (await rpc('host/project/list', {})).result.data;
    const recreated = projectsAfterRecreate.find(item => item.name === project.name);
    assert.ok(recreated);
    assert.notEqual(recreated.id, project.id);
    assert.deepEqual(recreated.roots, project.roots);
    const replay = await rpc('host/project/add', {name: project.name, roots: project.roots});
    assert.equal(replay.result.id, recreated.id);
    assert.deepEqual(errors, []);
  });
  console.log('Two projects verified through one Codex app-server');
} finally {
  await browser?.close();
  if (process.platform === 'win32' && server.exitCode === null) {
    await Bun.spawn(['taskkill.exe', '/PID', String(server.pid), '/T', '/F'], {stdout: 'ignore', stderr: 'ignore'}).exited;
  } else {
    server.kill();
  }
  await server.exited;
  if (dirname(resolve(directory)) === realpathSync(artifacts)) {
    await removeTestDirectory(directory);
  }
}
