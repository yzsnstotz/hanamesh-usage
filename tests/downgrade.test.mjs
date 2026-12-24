import test from 'node:test';
import assert from 'node:assert/strict';
import {EventStore,createUsageEvent,initialEventSources,validateEventSources,withEventSources,eventIdForSeat,eventNonceForSeat} from '../lib/core/index.js';
import * as old from './fixtures/usage-0.5.6/event-store.js';

// The second half runs the released 0.5.6 storage code on the exact bytes the present code left on disk.
const device='If4x36FUomFia_hUBG_SJxt77UtqvkWqWId-9H-XIbk',at='2026-12-25T03:00:00.000Z',clock=Date.parse(at);
const key='a'.repeat(64),card='00000000-0000-4000-8000-000000000001',signature=Buffer.alloc(64,1).toString('base64url'),byName=Buffer.alloc(64,2).toString('base64url');
const event=(name,sourceKey)=>{const eventId=eventIdForSeat(device,'shared',name);return createUsageEvent({...(sourceKey?{sourceKey}:{}),eventId,deviceId:device,hanaRef:'shared',action:'open',occurredAt:at,nonce:eventNonceForSeat(eventId),signature:sourceKey?null:signature,source:'seat',sourcePlugin:'shared',evidenceRef:name});};
function disk(){
 const files={events:{schemaVersion:1,events:[],withdrawal:null,inventory:{last:null}},sources:initialEventSources()},writes=[];let failing=null;
 const port=name=>({get:()=>files[name],set:async value=>{if(failing===name)throw Error('DISK');writes.push(name);files[name]=JSON.parse(JSON.stringify(value));if(name==='sources')validateEventSources(files.sources);}});
 return {files,writes,fail:name=>{failing=name;},open:()=>new EventStore(withEventSources(port('events'),port('sources')),500,()=>clock),openOld:()=>new old.EventStore(port('events'),500,()=>clock)};
}
async function filled(){
 const d=disk(),store=d.open();
 await store.updateInventory(at,[{sourceKey:key,hanaRef:'shared',version:'1.0.0',entryId:'bundle:shared',disabled:false}],[]);
 await store.putBatch([event('sent',key),event('named')]);
 await store.resolveCards(device,new Map([[key,card]]),value=>({...value,signature}));
 await store.applyUpload([event('sent',key).eventId],{accepted:1,duplicates:0,rejected:[],durability:'committed'},at);
 await store.put(event('waiting',key));
 return d;
}
test('what this version writes opens in Usage 0.5.6, which signs its own waiting events and goes on',async()=>{
 const d=await filled();
 assert.doesNotMatch(JSON.stringify(d.files.events),/sourceKey|cardId/);
 const store=d.openOld();
 assert.deepEqual(store.getSnapshot().events.map(row=>[row.evidenceRef,row.upload.state,row.signature]),[['sent','sent',null],['named','pending',signature],['waiting','pending',null]]);
 assert.equal(await store.signPending(row=>({...row,signature:byName})),1);
 await store.updateInventory(at,store.getSnapshot().inventory.last.items,[]);
 // Back on this version: bytes 0.5.6 signed by name stay as they are, the delivered event keeps its card.
 const again=d.open().getSnapshot().events;
 assert.deepEqual(again.map(row=>[row.evidenceRef,row.signature,row.cardId]),[['sent',signature,card],['named',signature,undefined],['waiting',byName,undefined]]);
});
test('a restart reads back exactly what was stored, and removed events leave no source behind',async()=>{
 const d=await filled(),store=d.open(),events=store.getSnapshot().events;
 assert.deepEqual(events.map(row=>[row.evidenceRef,row.sourceKey,row.cardId,row.signature]),[['sent',key,card,signature],['named',undefined,undefined,signature],['waiting',key,undefined,null]]);
 assert.equal(store.getSnapshot().inventory.last.items[0].sourceKey,key);
 await store.withdrawLocal(at,device);
 assert.deepEqual(d.files.sources.events,{});assert.deepEqual(d.files.events.events,[]);
});
test('an interrupted write never turns a matched-by-source event into a matched-by-name one',async()=>{
 const d=disk();d.fail('events');
 await assert.rejects(d.open().put(event('new',key)),/DISK/);
 assert.deepEqual(d.files.events.events,[]);d.fail(null);
 await d.open().put(event('new',key));assert.equal(d.open().getSnapshot().events[0].sourceKey,key);
 d.fail('sources');await assert.rejects(d.open().put(event('next',key)),/DISK/);
 assert.equal(d.files.events.events.length,1,'no event is stored before its source');
 d.fail('events');await assert.rejects(d.open().withdrawLocal(at,device),/DISK/);
 assert.equal(d.open().getSnapshot().events[0].sourceKey,key,'a source outlives a removal that did not happen');
});
