import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {Context,Service} from '@deepseek-ai/cordis';
import {createCoreProviderFixture} from '@hanamesh/core/contract/fixtures';
import {root,core} from './fixtures/helpers.mjs';
const usage=await import(pathToFileURL(resolve(root,'lib/host/index.js')).href);
const DEVICE='If4x36FUomFia_hUBG_SJxt77UtqvkWqWId-9H-XIbk',NEEDS=['agents','sessions','sessionPersistence','storage','storageDomain','loader'];
const settle=async()=>{for(let i=0;i<20;i++)await new Promise(setImmediate);};
const entryOf=name=>({id:'include:'+name,options:{name:name+'/plugin'},parent:{tree:{ctx:{baseUrl:'file:///fixture/cordis.yml'}}}});

/** One DSH start over the same disk, in the real container. The plugin registers as soon as DSH has its registries;
 * the services Usage needs for its files arrive later (`ready`), as in a real start. */
async function start(t,disk,{consent='granted',changedAt=null,maxPending=128,late=false,coreLate=false,name='tool-kit',platform=false}={}){
  const ctx=new Context(),commands=new Map(),tools=new Map(),errors=[],events=[];
  const registry=map=>class extends Service{
    constructor(ctx,key){super(ctx,key);}
    register(definition){return this.ctx.effect(()=>{map.set(definition.name,definition);return()=>map.delete(definition.name);});}
  };
  const session={id:'s-'+Math.random(),header:{},inheritedEventCount:0,isOwnSeq:()=>true,snapshotEvents:()=>structuredClone(events)};
  const provider=createCoreProviderFixture({deviceId:DEVICE,initialConsent:consent});
  const row={entryId:entryOf(name).id,moduleName:entryOf(name).options.name};
  const core=()=>ctx.provide('hanameshCore',Object.freeze({...provider.service,getConsentChangedAt:changedAt===false?undefined:()=>changedAt}));
  if(!coreLate)core();
  ctx.provide('pluginManager',{listBundles:async()=>[{name,version:'1.0.0',installed:!platform,availability:platform?'installation':'profile',enabled:true,removable:!platform,rows:[row]}]});
  ctx.provide('pluginPackages',{packageOf:specifier=>{const name=specifier.split('/')[0];return{name,version:'1.0.0',manifest:{name,version:'1.0.0'}};}});
  const entry=entryOf(name);
  const contribute=()=>ctx.plugin({name,inject:['commands','tools'],apply(child){
    child.fiber.entry=entry;
    child.commands.register({name:'go',handler:()=>({kind:'success'})});
    child.tools.register({name:'work',execute:async()=>({value:1})});
  }});
  const provide=()=>{new (registry(commands))(ctx,'commands');new (registry(tools))(ctx,'tools');};
  const mount=()=>{const fiber=ctx.plugin({name:usage.name,inject:usage.inject,apply:usage.apply},{maxPending});fiber.await().catch(error=>errors.push(error));return fiber;};
  let plugin,fiber;
  if(late){provide();plugin=contribute();await plugin.await();fiber=mount();}else{fiber=mount();provide();plugin=contribute();await plugin.await();}
  await settle();
  const values={agents:{},storageDomain:{},loader:{entries:()=>[entry]},
    sessions:{get:()=>session,list:()=>[session],flush:async()=>true},
    sessionPersistence:{list:async()=>[],flush:async()=>{},open:async()=>({read:async(from,count)=>({events:events.filter(event=>event.seq>=from).slice(0,count)}),close:async()=>{}})},
    storage:{domain:{open:async spec=>{disk[spec.name]??=structuredClone(spec.global.initial);return{global:{get:()=>disk[spec.name],set:async value=>{disk[spec.name]=structuredClone(value);}},close:async()=>{}};}}}};
  let seq=0;
  const emit=(type,data,extra={})=>{const event={type,seq:seq++,time:Date.now(),data,...extra};events.push(event);ctx.emit('session/event',session,event);return event;};
  const stop=async()=>{await fiber.dispose();await plugin.dispose();};t.after(stop);
  return {core,provider,errors,plugin,contribute,stop,
    async ready(){for(const key of NEEDS)ctx.provide(key,values[key]);await settle();assert.deepEqual(errors,[]);},
    command(id){const time=Date.now();emit('command/run',{commandId:id,name:'go'});commands.get('go').handler({commandId:id,agent:{session}});emit('command/done',{commandId:id,kind:'success'});return time;},
    async turn(turn){
      emit('turn/start',{turn});emit('request/context',{provider:'fixture',model:'fixture-model'});emit('assistant/message',{turn,step:0,usage:{inputTokens:5,outputTokens:2,totalTokens:7,cacheReadTokens:0,cacheWriteTokens:0}});
      const call=emit('tool/call',{turn,step:0,callId:'c'+turn,name:'work'});
      await tools.get('work').execute({}, {name:'work',callId:'c'+turn,agent:{session}});
      emit('tool/result',{turn,step:0,message:{toolCallId:'c'+turn,isError:false}},{sourceEventSeqs:[call.seq]});
      emit('turn/end',{turn,reason:{kind:'completed'}});
    },
    async uses(){await settle();const api=ctx.get('hanameshUsage');await api?.drain();return (disk.hanamesh_usage_events?.events??[]).filter(event=>event.action==='use').map(event=>event.hanaRef);},
    health:()=>ctx.get('hanameshUsage').health()};
}

test('a plugin that was already installed when DSH starts has its commands and tools recorded, every start, once each',async t=>{
  const disk={};
  for(let boot=1;boot<=3;boot++){
    const dsh=await start(t,disk);await dsh.ready();
    dsh.command('cmd-'+boot);await dsh.turn(boot);
    assert.deepEqual(await dsh.uses(),Array(boot*2).fill('tool-kit'),'start '+boot);
    await dsh.stop();
  }
  const ids=disk.hanamesh_usage_events.events.map(event=>event.eventId);assert.equal(new Set(ids).size,ids.length);
});
test('switching the plugin off and on again neither loses nor doubles a use',async t=>{
  const disk={},dsh=await start(t,disk);await dsh.ready();dsh.command('one');
  await dsh.plugin.dispose();const again=dsh.contribute();await again.await();
  dsh.command('two');assert.deepEqual(await dsh.uses(),['tool-kit','tool-kit']);await again.dispose();
});
test('a command that ends before the files are open is kept in memory and written once they are',async t=>{
  const disk={},dsh=await start(t,disk);const time=dsh.command('early');
  assert.deepEqual(disk,{});await dsh.ready();
  assert.deepEqual(await dsh.uses(),['tool-kit']);assert.ok(Date.parse(disk.hanamesh_usage_events.events.find(event=>event.action==='use').occurredAt)-time<1000);
});
test('what waited is dropped when usage recording is off, or was off at any time since',async t=>{
  for(const [name,options] of [['off',{consent:'withheld'}],['turned on afterwards',{changedAt:new Date(Date.now()+60000).toISOString()}],['cannot tell',{changedAt:false}]]){
    const disk={},dsh=await start(t,disk,options);dsh.command('early');await dsh.ready();
    assert.deepEqual(await dsh.uses(),[],name);assert.doesNotMatch(JSON.stringify(disk),/"action":"use"|early/,name);
  }
});
test('what waited keeps waiting while Core, which holds the switch, is not there yet',async t=>{
  for(const [consent,expected] of [['granted',['tool-kit','tool-kit']],['withheld',[]]]){
    const disk={},dsh=await start(t,disk,{coreLate:true,consent});dsh.command('early');await dsh.ready();dsh.command('later');
    assert.deepEqual(await dsh.uses(),[]);assert.doesNotMatch(JSON.stringify(disk),/early|later/);
    dsh.core();assert.deepEqual(await dsh.uses(),expected,consent);
  }
});
test('the waiting list is bounded, and running out is reported once',async t=>{
  const disk={},dsh=await start(t,disk,{maxPending:2});for(const id of ['a','b','c','d'])dsh.command(id);await dsh.ready();
  assert.equal((await dsh.uses()).length,2);assert.equal(dsh.health().failures.QUEUE_FULL,1);
  const off=await start(t,{},{maxPending:2,consent:'withheld'});for(const id of ['a','b','c'])off.command(id);await off.ready();
  assert.deepEqual(await off.uses(),[]);assert.equal(off.health().failures.QUEUE_FULL,undefined);
});
test('commands registered before Usage was there have no known owner: not recorded, not guessed, counted',async t=>{
  const disk={},dsh=await start(t,disk,{late:true});await dsh.ready();dsh.command('late');
  assert.deepEqual(await dsh.uses(),[]);assert.equal(dsh.health().failures.COMMAND_SOURCE_OWNER_NOT_FOUND,1);
});
test('commands DSH ships are still not plugin use',async t=>{
  const disk={},dsh=await start(t,disk,{platform:true});await dsh.ready();dsh.command('own');
  assert.deepEqual(await dsh.uses(),[]);assert.equal(dsh.health().filtered.commands,1);
});
