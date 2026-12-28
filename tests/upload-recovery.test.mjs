import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {root} from './fixtures/helpers.mjs';
import {sharedSettings,sharedSettingsResponse} from './fixtures/shared-settings.mjs';
const coreURL=pathToFileURL(resolve(root,'lib/core/index.js')).href,uploadURL=pathToFileURL(resolve(root,'lib/host/upload.js')).href;
const {EventStore,createUsageEvent,eventIdForSeat,wireEvent}=await import(coreURL);
const {createUsageReporter}=await import(uploadURL);

// FIXTURE: the website is scripted here and stores an id once, as usage.events does. The real one is covered in the Host's own tests.
const NOW=Date.parse('2026-12-28T00:00:00.000Z'),DAY=86400000,deviceId='If4x36FUomFia_hUBG_SJxt77UtqvkWqWId-9H-XIbk';
const make=(key,at=NOW-60000,upload={})=>{
  const event=createUsageEvent({deviceId,hanaRef:'@test/app',action:'use',occurredAt:new Date(at).toISOString(),eventId:eventIdForSeat(deviceId,'fixture',key),nonce:Buffer.from(key.padEnd(16,'0')).toString('base64url'),signature:Buffer.alloc(64,1).toString('base64url'),source:'seat',sourcePlugin:'fixture',evidenceRef:key});
  return {...event,upload:{...event.upload,...upload}};
};
const file=(events,withdrawal=null)=>({schemaVersion:1,events,withdrawal,inventory:{last:null}});
const unknown=()=>Response.json({error:{code:'USAGE_STORAGE_UNAVAILABLE',message:'Usage storage is unavailable.',durability:'unconfirmed'}},{status:503});
function website(){
  const stored=new Map(),bodies=[];
  return {stored,bodies,ingest(body){bodies.push(body);let accepted=0,duplicates=0;for(const event of JSON.parse(body))if(stored.has(event.eventId))duplicates++;else{stored.set(event.eventId,event);accepted++;}return {accepted,duplicates,rejected:[],durability:'committed'};}};
}
function plugin(t,snapshot,answer,{consent='granted',batch=200}={}){
  let kept=structuredClone(snapshot);const store=new EventStore({get:()=>kept,set:async next=>{kept=structuredClone(next);}},5000,()=>NOW);
  const core={getConsent:()=>consent,getDeviceId:()=>deviceId,getServerOrigin:()=>'https://fixture.invalid',signRequest:async()=>({'x-hm-device-id':deviceId})};
  const reporter=createUsageReporter({store,link:{get:()=>core},uploadIntervalMs:60000,uploadBatchSize:batch,now:()=>NOW,fetchImpl:async(url,options)=>sharedSettingsResponse(url,options)??answer(options,url)});
  t.after(()=>reporter.stop());
  return {reporter,store,events:()=>kept.events,kept:()=>kept,tick:async ms=>{t.mock.timers.tick(ms);await reporter.drain();}};
}

for(const saved of [true,false])test(`an upload whose storage is not known (${saved?'stored':'not stored'}) is sent again by itself and stored once`,async t=>{
  t.mock.timers.enable({apis:['setTimeout']});const site=website();let first=true;
  const p=plugin(t,file([make('one')]),options=>{if(first){first=false;if(saved)site.ingest(options.body);else site.bodies.push(options.body);return unknown();}return Response.json(site.ingest(options.body));});
  p.reporter.start();await p.tick(5000);
  assert.equal(p.reporter.health().state,'backoff');assert.equal(p.reporter.delivery(p.events()[0]).delivery,'unconfirmed');assert.equal(p.events()[0].upload.code,'UPLOAD_ATTEMPT_UNCONFIRMED','a restart still shows it');
  await p.tick(60000);
  assert.equal(p.events()[0].upload.state,saved?'duplicate':'sent');assert.equal(site.stored.size,1);assert.equal(site.bodies.length,2);assert.equal(site.bodies[0],site.bodies[1],'same id and signature');
  assert.equal(p.reporter.health().state,'idle');assert.equal(p.reporter.health().lastError,null);
});

test('a file stopped by 0.5.7 goes on by itself: one batch a minute, records past the 30 days are retired, nothing else is lost',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});const site=website();
  const stopped=[make('server-unknown',NOW-5*DAY,{code:'USAGE_STORAGE_UNAVAILABLE',attempts:1}),make('killed',NOW-4*DAY,{code:'UPLOAD_ATTEMPT_UNCONFIRMED'}),make('too-old',NOW-31*DAY,{code:'UPLOAD_ATTEMPT_UNCONFIRMED'}),...Array.from({length:60},(_,i)=>make('later-'+i,NOW-DAY+i))];
  site.stored.set(stopped[0].eventId,wireEvent(stopped[0]));
  const p=plugin(t,file(stopped),options=>Response.json(site.ingest(options.body)),{batch:50});
  p.reporter.start();await p.tick(5000);
  assert.deepEqual(site.bodies.map(body=>JSON.parse(body).length),[50]);await p.tick(59999);assert.equal(site.bodies.length,1);await p.tick(1);
  assert.deepEqual(site.bodies.map(body=>JSON.parse(body).length),[50,12]);assert.equal(site.stored.size,62);
  assert.deepEqual(p.events().map(wireEvent),stopped.map(wireEvent));
  assert.deepEqual(p.events().filter(event=>event.upload.state==='rejected').map(event=>[event.evidenceRef,event.upload.code]),[['too-old','USAGE_BACKFILL_EXPIRED']]);
  assert.equal(p.reporter.health().pending,0);
});

test('an unknown deletion is asked for again, also after a restart and after 0.5.7 gave it up',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});let answers=[unknown],asked=0;
  const answer=options=>{assert.equal(options.method,'DELETE');asked++;return (answers.shift()??(()=>Response.json({deletedEvents:3})))();};
  const p=plugin(t,file([make('one')]),answer,{consent:'withheld'});
  assert.equal(await p.reporter.withdraw(),'backoff');assert.equal(p.kept().withdrawal.state,'unconfirmed');assert.equal(p.kept().withdrawal.deletedEvents,null);
  const left=structuredClone(p.kept());await p.tick(60000);assert.deepEqual([p.kept().withdrawal.state,p.kept().withdrawal.deletedEvents,asked],['sent',3,2]);
  await p.tick(3600000);assert.equal(asked,2,'a confirmed deletion is not asked for again');
  for(const state of ['unconfirmed','pending']){asked=0;const next=plugin(t,{...left,withdrawal:{...left.withdrawal,state}},answer,{consent:'withheld'});next.reporter.start();await next.tick(5000);assert.deepEqual([next.kept().withdrawal.state,asked],['sent',1],state);}
});

test('a request with no answer ends after 30 seconds and is tried again',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});const limits=[],site=website();let first=true;
  t.mock.method(AbortSignal,'timeout',ms=>{limits.push(ms);return first?AbortSignal.abort():new AbortController().signal;});
  const p=plugin(t,file([make('one')]),async options=>{if(first){assert.ok(options.signal,'the request must have an end');first=false;options.signal.throwIfAborted();}return Response.json(site.ingest(options.body));});
  p.reporter.start();await p.tick(5000);assert.equal(p.reporter.health().lastError,'UPLOAD_UNAVAILABLE');assert.deepEqual(limits,[10000,30000],'settings, then the upload');
  await p.tick(60000);assert.equal(p.events()[0].upload.state,'sent');
});

// A real process, really killed while its request is under way.
for(const saved of [true,false])test(`DSH killed during an upload (${saved?'stored':'not stored'}) goes on after it is opened again and the record is stored once`,{timeout:60000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'usage-killed-')),path=join(dir,'events.json');t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const event=make('one',Date.now()-60000);writeFileSync(path,JSON.stringify(file([event])));
  const site=website();let arrived,first=true;const waiting=new Promise(done=>{arrived=done;});
  const server=createServer(async(request,response)=>{
    if(request.method==='GET')return void response.end(JSON.stringify(sharedSettings));
    let body='';for await(const chunk of request)body+=chunk;
    if(first){first=false;if(saved)site.ingest(body);else site.bodies.push(body);arrived();return;}
    response.end(JSON.stringify(site.ingest(body)));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>{server.closeAllConnections();server.close();});
  writeFileSync(join(dir,'dsh.mjs'),`import {readFileSync,writeFileSync,renameSync} from 'node:fs';import {EventStore} from ${JSON.stringify(coreURL)};import {createUsageReporter} from ${JSON.stringify(uploadURL)};
const path=${JSON.stringify(path)};let kept=JSON.parse(readFileSync(path,'utf8'));
const store=new EventStore({get:()=>kept,set:async next=>{writeFileSync(path+'.new',JSON.stringify(next));renameSync(path+'.new',path);kept=structuredClone(next);}});
const core={getConsent:()=>'granted',getDeviceId:()=>${JSON.stringify(deviceId)},getServerOrigin:()=>'http://127.0.0.1:${server.address().port}',signRequest:async()=>({})};
const reporter=createUsageReporter({store,link:{get:()=>core},uploadIntervalMs:60000,uploadBatchSize:200});
reporter.start();const keep=setInterval(()=>{if(reporter.health().pending===0){clearInterval(keep);reporter.stop();}},100);`);
  const open=()=>spawn(process.execPath,[join(dir,'dsh.mjs')],{stdio:['ignore','inherit','inherit']});
  const killed=open();t.after(()=>killed.kill('SIGKILL'));await waiting;killed.kill('SIGKILL');await once(killed,'exit');
  assert.equal(JSON.parse(readFileSync(path,'utf8')).events[0].upload.code,'UPLOAD_ATTEMPT_UNCONFIRMED');
  const again=open();t.after(()=>again.kill('SIGKILL'));const [code]=await once(again,'exit');assert.equal(code,0);
  assert.equal(JSON.parse(readFileSync(path,'utf8')).events[0].upload.state,saved?'duplicate':'sent');
  assert.equal(site.stored.size,1);assert.equal(site.bodies.length,2);assert.equal(site.bodies[0],site.bodies[1]);
});
