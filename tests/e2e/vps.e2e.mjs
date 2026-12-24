import assert from 'node:assert/strict';
import WebSocket from 'ws';
import {setTimeout as sleep} from 'node:timers/promises';
const password=process.env.WORKBENCH_TEST_PASSWORD;
if (!password)throw new Error("Set WORKBENCH_TEST_PASSWORD in the test process");
const duration=Number(process.argv[2]||0);
const clients=4;

async function login(port){
  const origin='http://127.0.0.1:'+port;
  const raw=(path,options={})=>fetch(origin+path,{signal:AbortSignal.timeout(15000),redirect:'error',...options});
  for(const path of ['/api/metrics','/api/tasks','/api/monitoring','/api/automation']){
    assert.equal((await raw(path)).status,401);
  }
  const auth=await raw('/api/auth/login',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({password})});
  assert.equal(auth.status,200);
  const cookie=auth.headers.get('set-cookie')?.split(';')[0];
  if(!cookie)throw new Error('Missing login session');
  const request=path=>raw(path,{headers:{cookie}});
  const json=async path=>{
    const response=await request(path);
    if(!response.ok)throw new Error('HTTP '+response.status);
    return response.json();
  };
  async function open(path){
    await new Promise((resolve,reject)=>{
      const ws=new WebSocket(origin.replace('http:','ws:')+path,{headers:{cookie,origin},handshakeTimeout:15000});
      const timer=setTimeout(()=>{ws.terminate();reject(new Error(path+' timed out'));},20000);
      const terminal=path.startsWith('/terminal');
      let output='';
      ws.on('open',()=>ws.send(terminal?Buffer.from("printf 'WB_%s_OK\\n' PTY\r"):JSON.stringify({type:'ping'})));
      ws.on('message',data=>{
        output+=data.toString();
        if(terminal?output.includes('WB_PTY_OK'):JSON.parse(data.toString()).type==='pong'){
          clearTimeout(timer);ws.close();resolve();
        }
      });
      ws.on('error',err=>{clearTimeout(timer);reject(err)});
    });
  }
  assert.equal((await json('/api/health')).codex,true);
  for(const page of ['tasks','automation','monitoring']){
    assert.ok((await (await request('/'+page)).text()).includes('data-page="'+page+'"'));
    assert.equal((await request('/'+page+'.js')).status,200);
  }
  assert.ok(Array.isArray((await json('/api/tasks')).tasks));
  assert.ok(Array.isArray((await json('/api/automation')).schedules));
  const monitor=await json('/api/monitoring');
  assert.ok(monitor.codexReady && monitor.counts.active>=0 && Array.isArray(monitor.series));
  console.log(port,'tasks, automation, monitoring, history samples',monitor.series.length);
  const info=await json('/api/metrics');
  assert.ok(info.disk?.diskFreeBytes>0 && info.codexReady);
  for(let n=0;n<2;n++){
    await open('/ws');
    const stream=await request('/api/events');
    const reader=stream.body.getReader();
    let data='';
    while(!data.includes('bridge/status')){
      const next=await reader.read();if(next.done)break;data+=new TextDecoder().decode(next.value);
    }
    await reader.cancel();
    assert.ok(data.includes('bridge/status'));
  }
  const config=await json('/api/config');
  await open('/terminal?cwd='+encodeURIComponent(config.defaultCwd));
  console.log(port,'login, auth boundary, WS and SSE reconnect, PTY, metrics passed');
  return json;
}

const routes=[await login(18787),await login(18887)];
if(duration>0){
  const start=performance.now(),end=start+duration*1000;
  const samples=[];let errors=0;
  const paths=['/api/health','/api/tasks?range=recent','/api/metrics','/api/monitoring','/api/automation'];
  const initial=await routes[0]('/api/metrics');
  let last=0;
  await Promise.all(Array.from({length:clients},async(_,i)=>{
    const request=routes[i%2];
    let n=0;
    while(performance.now()<end){
      const t=performance.now();
      try{
        const path=paths[n++%paths.length];
        const data=await request(path);
        if(!(data.codex||data.codexReady||Array.isArray(data.schedules)||Array.isArray(data.tasks)))throw new Error('not ready');
        samples.push(performance.now()-t);
      }catch{errors++;}
      if(t-last>30000){last=t;console.log('sample',samples.length,errors);}
      await sleep(150);
    }
  }));
  await sleep(1000);
  const final=await routes[0]('/api/metrics');
  samples.sort((a,b)=>a-b);
  console.log(JSON.stringify({duration,clients,requests:samples.length,errors,p95Ms:Math.round(samples[Math.floor(samples.length*.95)]),startRSS:initial.rssBytes,endRSS:final.rssBytes,heap:final.heapUsedBytes,cpu:final.cpuPercent,terminals:final.terminals,ws:final.webSockets,sse:final.eventStreams,restarts:final.codexRestarts}));
  if(errors)process.exitCode=1;
}
