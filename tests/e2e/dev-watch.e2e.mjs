import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { allocateTestPort, artifacts, fixtureEnvironment, launchOptions, root, artifact, removeTestDirectory } from './browser-runtime.mjs';
import { verifyFixtureModel } from './verified-model-fixture.mjs';

// Use a private tree beneath the repository so dependencies resolve from the parent.
// Never modify the developer's app.ts or use their dist/dev output.
const port = await allocateTestPort();
const testState = mkdtempSync(join(artifacts, 'dev-watch-'));
const sandbox = join(testState, 'source');
for (const path of ['public', 'server', 'shared', 'scripts', 'package.json', 'tsconfig.json']) {
  cpSync(join(root, path), join(sandbox, path), { recursive: true });
}
const sourcePath = resolve(sandbox, 'public/codex/app.ts');
const bundlePath = resolve(sandbox, 'dist/dev/app.bundle.js');
const testContent = readFileSync(sourcePath, 'utf8') + '\n/* ai-workbench dev watch test */\n';
let output='';
let browser;
const dev=spawn(process.execPath,['run','dev'],{
  cwd:sandbox,
  env:{...fixtureEnvironment(testState),HOST:'127.0.0.1',PORT:String(port),AI_WORKBENCH_MOCK_CLOUD:'0',AI_WORKBENCH_PUBLIC_ORIGIN:'',AI_WORKBENCH_PASSWORD:'',AI_WORKBENCH_ACCESS_TOKEN:''},
  stdio:['ignore','pipe','pipe'],
});
for(const stream of [dev.stdout,dev.stderr])stream.on('data',chunk=>{output=(output+chunk).slice(-20_000)});

const waitFor=async(check,label,timeout=30_000)=>{
  const started=Date.now();
  while(Date.now()-started<timeout){
    if(dev.exitCode!==null)throw new Error(`Development process exited early (${dev.exitCode}):\n${output}`);
    try{if(await check())return}catch{}
    await new Promise(resolveWait=>setTimeout(resolveWait,100));
  }
  throw new Error(`Timed out waiting for ${label}:\n${output}`);
};

try{
  await waitFor(async()=>((await fetch(`http://127.0.0.1:${port}/api/health`).then(response=>response.json())).codex),'development server');
  await verifyFixtureModel(`http://127.0.0.1:${port}`);
  browser=await chromium.launch(launchOptions());
  const page=await browser.newPage({viewport:{width:1280,height:800},colorScheme:'dark',locale:'en-US'});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',message=>{if(message.type()==='error'&&!message.text().includes('404'))errors.push(message.text())});
  await page.goto(`http://127.0.0.1:${port}/codex`,{waitUntil:'networkidle'});
  await page.waitForFunction(()=>Boolean(globalThis.__codexWebuiDebug));
  await new Promise(resolveWait=>setTimeout(resolveWait,500));
  const before=statSync(bundlePath).mtimeMs;
  writeFileSync(sourcePath, testContent);
  await waitFor(()=>statSync(bundlePath).mtimeMs>before,'frontend bundle rebuild',15_000);
  await page.reload({waitUntil:'networkidle'});
  await page.waitForFunction(()=>Boolean(globalThis.__codexWebuiDebug));
  const health=await fetch(`http://127.0.0.1:${port}/api/health`).then(response=>response.json());
  const bundle=await fetch(`http://127.0.0.1:${port}/app.bundle.js`);
  const rendered=await page.evaluate(()=>({title:document.title,newTask:document.querySelector('#newTask')?.textContent?.trim(),appLoaded:Boolean(globalThis.__codexWebuiDebug),overlay:Boolean(document.querySelector('[data-nextjs-dialog-overlay],vite-error-overlay,webpack-dev-server-client-overlay'))}));
  await page.screenshot({path:artifact('codex-webui-dev-watch.png'),fullPage:false});
  const result={bundleRebuilt:statSync(bundlePath).mtimeMs>before,health,bundleStatus:bundle.status,bundleBytes:(await bundle.arrayBuffer()).byteLength,rendered,errors};
  console.log(JSON.stringify(result,null,2));
  if(!result.bundleRebuilt||health.ok!==true||bundle.status!==200||result.bundleBytes<100_000||rendered.title!=='Codex · AI Workbench'||!rendered.newTask?.includes('New chat')||!rendered.appLoaded||rendered.overlay||errors.length)process.exitCode=1;
}finally{
  await browser?.close().catch(()=>{});
  if (process.platform === 'win32' && dev.exitCode === null) {
    await Bun.spawn(['taskkill.exe', '/PID', String(dev.pid), '/T', '/F'], {stdout:'ignore',stderr:'ignore'}).exited;
  } else if (dev.exitCode === null) dev.kill('SIGTERM');
  if (dev.exitCode === null && dev.signalCode === null) await new Promise(resolveExit=>dev.once('exit',resolveExit));
  await removeTestDirectory(testState);
}
