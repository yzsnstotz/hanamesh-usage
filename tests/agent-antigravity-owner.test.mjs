import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {agentHome} from './fixtures/agent.mjs';
import {installedPlugins} from '../lib/agent/inventory.mjs';
import {projectHook} from '../lib/agent/project.mjs';
import {projectPreparation} from '../lib/agent/preparation.mjs';
import {AgentStore} from '../lib/agent/store.mjs';
import {status} from '../lib/agent/status.mjs';
import {uploadOnce} from '../lib/agent/upload.mjs';

const channel='antigravity', pluginId='target@antigravity';
const card=(hanaRef,githubRepo)=>({channel,pluginId,pluginName:'target',marketplace:channel,hanaRef,githubRepo,mcpServers:['echo'],skills:[]});
const a=card('first','Vendor-A/claude'), b=card('second','vendor-b/target');
const catalog=(...plugins)=>({schemaVersion:1,eventProtocol:'hm-agent-v1',generatedAt:new Date().toISOString(),plugins,
  settings:{backfillWindowDays:30,countUnconfirmedCalls:false,uploadIntervalMs:60000,catalogRefreshMs:60000}});
async function fixture(t) {
  const home=await agentHome(t,'agy-owner-'), root=join(home,'config/plugins/target');
  await mkdir(root,{recursive:true});
  await writeFile(join(root,'mcp_config.json'),JSON.stringify({mcpServers:{echo:{}}}));
  const store=new AgentStore(home);
  const install=async(repository,dir='.')=>{
    await mkdir(join(root,dir),{recursive:true});
    await writeFile(join(root,dir,'plugin.json'),JSON.stringify({name:'target',repository}));
    return installedPlugins(channel,home);
  };
  const call=(plugins,id,event='PostToolUse')=>projectHook({hook_event_name:event,tool_name:'mcp_target_echo_ping',
    session_id:'fixture',tool_call_id:id,tool_response:{completed:true,failed:false}},channel,plugins);
  return {home,store,install,call};
}

test('same GitHub owner across repositories and versions counts once, different owners stay distinct after reinstall',async t=>{
  const {store,install,call}=await fixture(t);
  const first=await install('https://github.com/VENDOR-A/agy.git#PRIVATE_REF');
  const same=await install({type:'git',url:'git+https://github.com/vendor-a/other/tree/main'});
  const second=await install('git@github.com:Vendor-B/target.git');
  assert.equal(call([...first,...same],'one').disposition,'attributed');
  assert.equal(call([...first,...second],'both').disposition,'ambiguous');
  const old=call(first,'one','PreToolUse');
  await store.record(old,true);
  assert.equal(await store.record(call(second,'one'),true),'duplicate');
  assert.equal(await store.record(call(same,'one'),true),'promoted');
  const prepared=projectPreparation({factId:'f'.repeat(64),channel,occurredAt:new Date().toISOString(),event:'PostToolUse',
    toolName:'call_mcp_tool',success:true,mcpServer:'target_echo',mcpTool:'ping'},second);
  await store.record(prepared,true);
  assert.deepEqual(new Map((await store.eligible(catalog(b,a))).map(r=>[r.factId,r.hanaRef])),
    new Map([[old.factId,'first'],[prepared.factId,'second']]));
  assert.doesNotMatch(JSON.stringify(await store.rows()),/PRIVATE_REF|github\.com|vendor-[ab]/i);
});

test('a conflicting Antigravity manifest wins over root and Claude, stays unlisted and cannot upload',async t=>{
  const {home,store,install,call}=await fixture(t);
  await install('https://github.com/vendor-a/test','.claude-plugin');
  await install('https://github.com/vendor-a/test');
  await store.record(call(await install('https://github.com/vendor-b/test','.antigravity-plugin'),'other'),true);
  const r={agentHome:home,store,host:{channel,home},config:{serverOrigin:'http://127.0.0.1'},
    async call({operation}){
      assert.ok(['state','syncOnboarding'].includes(operation),operation);
      return {consent:{state:'granted',authorization:'website'}};
    }};
  await uploadOnce(r,{request:async (_origin,path)=>{
    assert.equal(path,'/v1/registry/agent-catalog');
    return catalog(a);
  }});
  const report=await status(r);
  assert.equal(report.counts.unlisted,1);
  assert.equal(report.records[0].listed,false);
  assert.deepEqual((await store.pending(catalog(b))).map(r=>r.hanaRef),['second']);
});

test('missing or non-GitHub repository retains the old unique mapping, never guesses between cards',async t=>{
  const {home,store,install,call}=await fixture(t);
  await store.record(call(await installedPlugins(channel,home),'legacy'),true);
  for(const [i,repository] of [undefined,'https://github.com.example.org/vendor-b/repo','https://example.org/github.com/vendor-b/test',{}].entries())
    await store.record(call(await install(repository),String(i)),true);
  assert.deepEqual((await store.eligible(catalog(a))).map(r=>r.hanaRef),Array(5).fill('first'));
  assert.deepEqual(await store.eligible(catalog(a,b)),[]);
});

test('Claude-compatible agy installations also identify the owner from the installed manifest',async t=>{
  const {store,install,call}=await fixture(t);
  await store.record(call(await install('github:vendor-b/other','.claude-plugin'),'compat'),true);
  assert.deepEqual((await store.eligible(catalog(a,b))).map(r=>r.hanaRef),['second']);
});

test('a result can supply a missing owner before signing, but cannot clear an existing one',async t=>{
  const {home,store,call,install}=await fixture(t);
  const missing=await installedPlugins(channel,home), known=await install('vendor-b/test');
  for(const [id,pre,post] of [['one',missing,known],['two',known,missing]]) {
    await store.record(call(pre,id,'PreToolUse'),true);
    assert.equal(await store.record(call(post,id),true),'promoted');
  }
  assert.deepEqual(await store.pending(catalog(a)),[]);
  assert.deepEqual((await store.pending(catalog(a,b))).map(r=>r.hanaRef),['second','second']);
  assert.deepEqual(await store.pending(catalog(b,card('ambiguous','vendor-b/other'))),[]);
});
