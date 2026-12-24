import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { launchOptions, codexTestUrl } from './browser-runtime.mjs';

const browser=await chromium.launch(launchOptions());
const page=await browser.newPage({viewport:{width:1280,height:800}});
const errors=[];
page.on('pageerror',error=>errors.push(error.message));
await page.goto(codexTestUrl(),{waitUntil:'networkidle'});
await page.waitForFunction(()=>globalThis.__codexWebuiDebug);
await page.evaluate(async()=>{
  const api=globalThis.__codexWebuiDebug;
  api.state.active={id:'thread-review-owner',cwd:api.state.config.defaultCwd||'.',source:'local'};
  api.notify('turn/diff/updated',{turnId:'turn-old',threadId:'thread-review-owner',diff:'diff --git a/src/old.ts b/src/old.ts\n--- a/src/old.ts\n+++ b/src/old.ts\n@@ -1 +1 @@\n-oldValue();\n+oldFixed();\n'});
  await api.request({id:'approval-old',method:'item/fileChange/requestApproval',params:{threadId:'thread-review-owner',turnId:'turn-old',itemId:'file-old',reason:'Review the older turn before applying it.'}});
  api.notify('turn/diff/updated',{turnId:'turn-new',threadId:'thread-review-owner',diff:'diff --git a/src/new.ts b/src/new.ts\n--- a/src/new.ts\n+++ b/src/new.ts\n@@ -1 +1 @@\n-newValue();\n+newFixed();\n'});
});
await page.waitForSelector('.approval-review-link');
await page.click('.approval-review-link');
await page.waitForFunction(()=>!document.querySelector('#reviewPanelContent').hidden);
const selected=await page.evaluate(()=>({
  turnId:globalThis.__codexWebuiDebug.state.activeReview?.turnId,
  files:[...document.querySelectorAll('.review-file-name')].map(node=>node.textContent.trim()),
}));
await page.click('#reviewTab');
const selectedAfterTabClick=await page.evaluate(()=>({
  turnId:globalThis.__codexWebuiDebug.state.activeReview?.turnId,
  files:[...document.querySelectorAll('.review-file-name')].map(node=>node.textContent.trim()),
}));
await page.click('#newTask');
const reset=await page.evaluate(()=>({
  activeReview:globalThis.__codexWebuiDebug.state.activeReview,
  turnDiffCount:globalThis.__codexWebuiDebug.state.turnDiffs.size,
  reviewPatchDisabled:document.querySelector('#reviewPatch').disabled,
  reviewSelected:document.querySelector('#reviewTab').getAttribute('aria-selected')==='true',
  empty:!document.querySelector('#reviewPanelContent').hidden&&document.querySelector('#changeCount').hidden,
}));
const restored=await page.evaluate(async()=>{
  const api=globalThis.__codexWebuiDebug,{state}=api;
  const thread={id:'thread-history',cwd:state.config.defaultCwd,turns:[{
    id:'turn-history',status:'completed',items:[{
      id:'file-history',type:'fileChange',status:'completed',changes:[{
        path:'src/history.ts',kind:{type:'update',move_path:null},diff:'@@ -1 +1 @@\n-before();\n+after();\n',
      }],
    }],
  }]};
  state.transport='ws';
  state.ws={readyState:WebSocket.OPEN,send(raw){
    const {id,method}=JSON.parse(raw);
    queueMicrotask(()=>{
      const pending=state.pending.get(id);
      state.pending.delete(id);
      pending?.resolve(method==='thread/read'?{thread}:{data:[]});
    });
  }};
  await api.openThread(thread.id);
  return {
    reviewSelected:document.querySelector('#reviewTab').getAttribute('aria-selected')==='true',
    visible:!document.querySelector('#reviewPanelContent').hidden,
    count:document.querySelector('#changeCount').textContent,
    file:document.querySelector('.review-file-name')?.textContent.trim(),
  };
});
console.log(JSON.stringify({selected,selectedAfterTabClick,reset,restored,errors},null,2));
await browser.close();
assert.deepEqual(errors,[]);
assert.deepEqual(selected,{turnId:'turn-old',files:['src/old.ts']});
assert.deepEqual(selectedAfterTabClick,selected);
assert.deepEqual(reset,{activeReview:null,turnDiffCount:0,reviewPatchDisabled:true,reviewSelected:true,empty:true});
assert.deepEqual(restored,{reviewSelected:true,visible:true,count:'1',file:'src/history.ts'});
