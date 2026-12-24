import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { codexTestUrl, launchOptions } from './browser-runtime.mjs';

const browser = await chromium.launch(launchOptions());
const page = await browser.newPage({viewport:{width:1280,height:800}});
page.setDefaultTimeout(12_000);
const errors = [];
page.on('pageerror', error => errors.push(error.message));
await page.addInitScript(() => { if (self === top) localStorage.setItem('codex-webui-locale','en'); });
const cwd = '/tmp/project';
const recent = {id:'recent', name:'Recent chat', cwd, status:{type:'notLoaded'}};
const older = {id:'older', name:'Earlier chat', cwd, status:{type:'notLoaded'}};
const serverOnly = {id:'server-only', name:'服务器会话', cwd, status:{type:'notLoaded'}};
const skills = [
  {name:'test-skill', title:'Test skill', path:cwd+'/SKILL.md', enabled:true},
  {name:'test-disabled', title:'Test disabled', path:cwd+'/disabled/SKILL.md', enabled:false},
];
let pluginInstalled = false;
let catalogAvailable = false;
let rejectSubmission;
const pendingFailure = new Promise(resolve => { rejectSubmission = resolve; });
const requests = [];
await page.route('**/api/config', route => route.fulfill({json:{defaultCwd:cwd,home:'/tmp',fixedProject:true}}));
await page.route('**/api/files/search?*', route => {
  const query = new URL(route.request().url()).searchParams.get('query');
  return route.fulfill({json:{items:query === 'ref' ? [{path:'reference.txt',kind:'file'}] : []}});
});
await page.route('**/api/folders?*', route => route.fulfill({json:{path:cwd,folders:[],selectable:true}}));
await page.routeWebSocket('**/ws', socket => {
  socket.onMessage(raw => {
    const {id, method, params} = JSON.parse(raw);
    requests.push({method, params});
    let result = {data:[]};
    if (method === 'thread/list') {
      if (params.searchTerm) result = {data:[recent, older, serverOnly]
        .filter(thread => thread.name.toLowerCase().includes(params.searchTerm.toLowerCase()))};
      else if (params.cursor) result = {data:[older]};
      else result = {data:[recent], nextCursor:'history-page'};
    }
    if (method === 'thread/read' || method === 'thread/resume') {
      const thread = [recent,older].find(item => item.id === params.threadId);
      result = {thread:{...thread,turns:[]}};
    }
    if (method === 'skills/list') result = {skills};
    if (method === 'host/project/add') result = {id:'test-project', name:'Project', cwd, roots:[cwd]};
    if (method === 'account/rateLimits/read') result = {rateLimits:{primary:{windowDurationMins:300,usedPercent:25}}};
    if (method === 'thread/queue/list') {
      socket.send(JSON.stringify({type:'rpc/error',id,error:'Queue unavailable in fixture'}));
      return;
    }
    if (method === 'turn/start' && params.input[0]?.text === 'Retry this draft') {
      rejectSubmission(() => socket.send(JSON.stringify({type:'rpc/error',id,error:'Test failure'})));
      return;
    }
    if (method === 'plugin/list') {
      result = !catalogAvailable ? {plugins:[], catalogAvailable:false} : {catalogAvailable:true, plugins:[{id:'example@catalog', title:'Example plugin', marketplace:'Example catalog',
        catalog:'catalog', installed:pluginInstalled, enabled:pluginInstalled, canInstall:!pluginInstalled}]};
    }
    if (method === 'plugin/install' || method === 'plugin/uninstall') pluginInstalled = method === 'plugin/install';
    if (method === 'skills/config/write') skills[0].enabled = params.enabled;
    if (method === 'hooks/list') result = {hooks:[{event:'SessionStart',source:'project',enabled:true}]};
    if (method === 'mcpServer/oauth/login') result = {authorizationUrl:'https://example.test/authorize'};
    if (method === 'mcpServerStatus/list') {
      result = params.cursor
        ? {servers:[{name:'Second server',runtimeStatus:'authenticationRequired',toolCount:0}]}
        : {servers:[{name:'First server',runtimeStatus:'connected',toolCount:2}], nextCursor:'mcp-page'};
    }
    socket.send(JSON.stringify({type:'rpc/result',id,result}));
  });
  socket.send(JSON.stringify({type:'bridge/status',status:'connected'}));
});

try {
  await page.goto(codexTestUrl());
  await page.locator('#threadListMore').click();
  await page.getByText('Earlier chat',{exact:true}).waitFor();
  assert.ok(requests.some(request => request.method === 'thread/list' && request.params.cursor === 'history-page'));
  await page.locator('#sidebarSearchButton').click();
  await page.locator('#threadSearch').fill('Earlier');
  await page.waitForFunction(() => !document.querySelector('#threadList').textContent.includes('Searching chats'));
  assert.ok(requests.some(request => request.method === 'thread/list' && request.params.searchTerm === 'Earlier'));
  await page.locator('.thread-item[data-id="older"]').click();
  await page.waitForFunction(() => document.querySelector('#threadTitle').textContent === 'Earlier chat');
  assert.ok(requests.some(request => request.method === 'thread/read' && request.params.threadId === 'older'));

  const prompt = page.locator('#prompt');
  const tray = page.locator('#composerContextTray');
  const menu = page.locator('#composerAutocomplete');
  const add = page.locator('#composerAddButton');
  const openChat = threadId => page.evaluate(id => globalThis.__codexWebuiDebug.openThread(id), threadId);

  await prompt.fill('Review');
  await add.click();
  await menu.getByRole('option', {name:/Attach files/}).waitFor();
  const bounds = await page.evaluate(() => {
    const popup = document.querySelector('#composerAutocomplete').getBoundingClientRect();
    const composer = document.querySelector('#composer').getBoundingClientRect();
    return { top: popup.top, bottom: popup.bottom, composerTop: composer.top, width: popup.width, composerWidth: composer.width };
  });
  assert.ok(bounds.top >= 0 && bounds.bottom < bounds.composerTop && Math.abs(bounds.width - bounds.composerWidth) < 5);
  const fileChooser = page.waitForEvent('filechooser');
  await menu.getByRole('option', {name:/Attach files/}).click();
  assert.ok(await fileChooser);
  assert.equal(await prompt.inputValue(), 'Review');

  await add.click();
  await menu.getByRole('option', {name:/^Goal/}).click();
  await page.locator('#goalDialog').waitFor();
  await page.locator('#goalCancel').click();
  await add.click();
  await menu.getByRole('option', {name:'Plan mode',exact:true}).click();
  assert.equal(await page.evaluate(() => globalThis.__codexWebuiDebug.state.planMode), true);
  assert.equal(await prompt.inputValue(), 'Review');
  await add.click();
  await menu.getByRole('option', {name:'Plan mode',exact:true}).click();

  await add.click();
  await menu.getByRole('option', {name:/^Skills/}).click();
  await prompt.press('Escape');
  assert.equal(await prompt.inputValue(), 'Review');

  await add.click();
  await menu.getByRole('option', {name:'Search files and chats'}).click();
  assert.equal(await prompt.inputValue(), 'Review @');
  await prompt.press('r');
  await prompt.press('e');
  await prompt.press('f');
  await menu.getByRole('option', {name:/reference\.txt/}).waitFor();
  await prompt.press('Enter');
  await prompt.press('Home');
  await prompt.press('Shift+KeyP');
  await prompt.press('End');
  await prompt.press('KeyX');
  const referencedDraft = await prompt.inputValue();
  assert.equal(referencedDraft, 'PReview @reference.txt x');
  assert.equal(await openChat('recent'), true);
  assert.equal(await prompt.inputValue(), '');
  assert.equal(await tray.isVisible(), false);
  await prompt.fill('Draft for recent chat');
  assert.equal(await openChat('older'), true);
  assert.equal(await prompt.inputValue(), referencedDraft);
  await tray.getByRole('button', {name:'Remove reference.txt'}).click();
  assert.equal(await prompt.inputValue(), 'PReview x');
  assert.equal(await openChat('recent'), true);
  assert.equal(await prompt.inputValue(), 'Draft for recent chat');
  assert.equal(await openChat('older'), true);

  await prompt.fill('Retry this draft');
  await prompt.press('Enter');
  await page.waitForFunction(() => document.querySelector('.user-message')?.textContent === 'Retry this draft');
  const failSubmission = await pendingFailure;
  assert.equal(await openChat('recent'), true);
  assert.equal(await prompt.inputValue(), 'Draft for recent chat');
  failSubmission();
  assert.equal(await openChat('older'), true);
  await page.waitForFunction(() => document.querySelector('#prompt').value === 'Retry this draft');

  await prompt.fill('$test');
  await menu.getByRole('option', {name:/Test skill/}).waitFor();
  assert.equal(await menu.getByRole('option').count(), 1);
  assert.ok(requests.some(request => request.method === 'skills/list' && request.params.cwd === cwd));
  await prompt.press('Tab');
  assert.equal(await prompt.inputValue(), '');
  await tray.getByText('Test skill').waitFor();
  assert.equal(await page.locator('#sendButton').isEnabled(), true);
  await prompt.press('Enter');
  await page.locator('.user-message-context').getByText('$test-skill', {exact:true}).waitFor();
  assert.deepEqual(requests.filter(request => request.method === 'turn/start').at(-1).params.input, [
    {type:'skill', name:'test-skill', path:skills[0].path},
  ]);

  await prompt.fill('Send this @no-match');
  await menu.getByText('No files or chats found').waitFor();
  await prompt.press('Enter');
  await page.getByText('Send this @no-match', {exact:true}).waitFor();
  assert.deepEqual(requests.filter(request => request.method === 'turn/start').at(-1).params.input, [
    {type:'text', text:'Send this @no-match'},
  ]);
  const plainText = '[Referenced Codex chats]\nThis is my own text.';
  await prompt.fill(plainText);
  await prompt.press('Enter');
  await page.waitForFunction(text => [...document.querySelectorAll('.user-message')]
    .some(message => message.textContent === text), plainText);

  await page.evaluate(() => globalThis.__codexWebuiDebug.notify('thread/tokenUsage/updated', {
    threadId:'older', tokenUsage:{last:{totalTokens:2048},modelContextWindow:8192},
  }));
  await prompt.fill('/status');
  await prompt.press('Enter');
  const status = page.locator('#composerStatusDialog');
  await status.getByText('2,048 / 8,192 · 25%',{exact:true}).waitFor();
  await status.getByText('300 min · 75% remaining',{exact:true}).waitFor();
  await status.getByRole('button',{name:'Close',exact:true}).click();
  const beforeStatus = requests.filter(request => request.method === 'turn/start').length;
  await prompt.fill('/status ');
  await page.locator('#sendButton').click();
  await status.getByText('2,048 / 8,192 · 25%',{exact:true}).waitFor();
  assert.equal(requests.filter(request => request.method === 'turn/start').length, beforeStatus);
  await status.getByRole('button',{name:'Close',exact:true}).click();

  await page.evaluate(() => {
    const setting = document.querySelector('#followUpBehavior');
    setting.value = 'queue';
    setting.dispatchEvent(new Event('change'));
    globalThis.__codexWebuiDebug.syncTurnSnapshot({id:'queue-failure', status:'inProgress',itemsView:'full',items:[]});
  });
  const sentBefore = requests.filter(request => /^(?:turn\/|thread\/queue\/add)/.test(request.method)).length;
  await prompt.fill('Keep this draft when queue is unavailable.');
  await prompt.press('Enter');
  await page.waitForFunction(() => document.querySelector('#toast.show')?.textContent.includes('Queue unavailable'));
  assert.equal(await prompt.inputValue(), 'Keep this draft when queue is unavailable.');
  assert.equal(requests.filter(request => /^(?:turn\/|thread\/queue\/add)/.test(request.method)).length, sentBefore);
  await page.locator('#composerQueueAdd').click();
  await page.waitForFunction(() => document.querySelector('#prompt')?.value === '');
  assert.ok(requests.some(request => request.method === 'turn/steer' &&
    request.params.input[0]?.text === 'Keep this draft when queue is unavailable.'));
  await page.evaluate(() => globalThis.__codexWebuiDebug.syncTurnSnapshot({
    id:'queue-failure',status:'completed',itemsView:'full',items:[],
  }));

  await page.locator('#prompt').fill('/skills');
  await page.locator('#prompt').press('Enter');
  await page.getByRole('button',{name:'Use in chat'}).click();
  await page.locator('#composerContextTray').getByText('Test skill').waitFor();
  await page.locator('#prompt').fill('Use the selected skill.');
  await page.locator('#composer').evaluate(form => form.requestSubmit());
  await page.getByText('Use the selected skill.', {exact:true}).waitFor();
  const turn = requests.filter(request => request.method === 'turn/start').at(-1);
  assert.equal(turn.params.threadId, 'older');
  assert.deepEqual(turn.params.input[1], {type:'skill',name:'test-skill',path:skills[0].path});

  await page.locator('#prompt').fill('/mcp');
  await page.locator('#prompt').press('Enter');
  await page.getByText('Connected · 2 tools',{exact:true}).waitFor();
  await page.locator('#integrationMore').click();
  await page.getByText('Second server',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Authorize',exact:true}).click();
  assert.equal(await page.getByRole('link',{name:'Open authorization page'}).getAttribute('href'),'https://example.test/authorize');
  await page.getByRole('button',{name:'Reload MCP configuration'}).click();
  await page.getByText('Connected · 2 tools',{exact:true}).waitFor();
  assert.ok(requests.some(request => request.method === 'config/mcpServer/reload'));
  await page.locator('[data-settings-page="plugins-settings"]').click();
  await page.getByText('No plugin catalog is available. Check the server connection and refresh.').waitFor();
  catalogAvailable = true;
  await page.locator('#integrationRefresh').click();
  await page.getByRole('button',{name:'Install plugin',exact:true}).click();
  await page.getByText('Example catalog · Installed',{exact:true}).waitFor();
  await page.evaluate(() => globalThis.__codexWebuiDebug.closeSettings());
  await add.click();
  await menu.getByRole('option',{name:/Example plugin/}).click();
  await tray.getByText('Example plugin',{exact:true}).waitFor();
  await prompt.fill('Use the plugin from Add.');
  await prompt.press('Enter');
  await page.locator('.user-message-context').getByText('@Example plugin',{exact:true}).waitFor();
  assert.deepEqual(requests.filter(request => request.method === 'turn/start').at(-1).params.input, [
    {type:'text',text:'Use the plugin from Add.'},
    {type:'mention',name:'Example plugin',path:'plugin://example@catalog'},
  ]);
  assert.ok(requests.some(request => request.method === 'plugin/list' &&
    request.params.cwd === cwd && request.params.installedOnly === true));
  await prompt.fill('@example');
  await menu.getByRole('option',{name:/Example plugin/}).waitFor();
  await prompt.press('Enter');
  await tray.getByRole('button',{name:'Remove Example plugin'}).click();
  await page.evaluate(() => globalThis.__codexWebuiDebug.openSettings('plugins-settings'));
  await page.getByText('Example catalog · Installed',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Uninstall plugin',exact:true}).click();
  await page.locator('.app-confirmation button[value="confirm"]').click();
  await page.getByRole('button',{name:'Install plugin',exact:true}).waitFor();
  await page.locator('[data-settings-page="skills-settings"]').click();
  await page.getByRole('button',{name:'Disable skill',exact:true}).click();
  const testSkillRow = page.locator('.integration-row').filter({has:page.getByText('Test skill',{exact:true})});
  await testSkillRow.getByRole('button',{name:'Enable skill',exact:true}).click();
  await page.getByRole('button',{name:'Use in chat',exact:true}).waitFor();
  await page.locator('[data-settings-page="hooks-settings"]').click();
  await page.getByText('SessionStart',{exact:true}).waitFor();

  await page.evaluate(() => {
    const api = globalThis.__codexWebuiDebug;
    api.closeSettings();
    api.state.config.fixedProject = false;
    api.startNewTask();
    globalThis.__codexWebuiI18n.setPreference('zh-CN');
  });
  await add.click();
  await menu.getByRole('option', {name:'搜索文件和聊天',exact:true}).click();
  await menu.getByText('输入聊天名称搜索', {exact:true}).waitFor();
  await menu.getByRole('option', {name:/选择项目/}).waitFor();
  await prompt.fill('@服务器');
  await menu.getByRole('option', {name:/服务器会话/}).click();
  await tray.getByText('服务器会话', {exact:true}).waitFor();
  assert.ok(requests.some(request => request.method === 'thread/list' && request.params.searchTerm === '服务器'));

  await prompt.fill('@ref');
  await menu.getByRole('option', {name:/选择项目/}).click();
  await page.locator('#folderSelectCurrent').click();
  await page.locator('#folderConfirm').click();
  await page.locator('#folderDialog').waitFor({state:'hidden'});
  assert.equal(await prompt.inputValue(), '@ref');
  await menu.getByRole('option', {name:/reference\.txt/}).click();
  await tray.getByText('reference.txt', {exact:true}).waitFor();
  assert.equal(await prompt.inputValue(), '@reference.txt ');
  assert.deepEqual(errors, []);
  console.log('History, per-chat drafts, references, skill input, plugins and MCP passed');
} finally {
  await browser.close();
}
