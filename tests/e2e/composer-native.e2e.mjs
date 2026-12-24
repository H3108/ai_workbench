import { chromium } from 'playwright';
import { artifact, launchOptions, codexTestUrl } from './browser-runtime.mjs';

const browser=await chromium.launch(launchOptions());
const page=await browser.newPage({viewport:{width:1018,height:980},colorScheme:'dark',locale:'en-US'});
const errors=[];
page.on('pageerror',error=>errors.push(error.message));
await page.goto(codexTestUrl(),{waitUntil:'networkidle'});
await page.waitForFunction(()=>globalThis.__codexWebuiDebug?.state?.config?.defaultCwd);
await page.click('#newTask');
await page.waitForFunction(()=>document.querySelector('#modelLabel')?.textContent?.trim()&&!/loading/i.test(document.querySelector('#modelLabel').textContent));
const modelFilter=await page.evaluate(()=>{
  const api=globalThis.__codexWebuiDebug;
  const model=(id, levels)=>({model:id,displayName:id,defaultReasoningEffort:'medium',supportedReasoningEfforts:levels.map(reasoningEffort=>({reasoningEffort}))});
  const mixed=[
    model('gpt-5.6-sol',['low','medium','high','xhigh','ultra']),
    model('gpt-5.6-luna',['medium','high','max']),
    {model:'group/fast',displayName:'Fast routing group'},
  ];
  api.state.models=api.filterAppModels(mixed);
  api.renderModels();
  return {models:api.state.models.map(model=>model.model),hasNonGpt:api.state.models.some(model=>{const name=model.model||model.id||'';return name&&!/^gpt/i.test(name);})};
});

const home=await page.evaluate(()=>{
  const composer=document.querySelector('.composer');
  const send=document.querySelector('#sendButton');
  const trigger=document.querySelector('#modelButton');
  const style=node=>{const s=getComputedStyle(node),r=node.getBoundingClientRect();return {width:r.width,height:r.height,borderRadius:s.borderRadius,background:s.backgroundColor,border:s.borderTopWidth,display:s.display}};
  return {
    heading:document.querySelector('.empty-state h1')?.textContent?.trim(),
    newChatIcon:document.querySelector('#newTask [data-icon]')?.dataset.icon,
    placeholder:document.querySelector('#prompt')?.placeholder,
    fixedContextVisible:Boolean(document.querySelector('.composer-context')&&document.querySelector('.composer-context').getBoundingClientRect().height>1),
    contextTrayHidden:document.querySelector('#composerContextTray')?.hidden,
    controls:[...document.querySelectorAll('.composer-footer [data-composer-control]')].map(node=>node.dataset.composerControl),
    composer:style(composer),send:style(send),trigger:style(trigger),
    triggerText:trigger?.textContent?.replace(/\s+/g,' ').trim(),
    nativeTrigger:trigger?.hasAttribute('data-codex-intelligence-trigger'),
  };
});
const contextUsage=await page.evaluate(()=>{
  const api=globalThis.__codexWebuiDebug,initiallyHidden=document.querySelector('#contextUsage').hidden;
  api.state.active={id:'context-thread',cwd:api.state.config.defaultCwd};
  api.notify('thread/tokenUsage/updated',{threadId:'context-thread',tokenUsage:{modelContextWindow:200000,last:{totalTokens:80000}}});
  const indicator=document.querySelector('#contextUsage'),progress=indicator.querySelector('.context-usage-progress'),send=document.querySelector('#sendButton');
  return {
    initiallyHidden,
    hidden:indicator.hidden,
    ariaLabel:indicator.getAttribute('aria-label'),
    tooltip:indicator.dataset.tooltip,
    dashOffset:getComputedStyle(progress).strokeDashoffset,
    inComposerRight:indicator.parentElement?.classList.contains('composer-right'),
    beforeSend:Boolean(indicator.compareDocumentPosition(send)&Node.DOCUMENT_POSITION_FOLLOWING),
  };
});

await page.click('#modelButton');
const modelMain=await page.evaluate(()=>({
  open:!document.querySelector('#modelMenu').hidden,
  title:document.querySelector('#modelMenu .model-reasoning-label')?.textContent?.trim(),
  ticks:document.querySelectorAll('#modelMenu .model-reasoning-ticks span').length,
  modelRow:document.querySelector('#modelSubmenuButton')?.textContent?.replace(/\s+/g,' ').trim(),
  directModelRows:document.querySelectorAll('#modelMenu>.model-option').length,
  width:document.querySelector('#modelMenu').getBoundingClientRect().width,
}));
await page.locator('.model-reasoning-slider').press('ArrowRight');
const effortSelection=await page.evaluate(()=>({menuHidden:document.querySelector('#modelMenu').hidden,label:document.querySelector('#effortLabel').textContent.trim()}));
await page.locator('#modelMenu').screenshot({path:artifact('composer-model-menu.png'),animations:'disabled'});
await page.locator('.model-reasoning-slider').press('End');
const ultra=await page.evaluate(()=>{
  const track=document.querySelector('.model-reasoning-track');
  return {
    label:document.querySelector('#effortLabel').textContent,
    fill:getComputedStyle(track,'::before').backgroundImage,
    ticks:getComputedStyle(document.querySelector('.model-reasoning-ticks')).visibility,
  };
});
await page.locator('#modelMenu').screenshot({path:artifact('composer-model-menu-ultra.png'),animations:'disabled'});
await page.click('#modelSubmenuButton');
const modelSubmenu=await page.evaluate(()=>({
  title:document.querySelector('#modelMenu .model-menu-title')?.textContent?.trim(),
  rows:[...document.querySelectorAll('#modelMenu .model-option')].map(node=>node.textContent.replace(/\s+/g,' ').trim()),
  back:Boolean(document.querySelector('#modelMenuBack')),
}));
await page.click('#modelMenu .model-option[data-model="gpt-5.6-luna"]');
const lunaEfforts=await page.locator('#effortSelect option').allTextContents();
await page.click('#modelSubmenuButton');
await page.click('#modelMenu .model-option[data-model="gpt-5.6-sol"]');
const solEfforts=await page.locator('#effortSelect option').allTextContents();
await page.keyboard.press('Escape');
await page.screenshot({path:artifact('composer-native.png'),fullPage:false});
await page.setViewportSize({width:390,height:844});
await page.click('#modelButton');
const mobileModel=await page.evaluate(()=>{
  const label=document.querySelector('#modelLabel'),trigger=document.querySelector('#modelButton'),rect=label?.getBoundingClientRect();
  const menu=document.querySelector('#modelMenu').getBoundingClientRect();
  return {
    label:label?.textContent?.trim(),
    labelDisplay:label?getComputedStyle(label).display:null,
    labelWidth:rect?.width??0,
    triggerText:trigger?.textContent?.replace(/\s+/g,' ').trim(),
    horizontalOverflow:document.documentElement.scrollWidth>innerWidth,
    popoverInsideViewport:menu.left>=0&&menu.right<=innerWidth&&menu.top>=0,
  };
});
console.log(JSON.stringify({home,contextUsage,modelFilter,modelMain,effortSelection,ultra,modelSubmenu,lunaEfforts,solEfforts,mobileModel,errors},null,2));
await browser.close();

const expected=['add','approval','model','send'];
if(errors.length
  ||home.heading!=='What should we build?'
  ||home.newChatIcon!=='squarePen'
  ||home.placeholder!=='Do anything'
  ||home.fixedContextVisible
  ||home.contextTrayHidden!==true
  ||JSON.stringify(home.controls)!==JSON.stringify(expected)
  ||!home.nativeTrigger
  ||!contextUsage.initiallyHidden
  ||contextUsage.hidden
  ||contextUsage.ariaLabel!=='Context usage: 40%'
  ||contextUsage.tooltip!=='Context window:\n40% used (60% left)\n80k / 200k tokens used'
  ||Math.abs(parseFloat(contextUsage.dashOffset)-60)>.1
  ||!contextUsage.inComposerRight
  ||!contextUsage.beforeSend
  ||/^GPT-/i.test(home.triggerText||'')
  ||!modelFilter.hasNonGpt
  ||home.trigger.border!=='0px'
  ||modelMain.title!=='Medium'
  ||modelMain.ticks!==5
  ||modelMain.modelRow!=='5.6 Sol'
  ||modelMain.directModelRows!==0
  ||modelMain.width!==256
  ||effortSelection.menuHidden||effortSelection.label!=='High'
  ||ultra.label!=='Ultra'||!ultra.fill.includes('radial-gradient')||ultra.ticks!=='hidden'
  ||modelSubmenu.title!=='Model'
  ||modelSubmenu.rows.length<1
  ||!modelSubmenu.back
  ||lunaEfforts.includes('ultra')
  ||!lunaEfforts.includes('max')
  ||!solEfforts.includes('ultra')
  ||!mobileModel.label
  ||mobileModel.labelDisplay==='none'
  ||mobileModel.labelWidth<1
  ||!mobileModel.triggerText?.includes(mobileModel.label)
  ||mobileModel.horizontalOverflow
  ||!mobileModel.popoverInsideViewport
  ||parseFloat(home.composer.borderRadius)<20
  ||Math.abs(home.send.width-home.send.height)>.5)process.exit(1);
