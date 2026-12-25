import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fixtureHost } from './fixtures/host.mjs';
import { core, record, session, MemoryGlobal } from './fixtures/helpers.mjs';

function history(count, {snapshot, gate, onRead, onPublish, rows = new Map()} = {}) {
  const stats = {lists:0, gets:0, reads:[], checkpoints:[], flushes:0, verified:0};
  const ids = Array.from({length:count}, (_, i) => 'past-' + i);
  const mounted = fixtureHost({ live:false, snapshot, waitForRecovery:false, beforeMount(ctx,g) {
    ctx.loader.await = () => gate;
    const get = g.get.bind(g), set = g.set.bind(g);
    g.get = () => { stats.gets++; return get(); };
    g.set = async value => {
      assert.ok(stats.verified >= value.records.length - (snapshot?.records.length ?? 0));
      await set(value);
      stats.checkpoints.push(value.records.length);
      onPublish?.(value);
    };
    ctx.sessionPersistence = {
      list:async () => { stats.lists++; return ids.map(id => ({header:{id}})); },
      flush:async () => { stats.flushes++; },
      open:async (id, mode) => {
        assert.equal(mode,'read');
        const events = rows.get(id) ?? session({id}).events;
        return {header:{id}, inheritedEventCount:0, close:async()=>{},
          read:async (offset=0, length=Infinity) => {
            if (length===1) {
              assert.ok(stats.flushes>0);
              stats.verified++;
            } else {
              stats.reads.push([id,offset]);
              await onRead?.(id);
            }
            return {events:events.slice(offset,offset+length)};
          }};
      },
    };
  }});
  return {mounted,stats};
}

test('startup recovery bounds whole snapshot writes independently of history size', async () => {
  for (const count of [500,2000,7000]) {
    const gate = Promise.withResolvers();
    let yielded = false, yieldedDuringRead = false;
    const {mounted,stats} = history(count,{gate:gate.promise,onRead(id) {
      if (id==='past-0') void nextTurn().then(()=>{yielded=true;});
      if (id==='past-64') yieldedDuringRead=yielded;
    }});
    const h = await mounted;
    try {
      assert.equal(stats.lists,0);
      assert.equal(h.api.health().recoveryComplete,false);
      assert.equal(h.api.query().total,0);
      gate.resolve();
      await h.recovered;
      const n = Math.min(5000,count);
      assert.equal(h.api.query().total,n);
      assert.equal(new Set(h.g.snapshot.records.map(r=>r.eventRef)).size,n);
      assert.equal(stats.verified,n);
      assert.ok(yieldedDuringRead);
      assert.equal(stats.gets,1);
      assert.ok(h.g.writes <= 3, 'whole snapshot writes must stay bounded');
      assert.equal(h.api.health().recoveryComplete,count===n);
      if(count>n) assert.ok(h.api.health().failures.CAPACITY_REACHED>0);
      const writes=h.g.writes;
      await h.api.reconcile();
      assert.equal(h.g.writes,writes);
      assert.equal(h.api.events().total,0);
    } finally { gate.resolve(); await h.close(); }
  }
});

test('unload saves a partial batch, restart resumes missing sessions and discovers appended turns',async()=>{
  const paused=Promise.withResolvers(), resume=Promise.withResolvers();
  const early=Promise.withResolvers(), proceed=Promise.withResolvers();
  const first=history(160,{onRead(id){
    if(id==='past-70'){early.resolve();return proceed.promise;}
    if(id==='past-90'){paused.resolve();return resume.promise;}
  }});
  const h=await first.mounted;
  await early.promise;
  assert.equal(h.api.query().total,64);
  const initial=structuredClone(h.g.snapshot);
  proceed.resolve();
  await paused.promise;
  assert.deepEqual(first.stats.checkpoints,[64,80]);
  assert.equal(h.api.query().total,80);
  const crash=structuredClone(h.g.snapshot);
  const closing=h.close();
  resume.resolve();
  await closing;
  assert.equal(h.g.snapshot.records.length,90);
  for (const snapshot of [initial,crash,h.g.snapshot]) {
    const rows = new Map([['past-0',[...session().events,...session({turn:1}).events.map(e=>({...e,seq:e.seq+3}))]]]);
    const second=history(160,{snapshot,rows});
    const later=await second.mounted;
    try {
      await later.recovered;
      assert.deepEqual(second.stats.reads[0],['past-'+snapshot.records.length,0]);
      assert.deepEqual(second.stats.reads.find(([id])=>id==='past-1'),['past-1',3]);
      assert.equal(later.api.query().total,161);
      assert.equal(later.api.health().recoveryComplete,true);
    } finally {await later.close();}
  }
});

test('a failed batch is invisible, a racing live put wins and conflict does not discard peers',async()=>{
  const g=new MemoryGlobal(), store=new core.UsageStore(g,2);
  g.fail=true;
  await assert.rejects(store.putBatch([record()]));
  assert.equal(store.resumeOffsets().size,0);
  g.fail=false;
  const live=store.put(record());
  const batch=store.putBatch([record(),record({kind:'error'}),record({turn:1}),record({turn:2})]);
  assert.equal(await live,'inserted');
  assert.deepEqual((await batch).map(x=>x instanceof core.UsageError?x.code:x),['duplicate','SOURCE_IDENTITY_CONFLICT','inserted','CAPACITY_REACHED']);
  assert.equal(store.query().total,2);
  await store.close();
});

test('background source errors do not hide good sessions or publish unverified facts',async()=>{
  let opens=0;
  const h=await fixtureHost({live:false,beforeMount(ctx){
    const persistence=ctx.sessionPersistence,open=persistence.open;
    persistence.list=async()=>[{header:{id:'bad'}},{header:{id:'good'}}];
    persistence.open=async(id,mode)=>{
      const handle=await open(id,mode);
      if(id==='bad' && ++opens===2) handle.read=async()=>({events:[]});
      return handle;
    };
  }});
  try {
    assert.equal(h.api.health().failures.SOURCE_NOT_DURABLE,1);
    assert.equal(h.api.health().recoveryComplete,false);
    assert.deepEqual(h.api.query().records.map(r=>r.execution.sessionId),['good']);
  } finally {await h.close();}
});
