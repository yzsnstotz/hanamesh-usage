// From the review of the DSH upload recovery: a deletion under way while consent comes back, or while the plugin is closed.
import test from 'node:test';import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';import {resolve} from 'node:path';import {root} from './fixtures/helpers.mjs';import {sharedSettingsResponse} from './fixtures/shared-settings.mjs';
const {EventStore,createUsageEvent,eventIdForSeat}=await import(pathToFileURL(resolve(root,'lib/core/index.js')).href);
const {createUsageReporter}=await import(pathToFileURL(resolve(root,'lib/host/upload.js')).href);
const NOW=Date.parse('2026-12-28T00:00:00.000Z'),deviceId='If4x36FUomFia_hUBG_SJxt77UtqvkWqWId-9H-XIbk';
const make=key=>createUsageEvent({deviceId,hanaRef:'@test/app',action:'use',occurredAt:new Date(NOW-60000).toISOString(),eventId:eventIdForSeat(deviceId,'fixture',key),nonce:Buffer.from(key.padEnd(16,'0')).toString('base64url'),signature:Buffer.alloc(64,1).toString('base64url'),source:'seat',sourcePlugin:'fixture',evidenceRef:key});
const pending={requestedAt:new Date(NOW).toISOString(),deviceId,state:'pending',attempts:1,deletedEvents:null,lastError:'WITHDRAW_UNAVAILABLE'};
const flush=async()=>{for(let i=0;i<50;i++)await Promise.resolve();await new Promise(r=>setImmediate(r));};
function setup(t,{consent='withheld',withdrawal=pending}={}){
  t.mock.timers.enable({apis:['setTimeout']});
  const s={consent,log:[],waiting:[],setFails:false};let kept={schemaVersion:1,events:[],withdrawal,inventory:{last:null}};
  s.kept=()=>kept;s.store=new EventStore({get:()=>kept,set:async n=>{if(s.setFails)throw new Error('closed');kept=structuredClone(n);}},5000,()=>NOW);
  const core={getConsent:()=>s.consent,getDeviceId:()=>deviceId,getServerOrigin:()=>'https://fixture.invalid',signRequest:async()=>({})};s.core=core;s.link=core;
  s.reporter=createUsageReporter({store:s.store,link:{get:()=>s.link},uploadIntervalMs:60000,uploadBatchSize:200,now:()=>NOW,fetchImpl:async(u,o)=>{const p=sharedSettingsResponse(u,o);if(p)return p;s.log.push(o.method);
    if(o.method==='DELETE')return await new Promise(done=>s.waiting.push(done));const n=JSON.parse(o.body).length;return Response.json({accepted:n,duplicates:0,rejected:[],durability:'committed'});}});
  t.after(()=>s.reporter.stop());return s;}
const answers={ok:()=>Response.json({deletedEvents:1}),fail:()=>new Response('{}',{status:500})};
for(const [name,answer] of Object.entries(answers))test(`consent comes back while a deletion is under way (${name}): uploads go on after it, no further deletion`,async t=>{
  const s=setup(t);s.reporter.start();t.mock.timers.tick(5000);await flush();assert.deepEqual(s.log,['DELETE']);
  s.consent='granted';await s.store.put(make('new'));await s.reporter.grant();t.mock.timers.tick(5000);await flush();
  assert.deepEqual(s.log,['DELETE'],'the upload waits');s.waiting[0](answer());await flush();await s.reporter.drain();await flush();
  assert.deepEqual(s.log,['DELETE','POST']);t.mock.timers.tick(3600000);await flush();assert.equal(s.log.filter(x=>x==='DELETE').length,1);assert.equal(s.kept().events[0].upload.state,'sent');
});
test('answer arrives before grant finishes (fail): uploads still go on',async t=>{
  const s=setup(t);s.reporter.start();t.mock.timers.tick(5000);await flush();s.consent='granted';await s.store.put(make('new'));
  s.waiting[0](answers.fail());await s.reporter.grant();await flush();t.mock.timers.tick(5000);await flush();await s.reporter.drain();await flush();
  assert.deepEqual(s.log,['DELETE','POST']);
});
test('a due retry does not go out once consent is back but grant has not run yet',async t=>{
  const s=setup(t);s.reporter.start();s.consent='granted';t.mock.timers.tick(5000);await flush();assert.deepEqual(s.log,[]);
});
test('closed while a deletion is under way: no request later',async t=>{
  const s=setup(t);s.reporter.start();t.mock.timers.tick(5000);await flush();s.reporter.stop();s.waiting[0](answers.fail());await flush();await s.reporter.drain();
  s.consent='granted';t.mock.timers.tick(3600000);await flush();assert.deepEqual(s.log,['DELETE']);
});
test('first deletion: saving its answer fails, still asked again',async t=>{
  const s=setup(t,{withdrawal:null});const w=s.reporter.withdraw().catch(()=>{});await flush();s.setFails=true;s.waiting[0](answers.fail());await w;await flush();s.setFails=false;t.mock.timers.tick(3600000);await flush();assert.equal(s.log.length,2);
});
test('consent given while the plugin was away: a later withdrawal still clears and deletes',async t=>{
  const s=setup(t,{consent:'granted',withdrawal:{...pending,state:'sent',deletedEvents:0,lastError:null}});await s.store.put(make('new'));s.reporter.start();t.mock.timers.tick(5000);await flush();await s.reporter.drain();assert.deepEqual(s.log,['POST']);
  s.consent='withheld';const w=s.reporter.withdraw().catch(()=>{});await flush();s.waiting[0]?.(answers.ok());await w;assert.deepEqual(s.log,['POST','DELETE']);assert.equal(s.kept().events.length,0);
});
test('closed for good: a deletion under way plans no other one, nor does a late start',async t=>{
  const s=setup(t);s.reporter.start();t.mock.timers.tick(5000);await flush();s.reporter.close();s.waiting[0](answers.fail());await flush();await s.reporter.drain();
  s.reporter.start();t.mock.timers.tick(3600000);await flush();assert.deepEqual(s.log,['DELETE']);
});
test('withdrawn and given again at once: what was withdrawn is still deleted, before anything new goes out',async t=>{
  const s=setup(t,{consent:'granted',withdrawal:null});await s.store.put(make('old'));const w=s.reporter.withdraw();await flush();assert.deepEqual(s.log,['DELETE']);
  s.waiting[0](answers.ok());assert.equal(await w,'sent');await s.store.put(make('new'));await s.reporter.grant();t.mock.timers.tick(5000);await flush();await s.reporter.drain();
  assert.deepEqual(s.log,['DELETE','POST']);assert.deepEqual(s.kept().events.map(e=>[e.evidenceRef,e.upload.state]),[['new','sent']]);assert.equal(s.kept().withdrawal,null);
});
test('consent comes back while the retry is being signed: it does not go out',async t=>{
  const s=setup(t);let signed;s.core.signRequest=()=>new Promise(done=>{signed=done;});s.reporter.start();t.mock.timers.tick(5000);await flush();s.consent='granted';signed({});await flush();await s.reporter.drain();assert.deepEqual(s.log,[]);
});
