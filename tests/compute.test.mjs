import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,sign,verify} from 'node:crypto';
import {appendFile,mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {agentHome} from './fixtures/agent.mjs';
import {fixtureHost} from './fixtures/host.mjs';
import {MemoryGlobal,core} from './fixtures/helpers.mjs';
import {createUsageReporter} from '../lib/host/upload.js';
import {computeKey,splitComputeUsage} from '../lib/core/compute.js';
import {computeEventForTurn,computeSigningJSON} from '../lib/core/compute-event.js';
import {AgentStore} from '../lib/agent/store.mjs';
import {transcriptLocator,readComputeTurns} from '../lib/agent/transcript.mjs';
import {uploadOnce} from '../lib/agent/upload.mjs';

const dshDevice = 'If4x36FUomFia_hUBG_SJxt77UtqvkWqWId-9H-XIbk';
const sid = '10000000-0000-4000-8000-000000000001';
const tid = '20000000-0000-4000-8000-000000000002';
const time = '2026-12-03T00:00:00.000Z';
const clock = Date.parse(time);
const settings = {version:1,uploadIntervalMs:60000,catalogRefreshMs:1000,backfillWindowDays:30,countUnconfirmedCalls:false,computeMaxTokensPerEvent:10000};
const usage = {provider:'fixture',model:'fixture/model',calls:2,inputTokens:11,outputTokens:7,reasoningTokens:3,
  cacheReadTokens:9,cacheWriteTokens:8,cacheWrite5mTokens:5,cacheWrite1hTokens:3};

test('integer shares conserve every bucket and keep its subdivisions coherent',()=>{
  const result = splitComputeUsage(usage,['b','a','a','c']);
  assert.deepEqual(result.map(row=>row.hanaRef),['a','b','c']);
  for (const key of ['inputTokens','outputTokens','reasoningTokens','cacheReadTokens','cacheWriteTokens','cacheWrite5mTokens','cacheWrite1hTokens']) {
    assert.equal(result.reduce((sum,row)=>sum+row.compute[key],0),usage[key]);
  }
  for (const {compute} of result) {
    assert.equal(compute.cacheWrite5mTokens+compute.cacheWrite1hTokens,compute.cacheWriteTokens);
    assert.ok(compute.outputTokens>=compute.reasoningTokens);
  }
});

function profile(name) {
  const moduleName = name + '/tools', entryId = 'entry:' + name;
  return {
    entry:{id:entryId,options:{name:moduleName},parent:{tree:{ctx:{baseUrl:'file:///fixture/cordis.yml'}}}},
    bundle:{name,installed:true,availability:'profile',enabled:true,removable:true,rows:[{rowId:entryId,entryId,moduleName}]},
  };
}

test('DSH compute joins the executed registrations and persisted result sequences; pure chat remains local',async()=>{
  const profiles = [profile('aaa'),profile('bbb')];
  const h = await fixtureHost({consent:'granted',deviceId:dshDevice,loaderEntries:profiles.map(x=>x.entry),
    packageOf(moduleName){
      const name=moduleName.split('/')[0];
      return {name,version:'1.2.3',manifest:{name,version:'1.2.3'}};
    },
    pluginManager:{listBundles:async()=>profiles.map(x=>x.bundle)},
  });
  try {
    const {snapshotEvents} = h.s, data = h.input.events, emit = h.handlers.get('session/event');
    function append(type, payload, links) {
      const event = {type,seq:data.length,time:Date.now(),data:payload,...links};
      data.push(event);emit(h.s,event);
      return event;
    }
    function register(profile) {
      const service={register(spec){return spec;}};
      return h.handlers.get('internal/get')({fiber:{entry:profile.entry}},'tools',null,()=>service)
        .register({name:'fixture_tool',execute:async()=>({value:'private payload'})});
    }
    const [first,second] = profiles.map(register);
    const turn=1;
    append('turn/start',{turn});
    append('assistant/message',{turn,step:0,usage:{inputTokens:19,outputTokens:9,totalTokens:31,cacheReadTokens:3,cacheWriteTokens:0}});
    const call = append('tool/call',{turn,step:0,callId:'call-a',name:first.name,arguments:'NEVER_EXPORT_ARGS'});
    const call2 = append('tool/call',{turn,step:0,callId:'call-b',name:second.name});
    await first.execute({}, {name:first.name,callId:'call-a',agent:{session:h.s}});
    await second.execute({}, {name:second.name,callId:'call-b',agent:{session:h.s}});
    append('tool/result',{turn,step:0,message:{toolCallId:'call-a',isError:false,content:'NEVER_EXPORT_RESULT'}},{sourceEventSeqs:[call.seq]});
    append('tool/result',{turn,step:0,message:{toolCallId:'call-b',isError:false}},{sourceEventSeqs:[call2.seq]});
    const end = append('turn/end',{turn,reason:{kind:'completed'}});
    emit(h.s,end);
    await h.api.drain();
    const selected = h.api.events().events.filter(row=>row.action==='compute');
    assert.equal(selected.length,2);
    assert.deepEqual(selected.map(row=>row.tokens),[17,14]);
    assert.deepEqual(selected.map(row=>row.hanaRef),['aaa','bbb']);
    for (const row of selected) {
      const paired=h.api.events().events.find(item=>item.eventId===row.compute.useEventId);
      assert.equal(paired.action,'use');assert.equal(paired.hanaRef,row.hanaRef);
    }
    const next=2;
    append('turn/start',{turn:next});
    append('assistant/message',{turn:next,step:0,usage:{inputTokens:18,outputTokens:2,totalTokens:20}});
    append('turn/end',{turn:next,reason:{kind:'completed'}});
    await h.api.drain();
    assert.equal(h.api.events().events.filter(row=>row.action==='compute').length,2);
    const panel = h.api.panel();
    assert.equal(panel.events.filter(row=>row.action==='compute'&&row.tokens>0).length,2);
    assert.doesNotMatch(JSON.stringify(panel),/NEVER_EXPORT|fixture-session/);
    assert.equal(snapshotEvents().at(-1).data.turn,next);
  } finally {await h.close();}
});

test('DSH reporter uses v1 use before v2 compute, checks the public cap, and keeps v1 bytes',async()=>{
  const {privateKey,publicKey} = generateKeyPairSync('ed25519');
  const state = new MemoryGlobal({schemaVersion:1,events:[],withdrawal:null,inventory:{last:null}});
  const store = new core.EventStore(state,50,()=>clock);
  const paths=[];
  const link={get:()=>({getConsent:()=> 'granted',getDeviceId:()=>dshDevice,getServerOrigin:()=> 'http://127.0.0.1:33333',
    signRequest:async()=>({})})};
  // Production CoreLink keeps the same admitted proxy instance across calls.
  const service=link.get();link.get=()=>service;
  const use={deviceId:dshDevice,hanaRef:'aaa',eventId:core.eventIdForSeat(dshDevice,'aaa','fixture'),nonce:'nFixture',occurredAt:time};
  const computed = computeEventForTurn({...use,channel:'dsh'},computeKey('dsh',sid,tid),time,usage);
  const persist = (value,action) => {
    const local=core.createUsageEvent({...value,action,signature:null,source:'session-log',sourcePlugin:'aaa',evidenceRef:null});
    local.signature=sign(null,Buffer.from(core.signingJSON(local)),privateKey).toString('base64url');
    return local;
  };
  const {compute,eventId,nonce} = computed;
  await store.putBatch([persist(use,'use'),persist({...use,eventId,nonce,compute,tokens:35},'compute')]);
  const reporter=createUsageReporter({store,link,uploadIntervalMs:60000,uploadBatchSize:100,now:()=>clock,
    fetchImpl:async(url,request)=>{
      if (request.method==='GET') return Response.json(settings);
      const [wire] = JSON.parse(request.body);
      paths.push(url.pathname);
      assert.ok(verify(null,Buffer.from(wire.action==='compute'?computeSigningJSON(wire):core.signingJSON(wire)),publicKey,Buffer.from(wire.signature,'base64url')));
      if (wire.action==='use') assert.deepEqual(Object.keys(wire),['deviceId','hanaRef','action','occurredAt','eventId','nonce','signature']);
      else {
        assert.equal(wire.channel,'dsh');assert.equal(wire.compute.useEventId,use.eventId);
        assert.match(wire.nonce,/^n[A-Za-z0-9_-]+$/);
        assert.equal(Object.hasOwn(wire,'tokens'),false);
      }
      return Response.json({accepted:1,duplicates:0,rejected:[],durability:'committed'});
    },
  });
  assert.equal(await reporter.runOnce(),'uploaded');
  assert.equal(await reporter.runOnce(),'uploaded');
  assert.deepEqual(paths,['/v1/usage/events','/v2/usage/events']);
});

const journal = rows => rows.map(row=>JSON.stringify(row)+'\n').join('');
const at = seconds => new Date(clock+seconds*1000).toISOString();
function claudeLine({type='assistant',uuid,seconds,blocks,requestId,counts,toolResult=false}) {
  return {type,uuid,requestId,sessionId:sid,timestamp:at(seconds),
    ...(toolResult?{sourceToolAssistantUUID:'assistant'}:{}),
    message:{id:uuid==='copy'?'first':uuid,model:'claude-fixture',content:blocks,usage:counts}};
}
test('Claude counts by message/request pair and waits for the trailing durable answer',async t=>{
  const home=await agentHome(t,'compute-claude-'),project=join(home,'projects','synthetic-project');
  await mkdir(project,{recursive:true});
  const path=join(project,sid+'.jsonl'),locator=transcriptLocator({session_id:sid,transcript_path:path},'claude');
  const calls = new Map([[computeKey('claude',sid,'tool-one'),{occurredAt:at(3)}]]);
  const usage={input_tokens:11,output_tokens:3,cache_read_input_tokens:15,cache_creation_input_tokens:8,
    cache_creation:{ephemeral_5m_input_tokens:5,ephemeral_1h_input_tokens:3}};
  const final = claudeLine({uuid:'final',seconds:4,requestId:'req-second',counts:usage,blocks:[{type:'text',text:'PRIVATE_FINAL'}]});
  await writeFile(path,journal([
    claudeLine({type:'user',uuid:'prompt-one',seconds:0,blocks:'PRIVATE_PROMPT'}),
    claudeLine({uuid:'first',seconds:1,requestId:'req-first',counts:usage,blocks:[{type:'tool_use',id:'tool-one',input:'PRIVATE_INPUT'}]}),
    claudeLine({uuid:'copy',seconds:1,requestId:'req-first',counts:{...usage,output_tokens:1},blocks:[{type:'tool_use',id:'tool-one'}]}),
    claudeLine({type:'user',uuid:'result',seconds:3,toolResult:true,blocks:[{type:'tool_result',content:'PRIVATE_RESULT'}]}),
  ])+JSON.stringify(final));
  assert.deepEqual(await readComputeTurns(home,'claude',locator,calls,at(5)),[]);
  await appendFile(path,'\n');
  const [turn]=await readComputeTurns(home,'claude',locator,calls,at(5));
  assert.equal(turn.compute.calls,2);
  assert.equal(turn.compute.outputTokens,6);
  assert.equal(turn.compute.cacheWrite5mTokens,10);
  assert.equal(turn.compute.cacheWrite1hTokens,6);
  assert.doesNotMatch(JSON.stringify(turn),/PRIVATE|prompt-one|req-second|tool-one/);
  const outside=join(home,sid+'.jsonl');
  await writeFile(outside,await readFile(path));
  assert.deepEqual(await readComputeTurns(home,'claude',{...locator,path:outside},calls,at(5)),[]);
});

const codexEntry = (type,payload,seconds) => ({type,payload,timestamp:at(seconds)});
test('Codex sender locates rollout without a path, subtracts cached input, signs and pairs compute exactly once',async t=>{
  const agent=await agentHome(t,'compute-codex-agent-'),home=await agentHome(t,'compute-codex-home-');
  const rollout=join(home,'sessions','2026','12','03');
  await mkdir(rollout,{recursive:true});
  const locator=transcriptLocator({session_id:sid,turn_id:tid},'codex');
  const tokens={input_tokens:20,cached_input_tokens:13,output_tokens:9,reasoning_output_tokens:5,total_tokens:29};
  const count={type:'token_count',info:{last_token_usage:tokens,total_token_usage:tokens}};
  await writeFile(join(rollout,'rollout-2026-12-03T00-00-00-'+sid+'.jsonl'),journal([
    codexEntry('session_meta',{id:sid,model_provider:'openai'},0),
    codexEntry('turn_context',{turn_id:tid,model:'fixture-model'},1),
    codexEntry('event_msg',count,2),codexEntry('event_msg',count,3),
    codexEntry('event_msg',{type:'token_count',info:null},3),
    codexEntry('response_item',{type:'message',content:'PRIVATE_MESSAGE'},3),
    codexEntry('event_msg',{type:'task_complete',turn_id:tid},4),
  ]));
  const store = new AgentStore(agent);
  const row={factId:'a'.repeat(64),channel:'codex',pluginId:'example@market',feature:'mcp:probe',disposition:'attributed',success:true,occurredAt:at(2)};
  await store.observe(row,row,true,{transcript:locator});
  const keys=generateKeyPairSync('ed25519'),deviceId=createHash('sha256').update(keys.publicKey.export({format:'der',type:'spki'}).subarray(-32)).digest('base64url');
  const consentId='11111111-1111-4111-8111-111111111111';
  let consent='granted';
  const runtime={host:{channel:'codex',home},agentHome:agent,config:{serverOrigin:'http://127.0.0.1:33333'},store,
    async call(input){
      if(input.operation==='state')return {deviceId,consent:{state:consent,authorization:'website',consentId}};
      if(input.operation==='sign')return {signature:sign(null,Buffer.from(input.bytes,'base64'),keys.privateKey).toString('base64url')};
      return {};
    }};
  const catalog={schemaVersion:1,eventProtocol:'hm-agent-v1',generatedAt:time,settings,
    plugins:[{channel:'codex',hanaRef:'aaa',pluginId:'example@market',pluginName:'example',marketplace:'market',githubRepo:'test/example',mcpServers:['fixture'],skills:[]}]};
  const posted=[];
  const request=async(_origin,path,init)=>{
    if(path==='/v1/registry/agent-catalog') return catalog;
    if(path==='/v1/usage/settings')return settings;
    assert.equal(path,'/v2/usage/events');const [wire]=JSON.parse(init.body);posted.push(wire);
    if(wire.action==='compute')assert.ok(verify(null,Buffer.from(computeSigningJSON(wire)),keys.publicKey,Buffer.from(wire.signature,'base64url')));
    return {accepted:1,duplicates:0,rejected:[],durability:'committed'};
  };
  consent='withheld';
  assert.equal((await uploadOnce(runtime,{now:clock+6000,request})).state,'withheld');
  assert.equal(posted.length,0);
  consent='granted';
  for(let i=0;i<2;i++) await uploadOnce(runtime,{now:clock+6000,request});
  assert.deepEqual(posted.map(wire=>wire.action),['use','install','compute']);
  const [use,,event]=posted;
  assert.equal(event.compute.useEventId,use.eventId);
  assert.equal(event.compute.inputTokens.value,7);
  assert.equal(event.compute.outputTokens.value,9);
  assert.equal(event.compute.reasoningTokens.value,5);
  assert.equal(event.compute.cacheWriteTokens.state,'unavailable');
  assert.equal(event.compute.calls.value,1);
  assert.match(event.nonce,new RegExp('^g'+consentId+'\\.'));
  assert.doesNotMatch(JSON.stringify(event),/PRIVATE|rollout|10000000-0000-4000-8000-000000000001/);
  await store.withdraw();
  assert.deepEqual(await store.computeRows(),[]);
  assert.deepEqual(await store.rows(),[]);
});
