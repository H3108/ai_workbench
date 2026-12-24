import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { artifact, launchOptions, codexTestUrl, testOrigin } from './browser-runtime.mjs';
const browser=await chromium.launch(launchOptions());
const page=await browser.newPage({viewport:{width:1280,height:720}});
const errors=[];page.on('console',m=>{if(m.type()==='error'&&!m.text().includes('404 (Not Found)'))errors.push(m.text())});page.on('pageerror',e=>errors.push(e.message));
const home = await page.goto(testOrigin, {waitUntil:'domcontentloaded'});
assert.equal(home.status(), 200);
// Polling and live events can keep the network busy after the UI is usable.
const codex = await page.goto(codexTestUrl(), { waitUntil: 'domcontentloaded' });
assert.equal(codex.status(), 200);
await page.waitForSelector('#newTask');
await page.waitForFunction(() => {
  const state = globalThis.__codexWebuiDebug?.state;
  return state?.connected && state.config.defaultCwd && state.models.length > 0;
});
const config = await fetch(new URL('/api/config', testOrigin)).then(response => response.json());
await page.click('#newTask');
const dialogAfterNewTask=await page.locator('#folderDialog').evaluate(e=>e.open);
assert.equal(await page.locator('#projectButton').count(), 0);
const projectControl = page.locator('#composerProjectButton');
await projectControl.click();
await page.locator('#composerProjectMenu').waitFor();
if (config.fixedProject) {
  assert.equal(await projectControl.getAttribute('title'), config.defaultCwd);
  assert.equal(await page.locator('#composerAddProject').isVisible(), false);
  await page.locator('#composerProjectSearch').press('Escape');
} else {
  await page.click('#composerAddProject');
  await page.click('#projectSourceAddFirst');
  await page.locator('#folderDialog[open]').waitFor();
  await page.click('#folderCancel');
  await page.click('#projectCreateCancel');
}
const workspaceName=await page.locator('#projectName').textContent();
await page.click('#toggleSummaryPanel');
await page.waitForFunction(()=>!document.querySelector('#summaryPanel').hidden);
const summarySync=await page.evaluate(()=>({workspace:document.querySelector('#summaryWorkspace').textContent,branch:document.querySelector('#summaryBranch').textContent,open:!document.querySelector('#summaryPanel').hidden}));
await page.click('#toggleSummaryPanel');
await page.evaluate(()=>{const root=document.querySelector('#conversation');root.innerHTML=`<div class="message-text" id="smokeMarkdown">${globalThis.__renderAssistantMarkdown('## Formula\n\nInline $E=mc^2$\n\n```js\nconst x = 1;\n```')}</div>`});
await page.locator('#smokeMarkdown .katex').waitFor();
const markdown={heading:await page.locator('#smokeMarkdown h2').count(),katex:await page.locator('#smokeMarkdown .katex').count(),code:await page.locator('#smokeMarkdown pre code').count()};
await page.screenshot({path:artifact('browser-smoke.png'),fullPage:false});
console.log(JSON.stringify({fixedProject:config.fixedProject,dialogAfterNewTask,workspaceName,summarySync,markdown,errors},null,2));
await browser.close();
if(dialogAfterNewTask||!workspaceName||summarySync.workspace!==(config.fixedProject?workspaceName:'No project')||!summarySync.open||!markdown.heading||!markdown.katex||!markdown.code||errors.length)process.exit(1);
