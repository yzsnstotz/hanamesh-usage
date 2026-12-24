import {agentHome} from './fixtures/agent.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {claudeKey,validateCatalog} from '../src/agent/catalog.mjs';
import {mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,generateKeyPairSync,sign,verify} from 'node:crypto';
import {AgentStore} from '../src/agent/store.mjs';
import {uploadOnce} from '../lib/agent/upload.mjs';
import {projectHook} from '../src/agent/project.mjs';
import {agentSigningJSON} from '../lib/core/agent-event.js';

// Contract doubles only: no production backend or account. Real Ed25519 signatures over actual upload bytes.
async function fixture(t,channel='codex'){
 const root=await agentHome(t,'hm-agent-upload-');
 const {publicKey,privateKey}=generateKeyPairSync('ed25519');
 const deviceId=createHash('sha256').update(publicKey.export({format:'der',type:'spki'}).subarray(-32)).digest('base64url');
 const consentId='11111111-1111-4111-8111-111111111111';let consent='granted';const calls=[],posted=[];
 const r={agentHome:root,env:{CLAUDE_CONFIG_DIR:join(root,'claude')},config:{serverOrigin:'http://127.0.0.1:34111',websiteOrigin:'http://127.0.0.1:34112'},store:new AgentStore(root),async call(input){calls.push(input.operation);if(input.operation==='state')return {consent:{state:consent,consentId,authorization:'website'},deviceId};if(input.operation==='sign'){assert.deepEqual(Object.keys(input).sort(),['bytes','operation']);assert.equal(Buffer.from(input.bytes,'base64').toString('base64'),input.bytes);return {signature:sign(null,Buffer.from(input.bytes,'base64'),privateKey).toString('base64url')};}if(input.operation==='signRequest')return {'x-fixture':'signed'};return {deviceId};}};
 const catalog={schemaVersion:1,eventProtocol:'hm-agent-v1',generatedAt:'2026-10-15T00:00:00.000Z',settings:{uploadIntervalMs:60000,catalogRefreshMs:300000,backfillWindowDays:30,countUnconfirmedCalls:false},plugins:[{hanaRef:'hana-target',githubRepo:'owner/repo',...(channel==='claude'?{repoSubdirectory:null}:{}),channel,pluginName:'target',marketplace:'market',pluginId:'target@market',mcpServers:['probe'],skills:['hello']}]};
 const request=async(origin,path,init)=>{calls.push(path);if(path==='/v1/registry/agent-catalog')return catalog;assert.equal(path,'/v2/usage/events');const rows=JSON.parse(init.body);posted.push(...rows);for(const row of rows){assert.ok(verify(null,Buffer.from(agentSigningJSON(row)),publicKey,Buffer.from(row.signature,'base64url')));assert.equal(verify(null,Buffer.from(agentSigningJSON({...row,channel:row.channel==='codex'?'claude':'codex'})),publicKey,Buffer.from(row.signature,'base64url')),false);}return {durability:'committed',accepted:rows.length,duplicates:0,rejected:[]};};
 const row={factId:'a'.repeat(64),channel:'codex',pluginId:'target@market',feature:'mcp:echo',success:true,occurredAt:'2026-10-15T10:00:00.000Z',disposition:'attributed'};
 return {r,row,request,calls,posted,catalog,consentId,setConsent(value){consent=value;}};
}
test('a future channel is skipped before caching and uploading Claude activity',async t=>{
 const f=await fixture(t,'claude'),[claude]=f.catalog.plugins;
 f.catalog.plugins.unshift({...claude,channel:'gemini-future',hanaRef:'future-target'});
 const expected={...f.catalog,plugins:[claude]};
 assert.deepEqual(validateCatalog(f.catalog),expected);
 assert.equal(f.catalog.plugins.length,2);
 await f.r.store.record({...f.row,channel:'claude',claudeSourceKey:claudeKey('owner/repo',null)},true);
 await uploadOnce(f.r,{now:Date.parse('2026-10-16T00:00:00.000Z'),request:f.request});
 assert.deepEqual(f.r.cachedCatalog.value,expected);
 assert.deepEqual(JSON.parse(await readFile(join(f.r.agentHome,'catalog.json'),'utf8')),expected);
 assert.deepEqual(f.posted.filter(row=>row.action==='use').map(row=>[row.channel,row.hanaRef]),[['claude','hana-target']]);
});
test('Claude calls kept by an earlier version are sent once their install proves the source',async t=>{
 const f=await fixture(t,'claude'),home=f.r.env.CLAUDE_CONFIG_DIR;
 const send=()=>uploadOnce(f.r,{now:Date.parse('2026-10-16T00:00:00.000Z'),request:f.request});
 const install=async(installedAt,lastUpdated)=>{await mkdir(join(home,'plugins'),{recursive:true});await writeFile(join(home,'plugins/installed_plugins.json'),JSON.stringify({plugins:{'target@market':[{installPath:join(home,'x'),installedAt,lastUpdated,directoryRepositoryKey:'github.com/owner/repo#'}]}}));};
 await f.r.store.record({...f.row,channel:'claude'},true);
 await send();assert.equal(f.posted.length,0,'no install to prove it');
 const early='2026-10-01T00:00:00.000Z',late='2026-10-15T11:00:00.000Z';
 for(const [installed,updated,label] of [[late,late,'installed after the call'],[early,late,'installed before, updated after the call'],[early,undefined,'no update time'],[early,'unreadable','unreadable update time'],[undefined,early,'no install time']]){
  await install(installed,updated);await send();assert.equal(f.posted.length,0,label);
 }
 await install(early,early);await send();
 assert.deepEqual(f.posted.filter(row=>row.action==='use').map(row=>row.hanaRef),['hana-target']);
});
test('a future channel cannot hide an invalid Claude plugin or malformed row',async t=>{
 const {catalog}=await fixture(t,'claude'),[claude]=catalog.plugins;
 const future={...claude,channel:'gemini-future'};
 for(const invalid of [{...claude,pluginId:'wrong'},null,'claude',[],{}]){
  assert.throws(()=>validateCatalog({...catalog,plugins:[future,invalid]}),{message:'AGENT_CATALOG_INVALID'});
 }
});
test('no network before consent, catalog unavailable does not downgrade, unlisted names do not upload',async t=>{
 const f=await fixture(t);f.setConsent('withheld');
 assert.equal((await uploadOnce(f.r,{request:()=>assert.fail('network before consent')})).state,'withheld');
 f.setConsent('granted');await f.r.store.record({...f.row,pluginId:'private-name@market'},true);
 await uploadOnce(f.r,{now:Date.parse('2026-10-16T00:00:00.000Z'),request:f.request});assert.equal(f.posted.length,0);assert.ok(!f.calls.includes('register'));
 f.r.cachedCatalog=null;await assert.rejects(uploadOnce(f.r,{request:async()=>({schemaVersion:1})}),/AGENT_CATALOG_INVALID/);
});
test('signed channel/feature/result, minimal fields, stable bytes on explicit retry and no automatic replay after unknown commit',async t=>{
 const f=await fixture(t);await f.r.store.record(f.row,true);
 let sentBody;
 await assert.rejects(uploadOnce(f.r,{now:Date.parse('2026-10-16T00:00:00.000Z'),request:async(o,p,i)=>{if(p==='/v2/usage/events'){sentBody=i.body;throw new Error('commit unknown');}return f.request(o,p,i);}}));
 assert.equal((await f.r.store.rows())[0].delivery.state,'unconfirmed');
 await uploadOnce(f.r,{now:Date.parse('2026-10-16T00:00:00.000Z'),request:f.request});assert.equal(f.posted.filter(row=>row.action==='use').length,0,'unknown use must not replay');assert.equal(f.posted.filter(row=>row.action==='install').length,1,'independent first actual call install');
 await f.r.store.mark(f.row.factId,null);
 await uploadOnce(f.r,{now:Date.parse('2026-10-16T00:00:00.000Z'),request:async(o,p,i)=>{if(p==='/v2/usage/events'&&JSON.parse(i.body)[0].action==='use')assert.equal(i.body,sentBody);return f.request(o,p,i);}});
 assert.deepEqual(Object.keys(f.posted.find(row=>row.action==='use')),['deviceId','hanaRef','action','occurredAt','eventId','nonce','channel','feature','success','signature']);
 assert.equal((await f.r.store.rows())[0].delivery.state,'sent');
});
test('failed tool use is visible as success=false and a malformed receipt never becomes confirmed',async t=>{
 const f=await fixture(t);await f.r.store.record({...f.row,success:false},true);
 await assert.rejects(uploadOnce(f.r,{now:Date.parse('2026-10-16T00:00:00.000Z'),request:async(o,p,i)=>{if(p==='/v2/usage/events')return {accepted:1,duplicates:1,rejected:[],durability:'committed'};return f.request(o,p,i);}}),/RESPONSE_INVALID/);
 assert.equal((await f.r.store.rows())[0].delivery.state,'unconfirmed');
});

test('website agreement precedes event upload and keeps unknown success null',async t=>{
 const f=await fixture(t);f.catalog.settings.countUnconfirmedCalls=true;await f.r.store.record({...f.row,success:null,disposition:'unverified'},true);
 await uploadOnce(f.r,{now:Date.parse('2026-10-16T00:00:00.000Z'),request:f.request});
 assert.equal(f.posted[0].success,null);assert.ok(f.posted[0].nonce.startsWith('g'+f.consentId+'.'));
 assert.ok(f.calls.includes('syncOnboarding'));assert.equal(f.calls.some(x=>x.includes?.('/consents/')),false);
});
test('a grant without website authorization sends no event',async t=>{const f=await fixture(t),before=f.r.call;f.r.call=async input=>input.operation==='state'?{deviceId:'A'.repeat(43),consent:{state:'granted',authorization:null,consentId:f.consentId}}:before(input);await f.r.store.record(f.row,true);assert.equal((await uploadOnce(f.r,{request:()=>assert.fail('no website agreement')})).state,'withheld');});

test('Claude Skill boolean results upload with countUnconfirmedCalls=false while unknown remains local',async t=>{
 const f=await fixture(t,'claude');const plugin={claudeSourceKey:claudeKey('owner/repo',null),pluginId:'frontend-design@claude-code-plugins',pluginName:'frontend-design',marketplace:'claude-code-plugins',root:'/fixture/frontend-design',mcpServers:[],skills:['frontend-design']};
 f.catalog.plugins=[{...f.catalog.plugins[0],...plugin}];assert.equal(f.catalog.settings.countUnconfirmedCalls,false);
 for(const success of [true,false,null]){
  const row=projectHook({hook_event_name:'PostToolUse',session_id:'fixture-r2-skill',tool_use_id:'fixture-skill-'+success,tool_name:'Skill',tool_input:{skill:'frontend-design:frontend-design'},tool_response:{success,commandName:'frontend-design:frontend-design'}},'claude',[plugin],Date.parse(f.row.occurredAt));
  await f.r.store.record(row,true);
 }
 await uploadOnce(f.r,{now:Date.parse('2026-10-16T00:00:00.000Z'),request:f.request});
 const uses=f.posted.filter(r=>r.action==='use'),installs=f.posted.filter(r=>r.action==='install');assert.equal(uses.length,2);assert.equal(installs.length,1);assert.deepEqual(uses.map(r=>r.success).sort(),[false,true]);assert(f.posted.every(r=>r.channel==='claude'&&r.feature==='skill:frontend-design'));
 const rows=await f.r.store.rows();assert.equal(rows.filter(r=>r.delivery?.state==='sent').length,2);assert.equal(rows.filter(r=>r.success===null&&!r.delivery).length,1);assert.equal(f.catalog.settings.countUnconfirmedCalls,false);
});

test('website unlink during an Agent POST clears the stopped generation and its in-flight marker',async t=>{
 const f=await fixture(t);await f.r.store.record(f.row,true);
 const call=f.r.call;
 f.r.call=async input=>{
  if(input.operation==='consent'){
   assert.equal(input.state,'withheld');f.setConsent('withheld');
   return {consent:{state:'withheld',consentId:f.consentId}};
  }
  return call(input);
 };
 const result=await uploadOnce(f.r,{now:Date.parse('2026-10-16T00:00:00Z'),request:async(o,p,i)=>{
  if(p==='/v2/usage/events')throw Object.assign(Error('USAGE_DEVICE_REVOKED'),{status:401});
  return f.request(o,p,i);
 }});
 assert.equal(result.code,'USAGE_DEVICE_REVOKED');assert.deepEqual(await f.r.store.rows(),[]);
 assert.equal(JSON.parse(await readFile(join(f.r.agentHome,'revoked.json'))).cleared,true);
 await assert.rejects(readFile(join(f.r.agentHome,'inflight')),e=>e.code==='ENOENT');
 assert.ok(!f.calls.includes('withdraw'));
});
