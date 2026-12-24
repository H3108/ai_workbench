import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { fixtureEnvironment, removeTestDirectory, artifact, launchOptions, codexTestUrl } from './browser-runtime.mjs';
import { verifyFixtureModel } from './verified-model-fixture.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
async function freePort(){return await new Promise((resolve,reject)=>{const probe=createServer();probe.once('error',reject);probe.listen(0,'127.0.0.1',()=>{const address=probe.address();if(!address||typeof address==='string')return reject(new Error('Could not allocate composer test port'));probe.close(error=>error?reject(error):resolve(address.port))})})}
async function waitFor(check,timeout=20_000){const started=Date.now();while(Date.now()-started<timeout){try{if(await check())return}catch{}await Bun.sleep(50)}throw new Error('Timed out waiting for composer test server')}

const port=await freePort(),base=`http://127.0.0.1:${port}`;
const testState=mkdtempSync(join(tmpdir(),'workbench-composer-'));
const server=Bun.spawn([process.execPath,'run','server/index.ts'],{cwd:root,env:{...fixtureEnvironment(testState),HOST:'127.0.0.1',PORT:String(port),AI_WORKBENCH_MOCK_CLOUD:'0',AI_WORKBENCH_PUBLIC_ORIGIN:'',AI_WORKBENCH_PASSWORD:'',AI_WORKBENCH_ACCESS_TOKEN:''},stdout:'ignore',stderr:'ignore'});
let browser;
try{
  await waitFor(async()=>(await fetch(`${base}/api/health`).then(response=>response.json())).codex);
  await verifyFixtureModel(base);
  browser=await chromium.launch(launchOptions());
  const context=await browser.newContext({viewport:{width:1018,height:760},colorScheme:'dark'});
  await context.addInitScript(()=>{if(window===window.top)localStorage.setItem('codex-webui-locale','en')});
  const page=await context.newPage(),errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(codexTestUrl(base),{waitUntil:'networkidle'});
  await page.waitForFunction(()=>globalThis.__codexWebuiDebug?.syncTurnSnapshot);
  await page.evaluate(()=>{
    const api=globalThis.__codexWebuiDebug;
    api.state.active={id:'composer-thread',name:'Composer thread',cwd:api.state.config.defaultCwd,turns:[]};
    api.syncTurnSnapshot({id:'composer-turn',status:'inProgress',itemsView:'full',items:[]});
    api.notify('turn/started',{threadId:'other-thread',turn:{id:'other-turn'}});
    window.__composerRpcCalls=[];
    window.__composerOriginalFetch=window.fetch;
    window.__composerOriginalTransport=api.state.transport;
    api.state.transport='sse';
    window.fetch=async(resource,options={})=>{
      const url=new URL(typeof resource==='string'?resource:resource.url,location.href);
      if(url.pathname==='/api/files/upload'&&window.__composerUploadHold){
        window.__composerUploadStarted=(window.__composerUploadStarted||0)+1;
        return await new Promise((resolve,reject)=>{
          window.__composerResolveUpload=()=>resolve(new Response(JSON.stringify({path:'/tmp/codex-webui-upload/shot.png'}),{status:200,headers:{'content-type':'application/json'}}));
          options.signal?.addEventListener('abort',()=>reject(new DOMException('The user aborted a request.','AbortError')),{once:true});
        });
      }
      if(url.pathname==='/api/rpc'){
        const payload=JSON.parse(options.body||'{}');
        window.__composerRpcCalls.push(payload);
        if(payload.method==='thread/read'){
          const id=payload.params.threadId;
          const turnId=id.replace(/-thread$/, '-turn');
          return Response.json({type:'rpc/result',result:{thread:{
            id,cwd:api.state.config.defaultCwd,canAcceptDirectInput:true,
            turns:[{id:turnId,status:id==='resuming-thread'?'completed':'inProgress',itemsView:'full',items:[]}],
          }}});
        }
        if(window.__composerConflictMode&&payload.method==='thread/resume')return new Response(JSON.stringify({type:'rpc/error',id:payload.id,error:'thread external-thread already has an active writer',code:'thread_active_writer'}),{status:200,headers:{'content-type':'application/json'}});
        if(payload.method==='host/thread/live'&&['origin-thread','other-thread'].includes(payload.params.threadId)){
          const id=payload.params.threadId.replace(/-thread$/, '-turn');
          return Response.json({type:'rpc/result',result:{active:true,turn:{id,status:'inProgress',itemsView:'full',items:[]}}});
        }
        if(window.__composerStaleMode){
          if(payload.method==='turn/steer'&&window.__composerSteerGate){window.__composerSteerGate=false;window.__composerStaleSteerAttempted=true;return await new Promise(resolve=>{window.__composerRejectSteer=()=>resolve(new Response(JSON.stringify({type:'rpc/error',id:payload.id,error:'No active turn to steer',code:'no_active_turn'}),{status:200,headers:{'content-type':'application/json'}}))})}
          if(payload.method==='turn/steer'&&payload.params?.expectedTurnId===window.__composerStaleTurnId){window.__composerStaleSteerAttempted=true;return new Response(JSON.stringify({type:'rpc/error',id:payload.id,error:'No active turn to steer',code:'no_active_turn'}),{status:200,headers:{'content-type':'application/json'}})}
          if(payload.method==='turn/interrupt')return new Response(JSON.stringify({type:'rpc/error',id:payload.id,error:'No active turn to interrupt',code:'no_active_turn'}),{status:200,headers:{'content-type':'application/json'}});
          if(payload.method==='host/thread/live')return new Response(JSON.stringify({type:'rpc/result',result:{active:false,turn:null}}),{status:200,headers:{'content-type':'application/json'}});
          if(payload.method==='thread/turns/list'&&window.__composerSyncGate){window.__composerSyncGate=false;window.__composerSyncStarted=true;await new Promise(resolve=>setTimeout(resolve,500));return new Response(JSON.stringify({type:'rpc/result',result:{data:[{id:'sync-new-turn',status:'inProgress',itemsView:'full',items:[]}]}}),{status:200,headers:{'content-type':'application/json'}})}
          if(payload.method==='thread/turns/list')return new Response(JSON.stringify({type:'rpc/result',result:{data:[{id:window.__composerStaleTurnId,status:window.__composerStaleSteerAttempted?'completed':'inProgress',itemsView:'full',items:[]}]}}),{status:200,headers:{'content-type':'application/json'}});
        }
        return new Response(JSON.stringify({type:'rpc/result',result:{turnId:payload.params?.expectedTurnId||payload.params?.turnId||'ok'}}),{status:200,headers:{'content-type':'application/json'}});
      }
      return window.__composerOriginalFetch(resource,options);
    };
  });
  const stop=await page.evaluate(()=>({mode:document.querySelector('#sendButton')?.dataset.submitMode,title:document.querySelector('#sendButton')?.title,turnId:document.querySelector('#sendButton')?.dataset.turnId,stopped:document.querySelector('#sendButton')?.classList.contains('stop'),square:Boolean(document.querySelector('#sendButton rect[fill="currentColor"]'))}));
  await page.screenshot({path:artifact('composer-submit-stop.png'),fullPage:false});
  await page.locator('#prompt').fill('Change direction while this task is running.');
  const steer=await page.evaluate(()=>({mode:document.querySelector('#sendButton')?.dataset.submitMode,title:document.querySelector('#sendButton')?.title,stopped:document.querySelector('#sendButton')?.classList.contains('stop'),arrow:Boolean(document.querySelector('#sendButton path[d="M12 19V5"]'))}));
  const composing = await page.evaluate(()=>{
    const prompt = document.querySelector('#prompt');
    const callsBefore = window.__composerRpcCalls.length;
    const value = prompt.value;
    const events = [{isComposing:true}, {keyCode:229}].map(options=>{
      const event = new KeyboardEvent('keydown', {key:'Enter', bubbles:true, cancelable:true, ...options});
      prompt.dispatchEvent(event);
      return event.defaultPrevented;
    });
    return {events, valuePreserved: prompt.value===value, submitted:window.__composerRpcCalls.length!==callsBefore};
  });
  if(composing.events.some(Boolean)||!composing.valuePreserved||composing.submitted){
    throw new Error('IME confirmation was intercepted: '+JSON.stringify(composing));
  }
  await page.locator('#prompt').press('Shift+Enter');
  if(!(await page.locator('#prompt').inputValue()).includes('\n'))throw new Error('Shift+Enter should insert a newline');
  await page.locator('#prompt').fill('Change direction while this task is running.');
  await page.locator('#prompt').press('Enter');
  await page.waitForTimeout(100);
  const afterSteer=await page.evaluate(()=>({input:document.querySelector('#prompt')?.value,mode:document.querySelector('#sendButton')?.dataset.submitMode,call:window.__composerRpcCalls.find(call=>call.method==='turn/steer')}));
  await page.click('#sendButton');
  await page.waitForTimeout(100);
  assert.equal(await page.locator('#sendButton').getAttribute('title'), 'Stopping…');
  assert.ok(await page.locator('#sendButton').isDisabled());
  const interrupt=await page.evaluate(()=>({mode:document.querySelector('#sendButton')?.dataset.submitMode,call:window.__composerRpcCalls.find(call=>call.method==='turn/interrupt')}));
  const send=await page.evaluate(()=>{const api=globalThis.__codexWebuiDebug;api.syncTurnSnapshot({id:'composer-turn',status:'completed',itemsView:'full',items:[]});const button=document.querySelector('#sendButton');return{mode:button?.dataset.submitMode,title:button?.title,stopped:button?.classList.contains('stop'),arrow:Boolean(button?.querySelector('path[d="M12 19V5"]'))}});
  await page.evaluate(()=>{const api=globalThis.__codexWebuiDebug;api.state.active={id:'external-thread',name:'External thread',cwd:api.state.config.defaultCwd,turns:[],canAcceptDirectInput:null};api.syncTurnSnapshot({id:'external-turn',status:'inProgress',itemsView:'full',items:[]});window.__composerConflictMode=true;window.__composerConflictCallStart=window.__composerRpcCalls.length});
  await page.locator('#prompt').fill('Keep this message when the CLI owns the task.');
  await page.click('#sendButton');
  await page.waitForFunction(()=>document.querySelector('#toast')?.classList.contains('show'));
  const conflict=await page.evaluate(()=>({input:document.querySelector('#prompt')?.value,toast:document.querySelector('#toast')?.textContent?.trim(),activeId:globalThis.__codexWebuiDebug.state.active?.id,calls:window.__composerRpcCalls.slice(window.__composerConflictCallStart).map(call=>call.method),mode:document.querySelector('#sendButton')?.dataset.submitMode}));
  await page.evaluate(()=>{const api=globalThis.__codexWebuiDebug;window.__composerConflictMode=false;api.state.active={id:'stale-thread',name:'Stale thread',cwd:api.state.config.defaultCwd,turns:[],canAcceptDirectInput:true};api.syncTurnSnapshot({id:'stale-turn',status:'inProgress',itemsView:'full',items:[]});window.__composerStaleMode=true;window.__composerStaleTurnId='stale-turn';window.__composerStaleSteerAttempted=false;window.__composerStaleCallStart=window.__composerRpcCalls.length;document.querySelector('#toast')?.classList.remove('show')});
  await page.locator('#prompt').fill('Continue after the previous turn already finished.');
  await page.locator('#prompt').press('Enter');
  await page.waitForFunction(()=>window.__composerRpcCalls.slice(window.__composerStaleCallStart).some(call=>call.method==='turn/start'));
  await page.waitForTimeout(100);
  const staleSteer=await page.evaluate(()=>{const calls=window.__composerRpcCalls.slice(window.__composerStaleCallStart);return{input:document.querySelector('#prompt')?.value,mode:document.querySelector('#sendButton')?.dataset.submitMode,turnId:document.querySelector('#sendButton')?.dataset.turnId,turnCalls:calls.map(call=>call.method).filter(method=>method.startsWith('turn/')),startText:calls.find(call=>call.method==='turn/start')?.params?.input?.[0]?.text,steerTurnId:calls.find(call=>call.method==='turn/steer')?.params?.expectedTurnId}});
  await page.evaluate(()=>{const api=globalThis.__codexWebuiDebug;api.state.active={id:'stale-stop-thread',name:'Stale stop thread',cwd:api.state.config.defaultCwd,turns:[],canAcceptDirectInput:true};api.syncTurnSnapshot({id:'stale-stop-turn',status:'inProgress',itemsView:'full',items:[]});window.__composerStaleTurnId='stale-stop-turn';window.__composerStaleSteerAttempted=true;window.__composerStaleStopCallStart=window.__composerRpcCalls.length});
  await page.locator('#prompt').fill('');
  await page.click('#sendButton');
  await page.waitForFunction(()=>document.querySelector('#sendButton')?.dataset.submitMode==='send'&&document.querySelector('#sendButton')?.dataset.turnId==='');
  const staleStop=await page.evaluate(()=>{const calls=window.__composerRpcCalls.slice(window.__composerStaleStopCallStart);return{mode:document.querySelector('#sendButton')?.dataset.submitMode,turnId:document.querySelector('#sendButton')?.dataset.turnId,interruptTurnId:calls.find(call=>call.method==='turn/interrupt')?.params?.turnId}});
  const openThread = id => page.evaluate(threadId => globalThis.__codexWebuiDebug.openThread(threadId), id);
  assert.equal(await openThread('origin-thread'), true);
  await page.evaluate(()=>{window.__composerStaleMode=true;window.__composerStaleTurnId='origin-turn';window.__composerStaleSteerAttempted=false;window.__composerSteerGate=true;window.__composerOriginCallStart=window.__composerRpcCalls.length});
  await page.locator('#prompt').fill('This belongs to the origin thread.');
  await page.locator('#prompt').press('Enter');
  await page.waitForFunction(()=>window.__composerStaleSteerAttempted===true);
  assert.equal(await openThread('other-thread'), true);
  await page.evaluate(()=>window.__composerRejectSteer());
  await page.waitForTimeout(200);
  const crossThread=await page.evaluate(()=>{const calls=window.__composerRpcCalls.slice(window.__composerOriginCallStart);return{input:document.querySelector('#prompt')?.value,turnId:document.querySelector('#sendButton')?.dataset.turnId,mode:document.querySelector('#sendButton')?.dataset.submitMode,turnCalls:calls.map(call=>call.method).filter(method=>method.startsWith('turn/')),steerThreadIds:calls.filter(call=>call.method==='turn/steer').map(call=>call.params?.threadId)}});
  assert.equal(await openThread('origin-thread'), true);
  assert.equal(await page.locator('#prompt').inputValue(), 'This belongs to the origin thread.');
  await page.evaluate(()=>{const api=globalThis.__codexWebuiDebug;api.state.active={id:'sync-thread',name:'Sync thread',cwd:api.state.config.defaultCwd,turns:[],canAcceptDirectInput:true};api.syncTurnSnapshot({id:'sync-old-turn',status:'inProgress',itemsView:'full',items:[]});window.__composerStaleMode=true;window.__composerStaleTurnId='sync-old-turn';window.__composerStaleSteerAttempted=false;window.__composerSyncGate=true;window.__composerSyncStarted=false;window.__composerSyncCallStart=window.__composerRpcCalls.length;api.notify('turn/completed',{threadId:'sync-thread',turn:{id:'unrelated-turn',items:[]}})});
  await page.waitForFunction(()=>window.__composerSyncStarted===true);
  await page.locator('#prompt').fill('Steer the refreshed turn.');
  await page.locator('#prompt').press('Enter');
  await page.waitForFunction(()=>window.__composerRpcCalls.slice(window.__composerSyncCallStart).filter(call=>call.method==='turn/steer').length===2);
  const syncRace=await page.evaluate(()=>{const calls=window.__composerRpcCalls.slice(window.__composerSyncCallStart);return{input:document.querySelector('#prompt')?.value,turnId:document.querySelector('#sendButton')?.dataset.turnId,steerIds:calls.filter(call=>call.method==='turn/steer').map(call=>call.params?.expectedTurnId),startCount:calls.filter(call=>call.method==='turn/start').length}});
  await page.evaluate(()=>{const api=globalThis.__codexWebuiDebug;window.__composerConflictMode=false;api.state.active={id:'upload-thread',name:'Upload thread',cwd:api.state.config.defaultCwd,turns:[],canAcceptDirectInput:true};api.syncTurnSnapshot({id:'upload-turn',status:'inProgress',itemsView:'full',items:[]});window.__composerUploadHold=true;window.__composerUploadStarted=0;window.__composerUploadCallStart=window.__composerRpcCalls.length;document.querySelector('#toast')?.classList.remove('show')});
  const pasteImage=()=>page.evaluate(()=>{const dt=new DataTransfer();dt.items.add(new File([new Uint8Array([137,80,78,71])],'shot.png',{type:'image/png'}));document.querySelector('#prompt').dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}))});
  await page.locator('#prompt').fill('');
  await pasteImage();
  await page.waitForFunction(()=>window.__composerUploadStarted===1);
  const uploadStop=await page.evaluate(()=>({mode:document.querySelector('#sendButton')?.dataset.submitMode,sendDisabled:document.querySelector('#sendButton')?.disabled,attachDisabled:document.querySelector('[data-composer-control="add"]')?.disabled}));
  await page.locator('#prompt').fill('Steer after upload.');
  const uploadSteer=await page.evaluate(()=>({mode:document.querySelector('#sendButton')?.dataset.submitMode,sendDisabled:document.querySelector('#sendButton')?.disabled}));
  await page.locator('#prompt').fill('');
  await page.click('#sendButton');
  await page.waitForFunction(()=>window.__composerRpcCalls.slice(window.__composerUploadCallStart).some(call=>call.method==='turn/interrupt'));
  const uploadInterrupt=await page.evaluate(()=>({turnId:window.__composerRpcCalls.slice(window.__composerUploadCallStart).find(call=>call.method==='turn/interrupt')?.params?.turnId}));
  await page.evaluate(()=>{globalThis.__codexWebuiDebug.state.composerMentions=[];window.__composerResolveUpload()});
  await page.waitForFunction(()=>document.querySelector('#composerContextTray')?.textContent.includes('shot.png'));
  const uploadDone=await page.evaluate(()=>({attachments:document.querySelector('#composerContextTray')?.textContent,sendDisabled:document.querySelector('#sendButton')?.disabled,attachDisabled:document.querySelector('[data-composer-control="add"]')?.disabled}));
  await page.locator('#prompt').fill('');
  await pasteImage();
  await page.waitForFunction(()=>window.__composerUploadStarted===2);
  await page.evaluate(()=>globalThis.__codexWebuiDebug.startNewTask());
  await page.waitForFunction(()=>document.querySelector('[data-composer-control="add"]')?.disabled===false);
  const uploadAborted=await page.evaluate(()=>({prompt:document.querySelector('#prompt')?.value,mode:document.querySelector('#sendButton')?.dataset.submitMode,sendDisabled:document.querySelector('#sendButton')?.disabled}));
  await page.evaluate(() => {
    const api = globalThis.__codexWebuiDebug;
    api.state.active = { id: 'attachment-thread', cwd: api.state.config.defaultCwd, canAcceptDirectInput: true };
    window.__composerStaleMode = false;
    const fetch = window.fetch;
    window.fetch = (resource, options) => String(resource).includes('/api/files/upload?')
      ? Promise.resolve(Response.json({ path: '/tmp/upload/' + new URL(resource, location.href).searchParams.get('name') }))
      : fetch(resource, options);
  });
  const prompt = page.locator('#prompt');
  await prompt.fill('Use the attached file.');
  await page.locator('#composerFileInput').setInputFiles([
    {name:'keep.txt', mimeType:'text/plain', buffer:Buffer.from('Keep this')},
    {name:'remove.txt', mimeType:'text/plain', buffer:Buffer.from('Remove this')},
  ]);
  await page.getByRole('button', {name:'Remove remove.txt'}).click();
  assert.equal(await prompt.inputValue(), 'Use the attached file.');
  assert.equal(await page.locator('#composerContextTray .composer-context-chip').count(), 1);
  await prompt.press('Enter');
  await page.waitForFunction(() => window.__composerRpcCalls.some(call =>
    call.method === 'turn/start' && call.params.threadId === 'attachment-thread' &&
    call.params.input[0].text === 'Use the attached file.\nAttached file: "/tmp/upload/keep.txt"'));

  // Use the normal thread navigation path so the composer owns the correct draft.
  assert.equal(await openThread('resuming-thread'), true);
  await page.evaluate(() => {
    const api = globalThis.__codexWebuiDebug;
    api.state.active.canAcceptDirectInput = false;
    const fetch = window.fetch;
    window.fetch = (resource, options) => {
      const request = options?.body && String(resource).endsWith('/api/rpc') ? JSON.parse(options.body) : null;
      if (request?.method !== 'thread/resume' || request.params.threadId !== 'resuming-thread') return fetch(resource, options);
      return new Promise(resolve => {
        window.__finishDelayedResume = () => resolve(Response.json({type:'rpc/result', result:{thread:{
          id:'resuming-thread', cwd:api.state.config.defaultCwd, canAcceptDirectInput:true,
        }}}));
      });
    };
  });
  await prompt.fill('Send to the original thread.');
  await prompt.press('Enter');
  await page.waitForFunction(() => typeof window.__finishDelayedResume === 'function');
  await page.evaluate(async () => {
    const api = globalThis.__codexWebuiDebug;
    api.startNewTask();
    const prompt = document.querySelector('#prompt');
    prompt.value = 'Keep the new chat draft.';
    prompt.dispatchEvent(new Event('input'));
    window.__finishDelayedResume();
    await new Promise(resolve => requestAnimationFrame(resolve));
  });
  assert.equal(await prompt.inputValue(), 'Keep the new chat draft.');
  assert.equal(await page.evaluate(() => globalThis.__codexWebuiDebug.state.active), null);
  const result={stop,steer,afterSteer,interrupt,send,conflict,staleSteer,staleStop,crossThread,syncRace,uploadStop,uploadSteer,uploadInterrupt,uploadDone,uploadAborted,errors};
  console.log(JSON.stringify(result,null,2));
  if(errors.length||stop.mode!=='stop'||stop.title!=='Stop'||stop.turnId!=='composer-turn'||!stop.stopped||!stop.square||steer.mode!=='steer'||steer.title!=='Steer'||steer.stopped||!steer.arrow||afterSteer.input!==''||afterSteer.mode!=='stop'||afterSteer.call?.params?.threadId!=='composer-thread'||afterSteer.call?.params?.expectedTurnId!=='composer-turn'||afterSteer.call?.params?.input?.[0]?.text!=='Change direction while this task is running.'||interrupt.mode!=='stop'||interrupt.call?.params?.threadId!=='composer-thread'||interrupt.call?.params?.turnId!=='composer-turn'||send.mode!=='send'||send.title!=='Send message'||send.stopped||!send.arrow||conflict.input!=='Keep this message when the CLI owns the task.'||conflict.toast!=='Codex is still using this conversation. Wait for the current run to finish, then try again.'||conflict.activeId!=='external-thread'||JSON.stringify(conflict.calls)!==JSON.stringify(['thread/resume'])||conflict.mode!=='steer'||staleSteer.input!==''||staleSteer.mode!=='send'||staleSteer.turnId!==''||JSON.stringify(staleSteer.turnCalls)!==JSON.stringify(['turn/steer','turn/start'])||staleSteer.steerTurnId!=='stale-turn'||staleSteer.startText!=='Continue after the previous turn already finished.'||staleStop.mode!=='send'||staleStop.turnId!==''||staleStop.interruptTurnId!=='stale-stop-turn'||crossThread.input!==''||crossThread.turnId!=='other-turn'||crossThread.mode!=='stop'||JSON.stringify(crossThread.turnCalls)!==JSON.stringify(['turn/steer'])||JSON.stringify(crossThread.steerThreadIds)!==JSON.stringify(['origin-thread'])||syncRace.input!==''||syncRace.turnId!=='sync-new-turn'||JSON.stringify(syncRace.steerIds)!==JSON.stringify(['sync-old-turn','sync-new-turn'])||syncRace.startCount!==0||uploadStop.mode!=='stop'||uploadStop.sendDisabled!==false||uploadStop.attachDisabled!==true||uploadSteer.mode!=='steer'||uploadSteer.sendDisabled!==true||uploadInterrupt.turnId!=='upload-turn'||!uploadDone.attachments?.includes('shot.png')||uploadDone.sendDisabled!==false||uploadDone.attachDisabled!==false||uploadAborted.prompt!==''||uploadAborted.mode!=='send'||uploadAborted.sendDisabled!==true)process.exitCode=1;
}finally{
  await browser?.close();
  if(process.platform==='win32')Bun.spawnSync(['taskkill','/pid',String(server.pid),'/t','/f'],{stdout:'ignore',stderr:'ignore'});
  else server.kill();
  await server.exited;
  await removeTestDirectory(testState);
}
