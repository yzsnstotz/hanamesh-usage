import test from 'node:test';
import assert from 'node:assert/strict';
import {fixtureHost} from './fixtures/host.mjs';
import {EventStore,PluginErrorStore,initialPluginErrors,validatePluginErrors,hostTooOld,hostRequirement,cleanVersion,createUsageEvent,eventIdForSeat,eventNonceForSeat} from '../lib/core/index.js';
import {createPluginErrors} from '../lib/host/plugin-errors.js';
import {createUsageReporter} from '../lib/host/upload.js';
import {mountTransport} from '../lib/host/transport.js';

const device='If4x36FUomFia_hUBG_SJxt77UtqvkWqWId-9H-XIbk',notice='hm-plugin-errors-v1',PATH='/v1/usage/plugin-errors';
const card='00000000-0000-4000-8000-000000000001',start=Date.parse('2026-12-25T03:10:00.000Z'),hour='2026-12-25T03:00:00.000Z';
const facts={hostVersion:'0.3.1',pluginVersion:'0.5.7',os:'mac'};
const policy={version:1,uploadIntervalMs:60000,catalogRefreshMs:300000,backfillWindowDays:30,countUnconfirmedCalls:false};
const refusal=(status,code)=>()=>Response.json({error:{code}},{status});
const accept=body=>Response.json({accepted:body.reports.length,updated:0,durability:'committed'});
function memory(value=initialPluginErrors()){const file={value,failing:false,get:()=>file.value,set:async next=>{if(file.failing)throw Error('DISK');validatePluginErrors(next);file.value=structuredClone(next);}};return file;}
function setup({snapshot,stopMark=null,answer=accept,cards=async()=>new Map()}={}){
 let time=start,consent='granted',current=device;const file=memory(snapshot),calls=[],f={answer};
 const core={getConsent:()=>consent,getConsentChangedAt:()=>f.changedAt??null,getDeviceId:()=>current,getServerOrigin:()=>'https://usage.example',getSession:()=>({registration:'registered'}),signRequest:async()=>{f.signing?.();return {'x-hm-device-id':current};}};
 const errors=createPluginErrors({global:file,stopMark,link:{get:()=>core},facts,settings:()=>policy,cards,now:()=>time,fetchImpl:async(url,options)=>{const body=JSON.parse(options.body);calls.push({url:String(url),options,body});return f.answer(body);}});
 return Object.assign(f,{errors,file,calls,setConsent:value=>{consent=value;},setDevice:value=>{current=value;},advance:ms=>{time+=ms;}});
}
const failure={errorCode:'NETWORK',stage:'install'};

test('with usage recording off nothing is kept and nothing is sent',async()=>{
 const f=setup({snapshot:{...initialPluginErrors(),noticeVersion:notice}});f.setConsent('withheld');
 assert.equal(await f.errors.report(failure),false);await f.errors.runOnce();
 assert.deepEqual(f.file.value.rows,[]);assert.equal(f.calls.length,0);
 await f.errors.choose(notice);assert.equal(f.errors.state().confirmed,false,'the explanation alone does not start it');
});
test('before the explanation is confirmed nothing is kept and nothing is sent',async()=>{
 const f=setup();assert.equal(await f.errors.report(failure),false);await f.errors.runOnce();
 assert.deepEqual(f.file.value.rows,[]);assert.equal(f.calls.length,0);
 const inner=new PluginErrorStore(memory());assert.equal(await inner.record(failure,facts,start,()=>true),false,'the file refuses on its own too');
 const row={...failure,...facts,hour,count:1,sent:0},left=setup({snapshot:{...initialPluginErrors(),rows:[row]}});
 await left.errors.runOnce();assert.equal(left.calls.length,0,'rows without a confirmation stay');
 await assert.rejects(f.errors.choose('hm-agent-usage-v1'),{code:'PLUGIN_ERROR_NOTICE_CHANGED'});assert.equal(await f.errors.report(failure),false);
 assert.equal((await f.errors.choose(notice)).confirmed,true);assert.equal(await f.errors.report(failure),true);f.errors.stop();
});
test('a report leaves with the listed fields only, whatever the caller put in it',async()=>{
 const f=setup({snapshot:{...initialPluginErrors(),noticeVersion:notice}});
 const secrets=['/Users/someone/plugin','someone','github.com/acme/private','ENOENT: open','--token=abc'];
 await f.errors.report({errorCode:'HOST_TOO_OLD',stage:'install',hanaId:card,path:secrets[0],user:secrets[1],repo:secrets[2],message:secrets[3],argv:secrets[4]});
 await f.errors.report({errorCode:secrets[3]+secrets[0],stage:secrets[2],hanaId:secrets[1]});
 await f.errors.runOnce();assert.equal(f.calls.length,1);const {url,options,body}=f.calls[0];
 assert.equal(url,'https://usage.example'+PATH);
 assert.deepEqual(body,{host:'dsh',consentId:null,noticeVersion:notice,reports:[
  {errorCode:'HOST_TOO_OLD',stage:'install',...facts,hour,count:1,hanaId:card},{errorCode:'UNKNOWN',stage:'other',...facts,hour,count:1}]});
 const outside=JSON.stringify([url,options.headers,options.body]),kept=JSON.stringify(f.file.value);
 for(const secret of secrets){assert(!outside.includes(secret),secret);assert(!kept.includes(secret),secret);}
});
test('a version leaves with its numbers and a plain release channel only',async()=>{
 const rule=/^[0-9]{1,9}(\.[0-9]{1,9}){1,3}(-(alpha|beta|rc|dev|canary|nightly|preview)(\.?[0-9]{1,9})?)?$/; // ERR1's server rule, verbatim
 for(const [version,sent] of [['0.3.0-rc.5','0.3.0-rc.5'],['1.0.0-beta1','1.0.0-beta1'],['1.0.0-nightly','1.0.0-nightly'],['1.0.0-leo.macbook','1.0.0'],['1.0.0+leo','1.0.0'],['1.0.0-rc.1+leo','1.0.0'],['1.0.0-rc.leo','1.0.0'],['1.0.0-RC.1','1.0.0'],['1.2','1.2'],['1','x'],['v1.0.0','x'],['1.0.0-/Users/leo','x'],[undefined,'x']]){
  assert.equal(cleanVersion(version)??'x',sent,String(version));if(sent!=='x')assert.match(sent,rule);
 }
 const file=memory({...initialPluginErrors(),noticeVersion:notice}),store=new PluginErrorStore(file);
 await store.record(failure,{...facts,hostVersion:'0.3.0-leo.macbook',pluginVersion:'0.5.7+leo'},start,()=>true);
 assert.deepEqual([file.value.rows[0].hostVersion,file.value.rows[0].pluginVersion],['0.3.0','0.5.7']);
 assert.equal(hostTooOld('0.4.0-leo.1','>=0.4.0'),true,'the local comparison still uses the full version');
});
test('repeats in one hour are one report whose count is the running total',async()=>{
 const f=setup({snapshot:{...initialPluginErrors(),noticeVersion:notice}});
 await f.errors.report(failure);await f.errors.report(failure);await f.errors.runOnce();await f.errors.runOnce();
 await f.errors.report(failure);await f.errors.runOnce();
 f.advance(3600000);await f.errors.report(failure);await f.errors.runOnce();
 assert.deepEqual(f.calls.map(call=>call.body.reports.map(row=>[row.hour,row.count])),[[[hour,2]],[[hour,3]],[['2026-12-25T04:00:00.000Z',1]]]);
});
test('a device keeps at most 50 different errors a day',async()=>{
 const f=setup({snapshot:{...initialPluginErrors(),noticeVersion:notice}});
 for(let n=0;n<60;n++)await f.errors.report({...failure,hanaId:'00000000-0000-4000-8000-'+String(n).padStart(12,'0')});
 await f.errors.runOnce();await f.errors.runOnce();
 assert.deepEqual(f.calls.map(call=>call.body.reports.length),[50]);
 f.advance(86400000);assert.equal(await f.errors.report(failure),true);
});
test('switching off removes what was not sent before the server is told, and needs a new confirmation',async t=>{
 const original=globalThis.fetch,calls=[],file=memory({...initialPluginErrors(),noticeVersion:notice});t.after(()=>{globalThis.fetch=original;});
 globalThis.fetch=async(url,options={})=>{calls.push([options.method??'GET',new URL(url).pathname,file.value.rows.length,file.value.noticeVersion]);return options.method==='DELETE'?Response.json({deletedEvents:0}):Response.json(policy);};
 const host=await fixtureHost({consent:'granted',serverOrigin:'https://usage.example',errorDomain:{global:file,close:async()=>{},facts}});
 await host.api.drain();
 assert.equal(await host.api.reportPluginError({...failure,message:'x'}),true);assert.equal(file.value.rows.length,1);
 host.setConsent('withheld');await host.api.drain();
 assert.deepEqual([file.value.rows,file.value.noticeVersion],[[],null]);
 assert.deepEqual(calls.filter(call=>call[0]==='DELETE').map(call=>call.slice(2)),[[0,null]]);
 assert.equal(calls.some(call=>call[1]===PATH),false);
 host.setConsent('granted');await host.api.drain();
 assert.equal(host.api.panel().pluginErrors.confirmed,false);assert.equal(await host.api.reportPluginError(failure),false);
 await host.close();
});
test('a switch-off while a report is being signed stops it, and the page\'s own stop clears too',async()=>{
 const f=setup({snapshot:{...initialPluginErrors(),noticeVersion:notice}});await f.errors.report(failure);
 f.signing=()=>{f.setConsent('withheld');};await f.errors.runOnce();assert.equal(f.calls.length,0);
 f.signing=undefined;f.setConsent('granted');assert.equal((await f.errors.choose(null)).confirmed,false);f.errors.stop();
 assert.deepEqual(f.file.value.rows,[]);await f.errors.runOnce();assert.equal(f.calls.length,0);
});
test('stopping does not wait for a card table that is still downloading, and sends nothing afterwards',{timeout:5000},async()=>{
 let arrive;const f=setup({snapshot:{...initialPluginErrors(),noticeVersion:notice},cards:()=>new Promise(resolve=>{arrive=resolve;})});
 await f.errors.report({errorCode:'UNKNOWN',stage:'load',sourceKey:'a'.repeat(64)});const run=f.errors.runOnce();
 while(!arrive)await new Promise(resolve=>setImmediate(resolve));
 assert.equal((await f.errors.choose(null)).confirmed,false);assert.deepEqual([f.file.value.rows,f.file.value.noticeVersion],[[],null]);
 arrive(new Map());await run;f.errors.stop();assert.equal(f.calls.length,0);assert.deepEqual(f.file.value.rows,[]);
});
test('a stop that could not be saved says so, sends nothing, and is finished by the next run or the next start',async()=>{
 const mark={value:{schemaVersion:1,stopped:false},get:()=>mark.value,set:async next=>{mark.value=next;}},snapshot={...initialPluginErrors(),noticeVersion:notice};
 const f=setup({snapshot,stopMark:mark});await f.errors.report(failure);f.file.failing=true;
 const answer=await f.errors.choose(null);assert.deepEqual([answer.confirmed,answer.stopping],[false,true]);
 await assert.rejects(f.errors.choose(notice),{code:'PLUGIN_ERRORS_NOT_SAVED'});
 await f.errors.runOnce();assert.equal(f.calls.length,0);assert.equal(await f.errors.report(failure),false);assert.equal(f.file.value.rows.length,1);
 await f.errors.close();assert.equal(mark.value.stopped,true);
 const next=setup({snapshot:f.file.value,stopMark:mark});assert.equal(next.errors.state().stopping,true);assert.equal(await next.errors.report(failure),false);
 await next.errors.runOnce();assert.equal(next.calls.length,0);
 assert.deepEqual([next.file.value.rows,next.file.value.noticeVersion,mark.value.stopped,next.errors.state().stopping],[[],null,false,false]);
 assert.equal((await next.errors.choose(notice)).confirmed,true);next.errors.stop();await next.errors.report(failure);await next.errors.runOnce();assert.equal(next.calls.length,1);
 const again=setup({snapshot});await again.errors.report(failure);again.file.failing=true;await again.errors.choose(null);again.file.failing=false;await again.errors.close();
 assert.deepEqual([again.file.value.rows,again.file.value.noticeVersion],[[],null],'closing DSH tries once more');
});
test('a confirmation given before usage recording was switched off and on again no longer counts',async()=>{
 const f=setup();f.changedAt='2026-12-25T01:00:00.000Z';await f.errors.choose(notice);f.errors.stop();assert.equal(await f.errors.report(failure),true);
 const next=setup({snapshot:f.file.value});next.changedAt='2026-12-25T02:00:00.000Z';
 assert.equal(next.errors.state().confirmed,false);assert.equal(await next.errors.report(failure),false);await next.errors.runOnce();
 assert.equal(next.calls.length,0);assert.deepEqual([next.file.value.rows,next.file.value.noticeVersion],[[],null]);
 const early=setup({snapshot:f.file.value});early.changedAt='2026-12-25T02:00:00.000Z';
 assert.equal((await early.errors.choose(notice)).confirmed,true);early.errors.stop();assert.deepEqual(early.file.value.rows,[],'confirming again before the first run removes the old reports too');
 await early.errors.runOnce();assert.equal(early.calls.length,0);assert.equal(early.errors.state().confirmed,true);
});
test('a refused report never touches usage uploads',async()=>{
 for(const answer of [refusal(400,'USAGE_INPUT_INVALID'),refusal(404,'USAGE_NOT_FOUND'),refusal(503,'X'),refusal(429,'USAGE_RATE_LIMITED'),()=>{throw Error('offline');}]){
  let events={schemaVersion:1,events:[],withdrawal:null,inventory:{last:null}};
  const store=new EventStore({get:()=>events,set:async next=>{events=structuredClone(next);}},500,()=>start);
  const eventId=eventIdForSeat(device,'shared','one');
  await store.put(createUsageEvent({eventId,deviceId:device,hanaRef:'shared',action:'open',occurredAt:hour,nonce:eventNonceForSeat(eventId),signature:Buffer.alloc(64).toString('base64url'),source:'seat',sourcePlugin:'shared',evidenceRef:'one'}));
  const core={getConsent:()=>'granted',getDeviceId:()=>device,getServerOrigin:()=>'https://usage.example',getSession:()=>({registration:'registered'}),signRequest:async()=>({})};
  const link={get:()=>core},fetchImpl=async(url,options)=>{const path=new URL(url).pathname;if(path===PATH)return answer();if(path==='/v1/usage/settings')return Response.json(policy);
   return Response.json({accepted:JSON.parse(options.body).length,duplicates:0,rejected:[],durability:'committed'});};
  const reporter=createUsageReporter({store,link,uploadIntervalMs:60000,uploadBatchSize:200,now:()=>start,fetchImpl});
  const errors=createPluginErrors({global:memory({...initialPluginErrors(),noticeVersion:notice}),link,facts,settings:()=>policy,cards:reporter.cardTable,now:()=>start,fetchImpl});
  await errors.report(failure);await errors.runOnce();
  assert.equal(await reporter.runOnce(),'uploaded');assert.equal(store.getSnapshot().events[0].upload.state,'sent');assert.equal(reporter.health().lastError,null);reporter.stop();
 }
});
test('a report that cannot be kept never disturbs the upload that failed',async()=>{
 let events={schemaVersion:1,events:[],withdrawal:null,inventory:{last:null}},time=start,up=false;
 const store=new EventStore({get:()=>events,set:async next=>{events=structuredClone(next);}},500,()=>time),eventId=eventIdForSeat(device,'shared','one');
 await store.put(createUsageEvent({eventId,deviceId:device,hanaRef:'shared',action:'open',occurredAt:hour,nonce:eventNonceForSeat(eventId),signature:Buffer.alloc(64).toString('base64url'),source:'seat',sourcePlugin:'shared',evidenceRef:'one'}));
 const core={getConsent:()=>'granted',getDeviceId:()=>device,getServerOrigin:()=>'https://usage.example',getSession:()=>({registration:'registered'}),signRequest:async()=>({})},link={get:()=>core};
 const file=memory({...initialPluginErrors(),noticeVersion:notice}),errors=createPluginErrors({global:file,link,facts,settings:()=>policy,cards:async()=>null,now:()=>time,fetchImpl:()=>assert.fail('nothing was kept')});file.failing=true;
 const reporter=createUsageReporter({store,link,uploadIntervalMs:60000,uploadBatchSize:200,now:()=>time,onProblem:errorCode=>{void errors.report({errorCode,stage:'upload'});},fetchImpl:async(url,options)=>{
  if(new URL(url).pathname==='/v1/usage/settings')return Response.json(policy);if(!up)throw Error('offline');return Response.json({accepted:JSON.parse(options.body).length,duplicates:0,rejected:[],durability:'committed'});}});
 assert.equal(await reporter.runOnce(),'backoff');await new Promise(resolve=>setImmediate(resolve));
 up=true;time+=60000;assert.equal(await reporter.runOnce(),'uploaded');reporter.stop();
});
test('each server answer ends the way the contract says',async()=>{
 const after=async answer=>{const f=setup({snapshot:{...initialPluginErrors(),noticeVersion:notice},answer});await f.errors.report(failure);await f.errors.runOnce();return f;};
 for(const answer of [refusal(404,'X'),refusal(400,'USAGE_INPUT_INVALID')])assert.deepEqual((await after(answer)).file.value.rows,[]);
 const refused=await after(refusal(409,'USAGE_PLUGIN_ERROR_NOTICE_REQUIRED'));
 assert.deepEqual([refused.file.value.rows,refused.errors.state()],[[],{available:false,noticeVersion:notice,confirmed:false,stopping:false}]);
 await assert.rejects(refused.errors.choose(notice));refused.advance(86400000);await refused.errors.runOnce();assert.equal(refused.calls.length,1);
 const full=await after(refusal(429,'USAGE_PLUGIN_ERROR_DAILY_LIMIT'));full.advance(3600000);await full.errors.runOnce();assert.equal(full.calls.length,1);
 full.advance(86400000);full.answer=accept;await full.errors.runOnce();assert.equal(full.calls.length,2);assert.equal(full.file.value.rows[0]?.sent??1,1);
 const busy=await after(refusal(503,'X'));await busy.errors.runOnce();assert.equal(busy.calls.length,1,'waits before the next try');
 busy.advance(60000);busy.answer=accept;await busy.errors.runOnce();assert.equal(busy.calls.length,2);
 const slow=await after(()=>Response.json({error:{code:'USAGE_RATE_LIMITED'}},{status:429,headers:{'retry-after':'300'}}));slow.advance(299000);await slow.errors.runOnce();assert.equal(slow.calls.length,1);slow.advance(1000);await slow.errors.runOnce();assert.equal(slow.calls.length,2);
 const kept=await after(refusal(409,'USAGE_CONSENT_WITHDRAWN'));assert.equal(kept.file.value.rows.length,1);
 const old=await after(refusal(503,'X'));old.advance(31*86400000);await old.errors.runOnce();assert.deepEqual(old.file.value.rows,[]);
});
test('a plugin that did not load is reported once, under its card when the public table knows it',async()=>{
 const key='a'.repeat(64),other='b'.repeat(64);let table=null;
 const f=setup({snapshot:{...initialPluginErrors(),noticeVersion:notice},cards:async()=>table});
 await f.errors.report({errorCode:'HOST_TOO_OLD',stage:'load',sourceKey:key});await f.errors.report({errorCode:'UNKNOWN',stage:'load',sourceKey:other});
 await f.errors.runOnce();assert.equal(f.calls.length,0,'waits for the table');
 table=new Map([[key,card]]);await f.errors.runOnce();
 assert.deepEqual(f.calls[0].body.reports.map(row=>[row.errorCode,row.hanaId]),[['HOST_TOO_OLD',card],['UNKNOWN',undefined]]);
 assert.doesNotMatch(f.calls[0].options.body,/sourceKey|aaaa|bbbb/);
 const file=memory({...initialPluginErrors(),noticeVersion:notice}),bundle={name:'broken',version:'1.0.0',installed:true,availability:'profile',error:{code:'incompatible-version',incompatible:[{runtimeVersion:'0.3.1',requirements:{'engines.dsh':'>=0.4.0'}}]}};
 const host=await fixtureHost({consent:'granted',errorDomain:{global:file,close:async()=>{},facts},pluginManager:{listBundles:async()=>[bundle]}});
 host.setConsent('granted');await host.api.drain();await host.close();
 assert.deepEqual(file.value.rows.map(row=>[row.errorCode,row.stage,row.count]),[['HOST_TOO_OLD','load',1]]);
});
test('a host is called too old only when every allowed range starts above it',()=>{
 for(const [running,range,old] of [['0.3.1','>=0.4.0',true],['0.3.1','>=0.4.0 <0.6.0-0 || >=0.5.0-0 <0.6.0-0',true],['0.3.1','>=0.2.0 <0.3.0',false],['0.7.0','^0.5.0',false],['0.4.0-rc.1','>=0.4.0',true],['0.4.0-rc.2','>=0.4.0-rc.1',false],
  ['0.3.1','0.4.0 - 0.5.0',true],['0.3.1','>=0.2.0 <0.3.0 || >=0.4.0',false],['0.3.1','<0.3.0',false],['0.3.1','*',false],['0.3.1','not a range',false],['nope','>=0.4.0',false],['0.3.1',undefined,false]])assert.equal(hostTooOld(running,range),old,`${running} ${range}`);
 assert.deepEqual(hostRequirement({incompatible:[{runtimeVersion:'0.3.1',requirements:{'engines.dsh':'>=0.4.0'}}]}),{required:'>=0.4.0',running:'0.3.1',tooOld:true});
 assert.equal(hostRequirement({incompatible:[{runtimeVersion:'0.3.1',requirements:{'engines.dsh':'/Users/someone'}}]}),null);assert.equal(hostRequirement(undefined),null);
});
test('a damaged or unwritable file switches off only this feature',async()=>{
 const broken=setup({snapshot:{nonsense:1}});assert.equal(await broken.errors.report(failure),false);await broken.errors.runOnce();await broken.errors.clear();
 assert.deepEqual(broken.errors.state(),{available:false,noticeVersion:notice,confirmed:false,stopping:false});
 const f=setup({snapshot:{...initialPluginErrors(),noticeVersion:notice}});f.file.failing=true;assert.equal(await f.errors.report(failure),false);
 f.setConsent('withheld');await f.errors.clear();f.setConsent('granted');f.file.failing=false;
 assert.equal(await f.errors.report(failure),false,'a confirmation that could not be removed is not used again');
 assert.throws(()=>new PluginErrorStore(memory({...initialPluginErrors(),rows:[{path:'/x'}]})),{code:'INVALID_PLUGIN_ERRORS'});
});
test('only the page\'s own exact request can change the choice',async()=>{
 const routes=new Map(),chosen=[];mountTransport({connection:{fetch:{register:route=>{routes.set(route.path,route);return()=>{};}}},effect:fn=>fn()},{choosePluginErrors:async value=>{chosen.push(value);return {confirmed:value!==null};}});
 const path='/api/hanamesh/usage/panel/plugin-errors',good={'content-type':'application/json','x-hanamesh-client':'usage-v1'};
 const send=(body,headers=good,suffix='')=>routes.get(path).fetch(new Request('http://127.0.0.1'+path+suffix,{method:'POST',headers,body}));
 const body=JSON.stringify({noticeVersion:notice});
 assert.equal((await send(body)).status,200);assert.equal((await send('{"noticeVersion":null}')).status,200);
 for(const reply of [send(body,{'content-type':'application/json'}),send(body,{...good,'content-type':'text/plain'}),send(body,good,'?x=1'),send('{}'),send('nonsense'),send('null'),send('{"noticeVersion":1}'),send('{"noticeVersion":null,"x":1}')])assert.equal((await reply).status,400);
 assert.deepEqual(chosen,[notice,null]);
});
