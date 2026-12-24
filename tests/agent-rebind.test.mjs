import {agentHome} from './fixtures/agent.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,readdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {AgentStore} from '../lib/agent/store.mjs';
import {bind,unbind} from '../lib/agent/account.mjs';
import {localRecordingEnabled,refreshOnboarding} from '../lib/agent/onboarding.mjs';
import {firstConsentNotice} from '../lib/agent/notice.mjs';
import {beginWithdrawal} from '../lib/agent/withdraw.mjs';
import {agentLock} from '../lib/agent/sender-lock.mjs';

const at='2026-12-16T00:00:00.000Z',website='http://127.0.0.1:32102';
const fact={factId:'a'.repeat(64),channel:'claude',pluginId:'target@market',feature:'mcp:echo',success:true,occurredAt:at,disposition:'attributed'};
/** Core's agent operations as one state machine: a stop note always wins until restartOnboarding names its generation. */
async function fixture(t){
 const home=await agentHome(t,'hm-rebind-');let device='A'.repeat(43),stop=null,prepared=null,granted=false,online=true,fail=null;const calls=[];
 const consent=()=>stop?{state:'withheld',changedAt:at,consentId:stop,authorization:null}:granted?{state:'granted',changedAt:at,consentId:prepared,authorization:'website'}:{state:'withheld',changedAt:null,consentId:prepared,authorization:null};
 const r={agentHome:home,sharedHome:home,host:{channel:'claude',home:join(home,'claude')},config:{serverOrigin:'http://127.0.0.1:32101',websiteOrigin:website,requestTimeoutMs:2000},store:new AgentStore(home),
  async call(input){
   calls.push(input.operation);if(fail===input.operation){fail=null;throw Error('CORE_AGENT_UNAVAILABLE');}
   if(input.operation==='state')return {agentProtocolVersion:2,canForgetDevice:true,deviceId:device,consent:consent()};
   if(input.operation==='consent'){stop=consent().consentId??randomUUID();return {consent:consent()};}
   if(input.operation==='forgetDevice'){device=null;prepared=null;granted=false;return {deviceId:input.deviceId,forgotten:true};}
   if(input.operation==='restartOnboarding'){assert.equal(input.consentId,stop);stop=null;prepared=null;granted=false;return {consent:consent()};}
   if(!online)throw Error('SERVER_UNREACHABLE');
   if(input.operation==='withdraw')return {deletedEvents:0,consentId:stop,state:'withdrawn',barrier:'committed'};
   if(stop)throw Error('CONSENT_WITHHELD');
   if(input.operation==='prepareOnboarding'){device??='B'.repeat(43);prepared??=randomUUID();return {url:`${website}/me/bind?flow=agent&consentId=${prepared}`,expiresAt:'2026-12-16T00:05:00.000Z',consentId:prepared,deviceId:device};}
   if(input.operation==='syncOnboarding')return {onboarding:{binding:null},consent:consent()};
   throw Error('unexpected '+input.operation);
  }};
 return {r,home,calls,agree(){granted=true;},closeFromWebsite(){stop=prepared;},setOnline(v){online=v;},failOnce(op){fail=op;},device:()=>device,generation:()=>prepared,stopped:()=>stop!==null};
}
const bound=async f=>{await bind(f.r);f.agree();assert.equal((await bind(f.r)).state,'active');};

test('after an unlink the user can bind again, twice in a row, each time with a new consent and no earlier records',async t=>{
 const f=await fixture(t);await bound(f);
 for(let round=0;round<2;round++){
  const before=f.generation();await f.r.store.record(fact,true);assert.equal((await f.r.store.rows()).length,1);
  assert.equal((await unbind(f.r,{deviceId:f.device()})).state,'removed');assert.equal(await localRecordingEnabled(f.r),false);
  const link=await bind(f.r);assert.equal(link.state,'pending');assert.match(link.websiteUrl,/\/me\/bind/);
  assert.notEqual(f.generation(),before);assert.equal((await f.r.call({operation:'state'})).consent.state,'withheld','asking for a link grants nothing');
  assert.deepEqual(await f.r.store.rows(),[]);assert.equal(await localRecordingEnabled(f.r),true);
  f.agree();assert.equal((await bind(f.r)).state,'active');
 }
});
test('background work, reminders and a restart never reopen a closed device',async t=>{
 const f=await fixture(t);await bound(f);await beginWithdrawal(f.r);f.calls.length=0;
 assert.deepEqual(await refreshOnboarding(f.r),{state:'closed'});assert.deepEqual(await refreshOnboarding(f.r,{link:true}),{state:'closed'});
 assert.equal(await firstConsentNotice(f.r,()=>assert.fail('no reminder'),{payload:{session_id:'s',source:'startup'}}),false);
 assert.ok(f.stopped());assert.deepEqual([...new Set(f.calls)],['state']);
});
test('a close made on the website is reopened the same way and drops what was waiting locally',async t=>{
 const f=await fixture(t);await bound(f);await f.r.store.record(fact,true);f.closeFromWebsite();
 assert.equal((await bind(f.r)).state,'pending');assert.deepEqual(await f.r.store.rows(),[]);assert.ok(f.calls.includes('withdraw'));
});
test('an offline or interrupted reopen stays closed and the next request finishes it',async t=>{
 const f=await fixture(t);await bound(f);f.setOnline(false);assert.equal((await unbind(f.r,{deviceId:f.device()})).state,'pending');
 await assert.rejects(bind(f.r),/SERVER_UNREACHABLE/);assert.ok(f.stopped());assert.equal(await localRecordingEnabled(f.r),false);
 f.setOnline(true);f.failOnce('restartOnboarding');await assert.rejects(bind(f.r),/CORE_AGENT_UNAVAILABLE/);assert.ok(f.stopped());assert.equal(await localRecordingEnabled(f.r),false);
 // Killed after Core restarted but before the receipt was removed: still closed, and asking again continues.
 const receipt=await readFile(join(f.home,'withdrawal.json'),'utf8');assert.equal((await bind(f.r)).state,'pending');await writeFile(join(f.home,'withdrawal.json'),receipt);
 assert.equal(await localRecordingEnabled(f.r),false);assert.equal((await bind(f.r)).state,'pending');assert.equal(await localRecordingEnabled(f.r),true);
 assert.ok(!(await readdir(f.home)).includes('withdrawal.json'));
});
test('while another process reopens, a second request changes nothing',async t=>{
 const f=await fixture(t);await bound(f);await beginWithdrawal(f.r);f.calls.length=0;f.r.config.requestTimeoutMs=20;
 const release=await agentLock(f.home,'reopen');await assert.rejects(bind(f.r),/AGENT_REOPEN_BUSY/);assert.ok(f.stopped());assert.deepEqual([...new Set(f.calls)],['state']);
 await release();assert.equal((await bind(f.r)).state,'pending');
});

test('confirmed website unlink stops recording, skips DELETE and resumes an interrupted restart',async t=>{
 const f=await fixture(t);await bound(f);await f.r.store.record(fact,true);
 const old=f.device(),generation=f.generation(),call=f.r.call;
 f.r.call=async input=>{
  if(input.operation==='syncOnboarding'&&f.device()===old)throw Object.assign(Error('USAGE_DEVICE_REVOKED'),{status:401});
  return call(input);
 };
 assert.equal((await refreshOnboarding(f.r)).state,'revoked');
 assert.equal(await localRecordingEnabled(f.r),false);assert.deepEqual(await f.r.store.rows(),[]);
 assert.equal(f.device(),old);assert.equal(f.calls.includes('withdraw'),false);
 f.failOnce('restartOnboarding');await assert.rejects(bind(f.r),/CORE_AGENT_UNAVAILABLE/);
 assert.equal(await localRecordingEnabled(f.r),false);
 const next=await bind(f.r);assert.equal(next.state,'pending');assert.notEqual(f.generation(),generation);assert.notEqual(f.device(),old);
 assert.equal(f.calls.includes('withdraw'),false);
 f.agree();assert.equal((await bind(f.r)).state,'active');
});

test('a generic 401 or revocation code with a different status leaves the device alone',async t=>{
 for(const [status,code] of [[401,'USAGE_AUTH_REQUIRED'],[403,'USAGE_DEVICE_REVOKED'],[500,'IDENTITY_DEVICE_REVOKED']]){
  const f=await fixture(t);await bound(f);const old=f.device(),call=f.r.call;
  f.r.call=async input=>{if(input.operation==='syncOnboarding')throw Object.assign(Error(code),{status});return call(input);};
  await assert.rejects(bind(f.r),error=>error.message===code);
  assert.equal(f.device(),old);assert.equal(f.stopped(),false);
 }
});

test('first bind recovers a revoked shared device even when prepare created the pending generation',async t=>{
 const f=await fixture(t),old=f.device(),call=f.r.call;
 await f.r.store.record(fact,true);
 f.r.call=async input=>{
  const result=await call(input);
  if(input.operation==='prepareOnboarding'&&f.device()===old)throw Object.assign(Error('USAGE_DEVICE_REVOKED'),{status:401});
  return result;
 };
 assert.equal((await bind(f.r)).state,'pending');
 assert.notEqual(f.device(),old);assert.deepEqual(await f.r.store.rows(),[]);
 assert.equal(f.calls.includes('withdraw'),false);
 assert.equal((await call({operation:'state'})).consent.state,'withheld');
});

test('a concurrent approval during first prepare cannot be cleared by the late rejection',async t=>{
 const f=await fixture(t),old=f.device(),call=f.r.call;
 f.r.call=async input=>{
  const result=await call(input);
  if(input.operation==='prepareOnboarding'){f.agree();throw Object.assign(Error('USAGE_DEVICE_REVOKED'),{status:401});}
  return result;
 };
 await assert.rejects(bind(f.r),/AGENT_DEVICE_CHANGED/);
 assert.equal(f.device(),old);assert.equal(f.stopped(),false);
 assert.equal((await call({operation:'state'})).consent.state,'granted');
});
