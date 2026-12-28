/** An upload without a receipt is sent again with the same bytes, at a bounded pace, and the website counts it once. */
import {agentHome} from './fixtures/agent.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {readdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {AgentStore} from '../lib/agent/store.mjs';
import {requestJSON} from '../lib/agent/runtime.mjs';
import {uploadOnce} from '../lib/agent/upload.mjs';
import {ACCOUNT_GRACE,ACCOUNT_REFUSALS,RESENDS_PER_ROUND} from '../lib/agent/resend.mjs';

const MINUTE=60_000,HOUR=60*MINUTE,now=Date.parse('2026-12-28T00:00:00.000Z');
const consentId='11111111-1111-4111-8111-111111111111',deviceId='D'.repeat(43);
const fact=(n,extra={})=>({factId:n.toString(16).padStart(64,'0'),channel:'claude',pluginId:'target@market',feature:'mcp:echo',success:true,occurredAt:new Date(now-HOUR+n*1000).toISOString(),disposition:'attributed',...extra});
const committed=(facts={})=>({accepted:1,duplicates:0,rejected:[],durability:'committed',...facts});

/** A website double that keeps receipts the way server-usage does. `answer` may refuse, hide or damage a reply. */
async function website(t){
 const receipts=new Map(),bodies=[],site={receipts,bodies,credited:0,answer:null,hanaRef:'hana-one',url:null};
 const server=createServer(async(request,response)=>{
  const send=(status,value,headers={})=>{response.writeHead(status,{'content-type':'application/json',...headers});response.end(typeof value==='string'?value:JSON.stringify(value));};
  if(request.url==='/v1/registry/agent-catalog')return send(200,{schemaVersion:1,eventProtocol:'hm-agent-v1',generatedAt:new Date(now).toISOString(),settings:{uploadIntervalMs:60000,catalogRefreshMs:1,backfillWindowDays:30,countUnconfirmedCalls:false},
   plugins:[{hanaRef:site.hanaRef,githubRepo:'owner/repo',channel:'claude',pluginName:'target',marketplace:'market',pluginId:'target@market',mcpServers:['echo'],skills:[]}]});
  if(request.url==='/v1/usage/settings')return send(200,{computeMaxTokensPerEvent:1000});
  let body='';for await(const chunk of request)body+=chunk;
  const [wire]=JSON.parse(body);bodies.push(body);
  const commit=()=>{const before=receipts.get(wire.eventId);if(before===undefined){receipts.set(wire.eventId,body);site.credited++;return committed();}
   return before===body?committed({accepted:0,duplicates:1}):committed({accepted:0,rejected:[{eventId:wire.eventId,code:'USAGE_EVENT_CONFLICT'}]});};
  return site.answer?site.answer({wire,commit,send,request,response}):send(200,commit());
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>{server.closeAllConnections();server.close();});
 site.url=`http://127.0.0.1:${server.address().port}`;return site;
}
const refuse=(status,code,{headers={},...facts}={})=>({send})=>send(status,{error:{code,...facts}},headers);
function agent(home,url,facts={}){
 return {agentHome:home,host:{channel:'claude',home:join(home,'claude')},config:{serverOrigin:url,websiteOrigin:'http://127.0.0.1:1',requestTimeoutMs:300},store:new AgentStore(home),
  async call({operation}){if(operation==='state')return {deviceId,consent:{state:'granted',authorization:'website',consentId,changedAt:new Date(now-2*HOUR).toISOString()}};
   return operation==='sign'?{signature:'S'.repeat(86)}:{};},...facts};
}
async function setup(t,count=1){
 const home=await agentHome(t,'hm-resend-'),site=await website(t),r=agent(home,site.url);
 for(let n=1;n<=count;n++)await r.store.record(fact(n),true);
 const round=(at,random=()=>0)=>uploadOnce(r,{now:at,random}).then(value=>value,error=>error);
 const state=async()=>(await r.store.rows()).map(row=>row.delivery?.state??null);
 return {home,site,r,round,state};
}
const uses=site=>site.bodies.filter(body=>JSON.parse(body)[0].action==='use');

for(const [name,answer,early] of [
 ['429 with Retry-After',refuse(429,'USAGE_RATE_LIMITED',{headers:{'retry-after':'600'}}),9*MINUTE],
 ['502 page',({send})=>send(502,'<html>bad gateway</html>'),MINUTE/2],['503',refuse(503,'USAGE_IDENTITY_UNAVAILABLE'),MINUTE/2],['530 page',({send})=>send(530,'error code: 1033'),MINUTE/2],
 ['503 that may have been stored',({commit,send})=>{commit();send(503,{error:{code:'USAGE_STORAGE_UNAVAILABLE',durability:'unconfirmed'}});},MINUTE/2],
 ['stored, then the line dropped',({commit,response})=>{commit();response.destroy();},MINUTE/2],['stored, then no answer in time',({commit})=>{commit();},MINUTE/2],
 ['stored, then an unreadable answer',({commit,send})=>{commit();send(200,'<html>');},MINUTE/2],['stored, then a malformed receipt',({commit,send})=>{commit();send(200,committed({duplicates:1}));},MINUTE/2],
])test(`${name}: the record waits, then the same bytes are counted once`,async t=>{
 const f=await setup(t);f.site.answer=answer;assert.ok(await f.round(now) instanceof Error);assert.deepEqual(await f.state(),['unconfirmed']);
 const sent=f.site.bodies.length;assert.equal((await f.round(now+early)).state,'waiting');assert.equal(f.site.bodies.length,sent,'nothing is sent while waiting');
 f.site.answer=null;await f.round(now+20*MINUTE);
 const [first,second]=uses(f.site);assert.equal(first,second);assert.ok(['sent','duplicate'].includes((await f.state())[0]));
 assert.equal(f.site.credited,2,'one use and one install');assert.deepEqual(await readdir(join(f.home,'inflight')),[]);assert.ok(!(await readdir(f.home)).includes('upload-pause.json'));
 await f.round(now+3*HOUR);assert.equal(uses(f.site).length,2);
});

test('install and compute records follow the same rule',async t=>{
 const f=await setup(t);await f.round(now);const [install]=(await readdir(join(f.home,'installs')));
 const path=join(f.home,'installs',install),wire=JSON.parse(f.site.bodies.find(body=>JSON.parse(body)[0].action==='install'))[0];
 await writeFile(path,JSON.stringify({eventId:wire.eventId,wire,delivery:{state:'unconfirmed',code:'UPLOAD_ATTEMPT_UNCONFIRMED'}}));
 const compute={...wire,action:'compute',eventId:'22222222-2222-4222-8222-222222222222',compute:Object.fromEntries(['inputTokens','cacheWriteTokens','cacheReadTokens','outputTokens','reasoningTokens'].map(key=>[key,{state:'reported',value:1}]))};
 await f.r.store.freezeCompute('c'.repeat(64),wire.occurredAt,[compute]);await f.r.store.markCompute('c'.repeat(64),compute.eventId,{state:'unconfirmed',code:'UPLOAD_ATTEMPT_UNCONFIRMED'});
 await f.round(now+MINUTE,()=>0.5);assert.equal(JSON.parse(await readFile(path,'utf8')).delivery.retry.nextAt,now+16*MINUTE);
 const before=f.site.bodies.length;await f.round(now+17*MINUTE);
 assert.equal(JSON.parse(f.site.bodies[before])[0].eventId,wire.eventId);assert.equal(JSON.parse(await readFile(path,'utf8')).delivery.state,'duplicate');
 const resent=f.site.bodies.slice(before).map(body=>JSON.parse(body)[0]).find(row=>row.action==='compute');assert.deepEqual(resent,compute);
 assert.equal((await f.r.store.computeRows())[0].events[0].delivery.state,'sent');
});

test('answers about the record itself end it at once; the next record still goes',async t=>{
 for(const [status,code] of [[401,'USAGE_SIGNATURE_INVALID'],[401,'USAGE_DEVICE_REVOKED'],[400,'USAGE_INPUT_INVALID'],[409,'USAGE_CONSENT_WITHDRAWN'],[422,'USAGE_EVENT_HOST_REJECTED']]){
  const f=await setup(t,2);f.site.answer=refuse(status,code);await f.round(now);assert.deepEqual(await f.state(),['rejected',null],code);
  f.site.answer=null;await f.round(now+MINUTE);assert.deepEqual(await f.state(),['rejected','sent']);
  const sent=uses(f.site).length;await f.round(now+5*HOUR);assert.equal(uses(f.site).length,sent);
 }
});
test('a sign-in refusal is asked for a day and then no more, and recovers if it was temporary',async t=>{
 const f=await setup(t);f.site.answer=refuse(401,'USAGE_AUTH_REQUIRED');
 for(let at=now;at<now+ACCOUNT_GRACE;at+=HOUR)await f.round(at);assert.ok(uses(f.site).length>ACCOUNT_REFUSALS);assert.deepEqual(await f.state(),['unconfirmed'],'not within the first day');
 for(let at=now+ACCOUNT_GRACE;at<now+3*ACCOUNT_GRACE;at+=HOUR)await f.round(at);assert.deepEqual(await f.state(),['rejected']);assert.ok(uses(f.site).length<=30);
 const g=await setup(t);g.site.answer=refuse(401,'USAGE_AUTH_REQUIRED');await g.round(now);await g.round(now+30*HOUR);assert.deepEqual(await g.state(),['unconfirmed'],'a day alone is not enough');
 g.site.answer=null;await g.round(now+32*HOUR);assert.deepEqual(await g.state(),['sent']);
});
test('refusals are counted apart from outages: one of them after a long outage ends nothing',async t=>{
 for(const outage of [({response})=>response.destroy(),({send})=>send(530,'error code: 1033')])for(const answer of [refuse(401,'USAGE_AUTH_REQUIRED'),({send})=>send(403,'<html>')]){
  const f=await setup(t);f.site.answer=outage;for(let i=0;i<30;i++)await f.round(now+i*HOUR);
  f.site.answer=answer;await f.round(now+31*HOUR);assert.deepEqual(await f.state(),['unconfirmed']);f.site.answer=null;await f.round(now+33*HOUR);assert.deepEqual(await f.state(),['sent']);
 }
});
test('a long outage is asked less and less often, and every record survives it',async t=>{
 const f=await setup(t,3);f.site.answer=refuse(503,'USAGE_STORAGE_UNAVAILABLE');
 for(let at=now;at<now+6*HOUR;at+=MINUTE)await f.round(at);
 assert.ok(f.site.bodies.length<=30,`${f.site.bodies.length} requests in 6 hours`);
 f.site.answer=null;for(let at=now+6*HOUR;at<now+9*HOUR;at+=MINUTE)await f.round(at);
 assert.deepEqual(await f.state(),['sent','sent','sent']);assert.equal(f.site.credited,4);
});
test('a website that is busy or down for three days loses nothing, however many attempts that takes',async t=>{
 for(const [status,code] of [[429,'USAGE_RATE_LIMITED'],[503,'USAGE_STORAGE_UNAVAILABLE']]){
  const f=await setup(t);f.site.answer=refuse(status,code);for(let at=now;at<now+3*ACCOUNT_GRACE;at+=HOUR)await f.round(at);
  assert.ok(uses(f.site).length>ACCOUNT_REFUSALS);assert.deepEqual(await f.state(),['unconfirmed']);f.site.answer=null;await f.round(now+3*ACCOUNT_GRACE+2*HOUR);assert.deepEqual(await f.state(),['sent']);
 }
});
test('one record the website can never take does not hold up the others',async t=>{
 const f=await setup(t,4),bad=fact(1).occurredAt;
 f.site.answer=({wire,commit,send})=>wire.occurredAt===bad&&wire.action==='use'?send(503,{error:{code:'USAGE_EVENT_HOOK_FAILED'}}):send(200,commit());
 for(let at=now;at<now+HOUR;at+=MINUTE)await f.round(at);assert.deepEqual(await f.state(),['unconfirmed','sent','sent','sent']);
});

test('records left by an earlier version go again slowly and spread out; new ones go first',async t=>{
 const f=await setup(t,40);f.site.answer=({commit})=>{commit();}; // Stored, never answered: how 0.4.x records got stuck.
 for(const row of await f.r.store.rows()){f.r.config.requestTimeoutMs=30;await uploadOnce(f.r,{now,random:()=>0}).catch(()=>{});
  await writeFile(join(f.home,'upload-pause.json'),'null');void row;}
 f.r.config.requestTimeoutMs=2000;
 for(const row of await f.r.store.rows())await f.r.store.mark(row.factId,{state:'unconfirmed',code:'UPLOAD_ATTEMPT_UNCONFIRMED'});
 f.site.answer=null;const credited=f.site.credited;f.site.bodies.length=0;
 await f.r.store.record(fact(99),true);let seed=7;const random=()=>(seed=(seed*16807)%2147483647)/2147483647,perRound=[];
 for(let at=now+MINUTE;at<now+HOUR;at+=MINUTE){const before=f.site.bodies.length;await f.round(at,random);perRound.push(f.site.bodies.length-before);}
 assert.equal(JSON.parse(f.site.bodies[0])[0].occurredAt,fact(99).occurredAt);assert.ok(perRound[0]<=3,`first round sent ${perRound[0]}`);
 assert.ok(Math.max(...perRound)<=RESENDS_PER_ROUND);assert.ok((await f.state()).every(state=>['sent','duplicate'].includes(state)));
 assert.equal(uses(f.site).length,41);assert.ok(f.site.credited-credited<=2,'only the new use and an install not stored before');
});
test('when many are due at the same moment, a round sends the new ones and at most ten of those',async t=>{
 const f=await setup(t,25);await f.round(now);for(const row of await f.r.store.rows())await f.r.store.mark(row.factId,{state:'unconfirmed',code:'UPLOAD_ATTEMPT_UNCONFIRMED',retry:{attempts:1,nextAt:now}});
 await f.r.store.record(fact(99),true);await f.r.store.record(fact(98),true);f.site.bodies.length=0;
 const sizes=[];for(let i=1;i<=4;i++){const before=f.site.bodies.length;await f.round(now+i*MINUTE);sizes.push(f.site.bodies.length-before);}
 assert.deepEqual(sizes,[2+RESENDS_PER_ROUND,RESENDS_PER_ROUND,5,0]);assert.equal(f.site.credited,28);
 assert.deepEqual(f.site.bodies.slice(0,2).map(body=>JSON.parse(body)[0].occurredAt),[fact(98).occurredAt,fact(99).occurredAt],'new records first');
});
test('a record signed for another consent or another owner stays, unsent, and blocks nothing',async t=>{
 const f=await setup(t,2),[a]=await f.r.store.rows(),stuck={state:'unconfirmed',code:'UPLOAD_ATTEMPT_UNCONFIRMED'};
 const wire=(extra={})=>({deviceId,hanaRef:'hana-one',action:'use',occurredAt:a.occurredAt,eventId:'33333333-3333-4333-8333-333333333333',nonce:`g${consentId}.n`,channel:'claude',feature:'mcp:echo',success:true,signature:'S',...extra});
 for(const extra of [{hanaRef:'hana-two'},{nonce:'g44444444-4444-4444-8444-444444444444.n'},{deviceId:'E'.repeat(43)}]){
  await writeFile(join(f.home,'events',a.factId+'.json'),JSON.stringify({...a,wire:wire(extra),delivery:stuck}));
  await f.round(now+MINUTE);await f.round(now+2*HOUR);
  assert.deepEqual(await f.state(),['unconfirmed','sent']);assert.ok(!f.site.bodies.some(body=>JSON.parse(body)[0].eventId===wire().eventId));
 }
});
test('past the backfill window nothing is sent again',async t=>{
 const f=await setup(t);f.site.answer=refuse(503,'USAGE_STORAGE_UNAVAILABLE');await f.round(now);f.site.answer=null;const sent=f.site.bodies.length;
 await f.round(now+31*24*HOUR);assert.equal(f.site.bodies.length,sent);assert.deepEqual(await f.state(),[]);
});

test('killed after the website stored the record and before the answer: the next start sends it again, counted once',async t=>{
 const f=await setup(t);let arrived;const stored=new Promise(resolve=>{arrived=resolve;});f.site.answer=({commit})=>{commit();arrived();};
 const lib=fileURLToPath(new URL('../lib/agent/',import.meta.url));
 const child=spawn(process.execPath,['--input-type=module','-e',`import {join} from 'node:path';import {uploadOnce} from ${JSON.stringify('file://'+lib+'upload.mjs')};import {AgentStore} from ${JSON.stringify('file://'+lib+'store.mjs')};
const agent=${agent.toString()};const now=${now},HOUR=${HOUR},deviceId=${JSON.stringify(deviceId)},consentId=${JSON.stringify(consentId)};
const r=agent(${JSON.stringify(f.home)},${JSON.stringify(f.site.url)});r.config.requestTimeoutMs=60000;await uploadOnce(r,{now});`],{stdio:'ignore'});
 const closed=once(child,'close');await Promise.race([stored,closed.then(()=>assert.fail('the sender ended before the website stored anything'))]);child.kill('SIGKILL');await closed;assert.deepEqual(await f.state(),['unconfirmed']);
 f.site.answer=null;await f.round(now+5*MINUTE);assert.deepEqual(await f.state(),['duplicate']);assert.equal(f.site.credited,2);
});

test('requestJSON reports what the website said about waiting',async t=>{
 const site=await website(t),post=()=>requestJSON(site.url,'/v2/usage/events',{method:'POST',body:'[{}]'}).catch(error=>error);
 const facts=async answer=>{site.answer=answer;const {message,status,readable,retryAfterMs,durability}=await post();return {message,status,readable,retryAfterMs,durability};};
 assert.deepEqual(await facts(refuse(429,'USAGE_RATE_LIMITED',{headers:{'retry-after':'42'}})),{message:'USAGE_RATE_LIMITED',status:429,readable:true,retryAfterMs:42000,durability:undefined});
 assert.deepEqual(await facts(({send})=>send(530,'x')),{message:'AGENT_HTTP_530_UNREADABLE',status:530,readable:false,retryAfterMs:null,durability:undefined});
 const date=await facts(refuse(503,'X',{headers:{'retry-after':new Date(Date.now()+90_000).toUTCString()}}));assert.ok(date.retryAfterMs>80_000&&date.retryAfterMs<=90_000);
});
