import { chromium } from 'playwright';
import { artifact, launchOptions, codexTestUrl } from './browser-runtime.mjs';

const browser=await chromium.launch(launchOptions());
const page=await browser.newPage({viewport:{width:1018,height:980},colorScheme:'dark',locale:'en-US'});
const errors=[];page.on('pageerror',error=>errors.push(error.message));
await page.goto(codexTestUrl(),{waitUntil:'networkidle'});
await page.waitForFunction(()=>globalThis.__codexWebuiDebug?.state.connected);

const selectedProject=await page.evaluate(()=>({
  trigger:document.querySelector('#composerProjectButton')?.textContent?.trim(),
  triggerHidden:document.querySelector('#composerProjectButton')?.hidden,
  sidebar:document.querySelector('#projectName')?.textContent?.trim(),
  heading:document.querySelector('#emptyState h1')?.textContent?.trim(),
}));
await page.click('#composerProjectButton');
await page.waitForSelector('#composerProjectMenu:not([hidden])');
await page.screenshot({path:artifact('composer-project-picker.png'),fullPage:false});
const picker=await page.evaluate(()=>({
  projectless:document.querySelector('#projectlessOption')?.textContent?.replace(/\s+/g,' ').trim(),
  search:document.querySelector('#composerProjectSearch')?.placeholder,
}));
await page.click('#projectlessOption');
await page.locator('#prompt').fill('@file');
await page.waitForSelector('#composerAutocomplete:not([hidden])');
await page.screenshot({path:artifact('composer-projectless.png'),fullPage:false});
const chooseProjectAction=await page.evaluate(()=>({
  exists:Boolean(document.querySelector('#composerAutocomplete [data-autocomplete-id="choose-project"]')),
  text:document.querySelector('#composerAutocomplete [data-autocomplete-id="choose-project"]')?.textContent?.replace(/\s+/g,' ').trim(),
}));
await page.click('#composerAutocomplete [data-autocomplete-id="choose-project"]');
const projectPickerReopened=await page.locator('#folderDialog').evaluate(dialog=>dialog.open);
await page.locator('#folderCancel').click();
const projectless=await page.evaluate(()=>({
  heading:document.querySelector('#emptyState h1')?.textContent?.trim(),
  sidebar:document.querySelector('#projectName')?.textContent?.trim(),
  path:document.querySelector('#projectPath')?.textContent?.trim(),
  threadPath:document.querySelector('#threadPath')?.textContent?.trim(),
  trigger:document.querySelector('#composerProjectButton')?.textContent?.replace(/\s+/g,' ').trim(),
  dialogOpen:document.querySelector('#folderDialog')?.open,
  mentionMessage:document.querySelector('#composerAutocomplete')?.textContent?.trim(),
}));
await page.evaluate(()=>{const api=globalThis.__codexWebuiDebug;api.state.active={id:'existing',name:'Existing task',cwd:`${api.state.config.home}/projects/codex-webui`,source:'local'};api.renderHeader()});
const existing=await page.evaluate(()=>({triggerHidden:document.querySelector('#composerProjectButton')?.hidden,placeholder:document.querySelector('#prompt')?.placeholder}));
console.log(JSON.stringify({selectedProject,picker,chooseProjectAction,projectPickerReopened,projectless,existing,errors},null,2));
await browser.close();

if(selectedProject.triggerHidden
  ||!selectedProject.trigger?.includes('Select project')
  ||selectedProject.heading!=='What should we build?'
  ||picker.search!=='Search projects'
  ||picker.projectless!=="Don't work in a project"
  ||projectless.heading!=='What should we build?'
  ||projectless.sidebar!=='Tasks'
  ||projectless.path!=='~'
  ||projectless.threadPath!==''
  ||!projectless.trigger?.includes('Select project')
  ||projectless.dialogOpen
  ||!chooseProjectAction.exists||!chooseProjectAction.text?.includes('Choose project')
  ||!projectPickerReopened
  ||!existing.triggerHidden
  ||existing.placeholder!=='Ask for follow-up changes'
  ||errors.length)process.exit(1);
