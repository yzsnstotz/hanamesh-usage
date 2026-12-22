import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,rm,symlink,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {agentHome} from './fixtures/agent.mjs';
import {installedPlugins} from '../lib/agent/inventory.mjs';
import {projectHook} from '../lib/agent/project.mjs';
import {projectPreparation} from '../lib/agent/preparation.mjs';
import {AgentStore} from '../lib/agent/store.mjs';
import {status} from '../lib/agent/status.mjs';
import {uploadOnce} from '../lib/agent/upload.mjs';
import {githubOwnerKey} from '../lib/agent/catalog.mjs';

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

// `agy plugin install` (1.5.31) keeps .claude-plugin/plugin.json and generates a root plugin.json with only these fields.
const generated={description:'Fixture',name:'target',version:'1.0.0'};
const compatible={...generated,repository:'https://github.com/vendor-b/skills'};
async function owner(t,manifests,prepare) {
  const home=await agentHome(t,'agy-manifests-'), root=join(home,'config/plugins/target');
  for(const [path,value] of Object.entries({'plugin.json':generated,'.claude-plugin/plugin.json':compatible,...manifests})) {
    if(value===undefined)continue;
    await mkdir(dirname(join(root,path)),{recursive:true});
    await writeFile(join(root,path),typeof value==='string'?value:JSON.stringify(value));
  }
  await prepare?.(root,home);
  const [plugin]=await installedPlugins(channel,home);
  assert.equal(plugin.pluginId,pluginId);
  return plugin.githubOwnerKey;
}

test('the root manifest agy generates without a repository does not hide the publisher in the Claude manifest',async t=>{
  const {store,home,install,call}=await fixture(t);
  await install('https://github.com/vendor-b/skills','.claude-plugin');
  await writeFile(join(home,'config/plugins/target/plugin.json'),JSON.stringify(generated));
  await store.record(call(await installedPlugins(channel,home),'generated'),true);
  assert.deepEqual(await store.eligible(catalog(a)),[]);
  assert.deepEqual((await store.eligible(catalog(a,b))).map(r=>r.hanaRef),['second']);
  assert.equal(await owner(t,{'.antigravity-plugin/plugin.json':generated}),githubOwnerKey('vendor-b'));
});

test('a repository declared by a higher manifest is never replaced by a lower one',async t=>{
  assert.equal(await owner(t,{'plugin.json':{...generated,repository:'https://github.com/vendor-a/agy'}}),githubOwnerKey('vendor-a'));
  for(const repository of ['https://gitlab.com/vendor-a/agy','https://github.com.example.org/vendor-a/agy','',null,{},{type:'git'}]) {
    assert.equal(await owner(t,{'plugin.json':{...generated,repository}}),undefined,JSON.stringify(repository));
    assert.equal(await owner(t,{'.antigravity-plugin/plugin.json':{...generated,repository}}),undefined,JSON.stringify(repository));
  }
});

test('no declared repository, or an unreadable higher manifest, leaves the owner unknown',async t=>{
  assert.equal(await owner(t,{'.claude-plugin/plugin.json':generated}),undefined);
  for(const broken of ['{','null','[]','"text"'])assert.equal(await owner(t,{'plugin.json':broken}),undefined,broken);
  assert.equal(await owner(t,{'plugin.json':undefined},root=>mkdir(join(root,'plugin.json'))),undefined);
});

test('manifest symlinks are not followed or skipped to reach another publisher',{skip:process.platform==='win32'},async t=>{
  const link=path=>async(root,home)=>{
    const outside=join(home,'outside.json');
    await writeFile(outside,JSON.stringify(path==='plugin.json'?generated:compatible));
    await rm(join(root,path),{force:true});
    await symlink(outside,join(root,path));
  };
  assert.equal(await owner(t,{},link('plugin.json')),undefined);
  assert.equal(await owner(t,{},link('.claude-plugin/plugin.json')),undefined);
  assert.equal(await owner(t,{'.claude-plugin/plugin.json':undefined},async(root,home)=>{
    await mkdir(join(home,'outside'));
    await writeFile(join(home,'outside/plugin.json'),JSON.stringify(compatible));
    await symlink(join(home,'outside'),join(root,'.claude-plugin'));
  }),undefined);
});
