import test from 'node:test';
import assert from 'node:assert/strict';
import {fixtureHost} from './fixtures/host.mjs';
import {record} from './fixtures/helpers.mjs';

const entry={id:'entry:aaa',options:{name:'aaa/tools'},parent:{tree:{ctx:{baseUrl:'file:///fixture/cordis.yml'}}}};
const bundle={name:'aaa',installed:true,availability:'profile',enabled:true,removable:true,
  rows:[{rowId:entry.id,entryId:entry.id,moduleName:entry.options.name}]};
const options={consent:'granted',loaderEntries:[entry],
  packageOf:()=>({name:'aaa',version:'1.2.3',manifest:{name:'aaa',version:'1.2.3'}}),
  pluginManager:{listBundles:async()=>[bundle]}};
const snapshot={schemaVersion:1,records:Array.from({length:5000},(_,i)=>record({id:'old-'+i}))};

async function turn(h) {
  const emit=h.handlers.get('session/event');
  const tool=h.handlers.get('internal/get')({fiber:{entry}},'tools',null,()=>({register(spec){return spec;}}))
    .register({name:'fixture_tool',execute:async()=>({value:'test'})});
  function add(type,payload,links) {
    const e={type,seq:h.input.events.length,time:Date.now(),data:{turn:1,...payload},...links};
    h.input.events.push(e);
    emit(h.s,e);
    return e;
  }
  add('turn/start',{});
  add('assistant/message',{step:0,usage:{inputTokens:19,outputTokens:9,totalTokens:31,cacheReadTokens:3,cacheWriteTokens:0}});
  const call=add('tool/call',{step:0,callId:'c',name:tool.name});
  await tool.execute({}, {name:tool.name,callId:'c',agent:{session:h.s}});
  add('tool/result',{step:0,message:{toolCallId:'c',isError:false}},{sourceEventSeqs:[call.seq]});
  const end=add('turn/end',{reason:{kind:'completed'}});
  emit(h.s,end);
  await h.api.drain();
}

function pair(h) {
  const events=h.api.events().events;
  const uses=events.filter(e=>e.action==='use'), compute=events.filter(e=>e.action==='compute');
  assert.equal(compute.length,1,'one compute event for a durable attributed turn');
  assert.equal(uses.length,1);
  assert.equal(compute[0].tokens,31);
  assert.equal(compute[0].compute.useEventId,uses[0].eventId);
  assert.equal(compute[0].hanaRef,'aaa');
  return [uses[0].eventId,compute[0].eventId];
}

test('summary capacity preserves exactly one use and compute pair across replay and restart',async()=>{
  // The fixture already has one earlier live turn. It too overflows in the full case.
  for (const full of [true,false]) {
    const h=await fixtureHost({...options,snapshot:full?snapshot:undefined});
    let ids, saved;
    try {
      await turn(h);
      ids=pair(h);
      assert.equal(h.api.query().total,full?5000:2);
      assert.equal(h.g.writes,full?0:2);
      assert.equal(Boolean(h.api.health().failures.CAPACITY_REACHED),full);
      if(full)assert.equal(h.api.health().recoveryComplete,false);
      await h.api.reconcile();
      assert.deepEqual(pair(h),ids);
      saved={snapshot:h.g.snapshot,eventSnapshot:h.eg.snapshot,events:structuredClone(h.input.events)};
    } finally { await h.close(); }
    const cold=await fixtureHost({...options,snapshot:saved.snapshot,eventSnapshot:saved.eventSnapshot,live:false,
      beforeMount(ctx) {
        const open=ctx.sessionPersistence.open;
        ctx.sessionPersistence.open=async(...args)=>({...await open(...args),
          read:async(offset=0,n=Infinity)=>({events:saved.events.slice(offset,offset+n)})});
      }});
    try {
      await cold.api.reconcile();
      assert.deepEqual(pair(cold),ids);
      assert.equal(cold.g.writes,0);
    } finally {await cold.close();}
  }
});

test('a full summary never bypasses source verification or consent',async()=>{
  for (const change of [{participated:false},{persisted:false},{consent:'withheld'}]) {
    const h=await fixtureHost({...options,snapshot,...change});
    try {
      await turn(h);
      assert.equal(h.api.events().events.filter(e=>['use','compute'].includes(e.action)).length,0);
    } finally {await h.close();}
  }
});
