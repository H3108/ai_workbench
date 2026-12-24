import assert from 'node:assert/strict';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { Database } from 'bun:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect } from 'playwright/test';
import { allocateTestPort, fixtureEnvironment, launchOptions, removeTestDirectory, root, codexTestUrl, artifact, stopTestServer } from './browser-runtime.mjs';
import { verifyFixtureModel } from './verified-model-fixture.mjs';
const port = await allocateTestPort();
const origin = 'http://127.0.0.1:' + port;
const dir = await mkdtemp(join(tmpdir(), 'codex-audit-'));
const project = join(dir,'project');
await mkdir(project);
const server = Bun.spawn([process.execPath,'server/index.ts'], { cwd:root, env:{...fixtureEnvironment(dir), HOST:'127.0.0.1',PORT:String(port),AI_WORKBENCH_PROJECT_DIR:project}, stdout:'ignore',stderr:'pipe' });
const stderr = new Response(server.stderr).text();
let browser, external;
try {
  const deadline = Date.now()+20000;
  while (!(await fetch(origin+'/api/health').then(r=>r.json()).catch(()=>null))?.codex) {
    assert.ok(Date.now()<deadline && server.exitCode===null);
    await Bun.sleep(100);
  }
  await verifyFixtureModel(origin, async (model, _, requests) => {
    browser = await chromium.launch(launchOptions());
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e=>errors.push(e.message));
    await page.addInitScript(()=>{if(window===window.top)localStorage.setItem('codex-webui-locale','zh-CN')});
    await page.goto(codexTestUrl(origin));
    await expect(page.locator('#modelLabel')).toHaveText(model);
    const settingsPage = await browser.newPage({viewport:{width:1754,height:827}, colorScheme:'light'});
    await settingsPage.addInitScript(() => localStorage.setItem('codex-webui-locale','zh-CN'));
    await settingsPage.goto(origin+'/settings/general-settings');
    await expect(settingsPage.locator('#settingsDialog')).toBeVisible();
    const visual = await settingsPage.evaluate(() => {
      const style = selector => getComputedStyle(document.querySelector(selector));
      return {
        workbenchToken: style('html').getPropertyValue('--wb-brand').trim(),
        font: style('body').fontFamily,
        heading: style('#settingsPageTitle').fontSize,
        row: style('#settingsTaskNotifyRow').fontSize,
        control: style('#followUpBehavior').minHeight,
      };
    });
    assert.equal(visual.workbenchToken,'');
    assert.ok(visual.font.includes('-apple-system') && !visual.font.includes('Inter'));
    assert.equal(visual.heading,'22px');
    assert.equal(visual.row,'12px');
    assert.equal(visual.control,'30px');
    await settingsPage.screenshot({path:artifact('codex-general-settings-light.png')});
    await settingsPage.emulateMedia({colorScheme:'dark'});
    await settingsPage.screenshot({path:artifact('codex-general-settings-dark.png')});
    await settingsPage.close();
    const prompt=page.locator('#prompt');
    await prompt.fill('audit draft to preserve');
    await page.reload();
    await expect(page.locator('#modelLabel')).toHaveText(model);
    await expect(prompt).toHaveValue('audit draft to preserve');
    await page.locator('#composerFileInput').setInputFiles({name:'audit-discard.txt',mimeType:'text/plain',buffer:Buffer.from('audit only')});
    await expect(page.locator('#composerContextTray .composer-context-chip')).toBeVisible();
    const uploadedPath=await page.evaluate(()=>globalThis.__codexWebuiDebug.state.composerMentions[0].path);
    await page.reload();
    await expect(page.locator('#composerContextTray .composer-context-chip')).toBeVisible();
    await expect(prompt).toHaveValue('audit draft to preserve');
    await page.locator('.composer-context-remove').click();
    await expect(page.locator('#composerContextTray .composer-context-chip')).toHaveCount(0);
    const attachmentDb = new Database(join(dir,'attachments.sqlite'), { readonly:true });
    try {
      await expect.poll(() => attachmentDb.query('SELECT expires FROM attachments WHERE path = ?').get(uploadedPath)?.expires).toBeLessThan(Date.now()+2*86400000);
    } finally { attachmentDb.close(); }
    const headers = (await fetch(origin+'/codex')).headers;
    assert.equal(headers.get('content-security-policy'), "frame-ancestors 'none'");
    assert.equal(headers.get('x-frame-options'), 'DENY');
    external = Bun.serve({hostname:'127.0.0.1',port:0,fetch(){return new Response('<iframe style="width:1000px;height:700px" src="'+origin+'/codex"></iframe>',{headers:{'content-type':'text/html'}})}});
    const externalPage = await browser.newPage();
    await externalPage.goto(external.url.href);
    await expect(externalPage.frameLocator('iframe').locator('#modelLabel')).toHaveCount(0);
    await externalPage.close();
    // Inject a supported primitive schema with a valid standard numeric bound.
    await page.evaluate(()=>globalThis.__codexWebuiDebug.request({id:871,method:'mcpServer/elicitation/request',params:{mode:'form',serverName:'audit-fixture',message:'Choose a count',requestedSchema:{type:'object',properties:{count:{type:'integer',minimum:1,maximum:10}},required:['count']}}}));
    const mcp=page.locator('.approval-card').last();
    await expect(mcp.locator('input')).toHaveAttribute('min','1');
    await expect(mcp.locator('input')).toHaveAttribute('max','10');
    await mcp.locator('input').fill('11');
    await mcp.locator('button[type=submit]').click();
    await expect(mcp.locator('.app-field-error')).toContainText('10');
    await mcp.locator('input').fill('5');
    await expect(mcp.locator('.app-field-error')).toHaveCount(0);
    // Inspect a user input with a description and choice explanations.
    await page.evaluate(()=>globalThis.__codexWebuiDebug.request({id:872,method:'item/tool/requestUserInput',params:{questions:[{id:'choice',header:'Audit header',question:'Choose method',isOther:false,options:[{label:'A',description:'Audit choice description A'},{label:'B',description:'Audit choice description B'}]}]}}));
    await expect(page.locator('.approval-card').last()).toContainText('Audit choice description A');
    await expect(page.locator('.approval-card').last()).toContainText('Audit header');
    const complexResult = await page.evaluate(async () => {
      const api = globalThis.__codexWebuiDebug;
      const sent = [];
      const send = api.state.ws.send.bind(api.state.ws);
      api.state.ws.send = raw => {
        const msg = JSON.parse(raw);
        if (msg.type !== 'codex/response') return send(raw);
        sent.push(msg.result);
        api.state.pending.get(msg.id)?.resolve();
      };
      api.request({ id:873, method:'mcpServer/elicitation/request', params:{mode:'form', serverName:'fixture', message:'More fields',
        requestedSchema:{type:'object', required:['scope','count','enabled','choices'], properties:{
          scope:{type:'string',oneOf:[{const:'read',title:'Read only'},{const:'write',title:'Write'}],default:'read'},
          count:{type:'integer',minimum:1,maximum:10,default:3},
          enabled:{type:'boolean',default:false},
          choices:{type:'array',items:{type:'string',enum:['a','b','c']},minItems:2,maxItems:3,default:['a','b']},
        }}}});
      document.querySelector('.approval-card:last-of-type .request-input')?.requestSubmit();
      await new Promise(resolve => setTimeout(resolve, 20));
      api.state.ws.send = send;
      return sent.at(-1);
    });
    assert.deepEqual(complexResult, {action:'accept',content:{scope:'read',count:3,enabled:false,choices:['a','b']},_meta:null});
    await page.close();
    const reloadPage=await browser.newPage();
    await reloadPage.addInitScript(()=>{if(window===window.top)localStorage.setItem('codex-webui-review-preferences','null')});
    await reloadPage.goto(codexTestUrl(origin));
    await expect(reloadPage.locator('#modelLabel')).toHaveText(model);
    await expect(reloadPage.locator('#codexStartupError')).toBeHidden();
    await reloadPage.close();
    // Deliver a real turn, but drop its RPC acknowledgement before switching to SSE.
    const lost=await browser.newPage();
    let startId, forwarded=false;
    await lost.routeWebSocket('**/ws',ws=>{
      const backend=ws.connectToServer();
      ws.onMessage(raw=>{
        const message=JSON.parse(raw);
        if(message.method==='turn/start'&&!forwarded){startId=message.id;forwarded=true}
        backend.send(raw);
      });
      backend.onMessage(raw=>{
        const msg=JSON.parse(raw);
        if(msg.type==='rpc/result'&&msg.id===startId){ws.close({code:1011,reason:'audit lost reply'});return}
        ws.send(raw);
      });
    });
    await lost.goto(codexTestUrl(origin));
    await expect(lost.locator('#modelLabel')).toHaveText(model);
    const count=requests.length;
    await lost.locator('#prompt').fill('audit acknowledgement lost');
    await lost.locator('#prompt').press('Enter');
    await expect.poll(()=>requests.length).toBeGreaterThan(count);
    await expect.poll(()=>lost.evaluate(()=>globalThis.__codexWebuiDebug.state.connected)).toBe(true);
    await expect(lost.locator('#conversation')).toContainText('OK',{timeout:15000});
    await expect(lost.locator('#composerDelivery')).toBeHidden({timeout:15000});
    await expect(lost.locator('#prompt')).toHaveValue('');
    await expect(lost.locator('#sendButton')).toBeDisabled();
    assert.equal(requests.length-count,1);
    await lost.reload();
    await expect(lost.locator('#conversation')).toContainText('OK');
    await expect(lost.locator('#prompt')).toHaveValue('');
    const httpCount = requests.length;
    await lost.evaluate(() => { globalThis.__codexWebuiDebug.state.transport = 'sse'; });
    let httpDropped = false;
    await lost.route('**/api/rpc', async route => {
      const body = route.request().postDataJSON();
      if (body.method !== 'turn/start' || httpDropped) return route.continue();
      const response = await route.fetch();
      assert.equal((await response.json()).type, 'rpc/result');
      httpDropped = true;
      await route.abort('failed');
    });
    await lost.locator('#prompt').fill('HTTP acknowledgement lost');
    await lost.locator('#prompt').press('Enter');
    await expect.poll(() => httpDropped).toBe(true);
    await expect.poll(() => requests.length).toBe(httpCount + 1);
    await expect(lost.locator('#composerDelivery')).toBeHidden({timeout:15000});
    await expect(lost.locator('#prompt')).toHaveValue('');
    await expect(lost.locator('#sendButton')).toHaveAttribute('data-submit-mode', 'send');
    const failedText = 'audit rejected message with lost reply';
    const failedCount = requests.length;
    let failedReceipt;
    await lost.route('**/api/rpc', async route => {
      const body = route.request().postDataJSON();
      if (body.method !== 'turn/start' || failedReceipt) return route.fallback();
      failedReceipt = body.params.webuiSubmissionId;
      const response = await route.fetch({ postData: JSON.stringify({
        ...body, params: { ...body.params, threadId: 'missing-audit-thread' },
      }) });
      assert.equal((await response.json()).type, 'rpc/error');
      await route.abort('failed');
    });
    await lost.locator('#prompt').fill(failedText);
    await lost.locator('#prompt').press('Enter');
    await expect(lost.locator('#prompt')).toHaveValue(failedText, { timeout: 15000 });
    await expect(lost.locator('#composerDelivery')).toBeHidden();
    await expect(lost.locator('#conversation')).not.toContainText(failedText);
    assert.equal(requests.length, failedCount);
    await lost.unroute('**/api/rpc');
    await lost.locator('#prompt').press('Enter');
    await expect.poll(() => requests.length).toBe(failedCount + 1);
    await expect(lost.locator('#composerDelivery')).toBeHidden();
    await expect(lost.locator('#prompt')).toHaveValue('');
    await expect(lost.locator('#conversation .user-turn').filter({ hasText: failedText })).toHaveCount(1);
    const threadId = await lost.evaluate(() => globalThis.__codexWebuiDebug.state.active.id);
    const slowPage = await browser.newPage();
    const heldMethods = new Set(['model/list', 'thread/list', 'host/project/list', 'permissionProfile/list']);
    const heldRequests = [];
    let skillReads = 0;
    let releaseSkills;
    await slowPage.routeWebSocket('**/ws', socket => {
      const backend = socket.connectToServer();
      socket.onMessage(raw => {
        const message = JSON.parse(raw);
        if (heldMethods.has(message.method)) {
          heldRequests.push({ method: message.method, release: () => backend.send(raw) });
          return;
        }
        if (message.method === 'skills/list') {
          skillReads++;
          releaseSkills = () => socket.send(JSON.stringify({type:'rpc/result',id:message.id,result:{skills:[
            {name:'sample-skill',title:'Sample skill',path:'/fixture/sample/SKILL.md',enabled:true},
          ]}}));
          return;
        }
        backend.send(raw);
      });
      backend.onMessage(raw => socket.send(raw));
    });
    await slowPage.goto(codexTestUrl(origin)+'?thread='+encodeURIComponent(threadId));
    await expect(slowPage.locator('#conversation')).toContainText(failedText);
    await expect.poll(() => heldRequests.some(request => request.method === 'model/list')).toBe(true);
    heldMethods.delete('model/list');
    for (const request of heldRequests.filter(request => request.method === 'model/list')) request.release();
    await expect(slowPage.locator('#modelLabel')).toHaveText(model);
    assert.ok(heldRequests.some(request => request.method === 'thread/list'));
    for (const request of heldRequests.filter(request => request.method !== 'model/list')) request.release();
    heldMethods.clear();
    await slowPage.locator('#prompt').fill('$s');
    await expect.poll(() => skillReads).toBe(1);
    await slowPage.locator('#prompt').fill('$sample');
    await Bun.sleep(200);
    assert.equal(skillReads,1);
    releaseSkills();
    await expect(slowPage.locator('#composerAutocomplete')).toContainText('Sample skill');
    await slowPage.locator('#prompt').fill('$sample-skill');
    await expect(slowPage.locator('#composerAutocomplete')).toContainText('Sample skill');
    assert.equal(skillReads,1);
    await slowPage.close();
    assert.deepEqual(errors, []);
    console.log('Audit regressions passed: drafts, attachment lifecycle, frame protection, MCP input, preferences and lost delivery reply');
    await lost.close();
  });
} finally {
  await browser?.close();
  external?.stop(true);
  await stopTestServer(server);
  const err=await stderr;if(err) console.error(err.slice(-1000));
  await removeTestDirectory(dir);
}
