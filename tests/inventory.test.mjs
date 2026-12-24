import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {root} from './fixtures/helpers.mjs';
const core=await import(pathToFileURL(resolve(root,'lib/core/index.js')).href);let host=null;try{host=await import(pathToFileURL(resolve(root,'lib/host/inventory.js')).href);}catch{}

const DEVICE='If4x36FUomFia_hUBG_SJxt77UtqvkWqWId-9H-XIbk';
class Global{constructor(){this.snapshot={schemaVersion:1,events:[],withdrawal:null,inventory:{last:null}};this.writes=0;}get(){return this.snapshot;}async set(next){this.writes++;this.snapshot=structuredClone(next);}}
/** Shape of @deepseek-ai/dsh-plugin-manager BundleInfo (0.2.1-alpha.2) — only the fields Usage reads. */
function bundle(name,version,{installed=true,availability='profile',enabled=true,error}={}){return {name,version,installed,availability,enabled,official:false,optional:false,removable:true,rows:[],overrides:[],...(error?{error}:{})};}
/** Inventory under a fake Cordis context: `services` mimics ctx.get + the internal/service event. */
function harness({consent='granted',bundles=[bundle('a','1.0.0'),bundle('b','2.0.0')],manager=true,corePresent=true,global=new Global(),now}={}){
  let list=bundles,currentConsent=consent,present=corePresent;const notes=[];const listeners=new Map();
  const pluginManager={listBundles:async()=>structuredClone(list)};
  const services=new Map(manager?[['pluginManager',pluginManager]]:[]);
  const ctx={get:name=>services.get(name),on:(name,fn)=>{listeners.set(name,fn);return()=>listeners.delete(name);}};
  const service={getConsent:()=>currentConsent,getDeviceId:()=>DEVICE,sign:()=>Buffer.alloc(64)};
  const store=new core.EventStore(global,5000,now??Date.now);
  const inventory=host?.createInventory({ctx,store,link:{get:()=>present?service:null},inventoryIntervalMs:300000,now:now??(()=>{let t=0;return()=>Date.parse('2026-09-19T00:00:00.000Z')+t++*1000;})(),note:code=>notes.push(code)});
  return {global,store,inventory,notes,listeners,setBundles:value=>{list=value;},setConsent:value=>{currentConsent=value;},
    setCorePresent:value=>{present=value;},provide(){services.set('pluginManager',pluginManager);listeners.get('internal/service')?.('pluginManager',pluginManager);}};
}
const actions=result=>result.events.map(event=>[event.action,event.hanaRef,event.version]);

// Public rc.2 BundleInfo: packages/boot/plugin-manager/src/types.ts:46–69 at dsh-v0.2.0-rc.2.
// In particular, rc.2 has no availability/official/source/installTarget members.
function rc2Bundle(name,version,patch={}){return {name,version,installed:true,enabled:true,optional:false,removable:true,rows:[],overrides:[],...patch};}
test('rc.2 inventory observes profile installs, disabled bundles and real removal without counting installation-owned copies',async()=>{
  const f=harness({bundles:[rc2Bundle('a','1.0.0'),rc2Bundle('b','2.0.0',{enabled:false}),rc2Bundle('shipped','0.2.0-rc.2',{removable:false}),rc2Bundle('supplied','0.2.0-rc.2',{installed:false,removable:false})]});
  try{
    assert.deepEqual(actions(await f.inventory.scan()),[['install','a','1.0.0'],['install','b','2.0.0']]);
    assert.equal(f.store.getSnapshot().inventory.last.items.find(item=>item.hanaRef==='b').disabled,true);
    f.setBundles([rc2Bundle('b','2.0.0',{enabled:false})]);
    assert.deepEqual(actions(await f.inventory.scan()),[['uninstall','a','1.0.0']]);
  }finally{await f.inventory.close();}
});
test('rc.2 errors preserve an accepted inventory baseline until the bundle is readable again',async()=>{
  const f=harness({bundles:[rc2Bundle('a','1.0.0')]});
  try{
    await f.inventory.scan();const before=structuredClone(f.store.getSnapshot());
    f.setBundles([rc2Bundle('a',undefined,{error:{code:'not-bundle'}})]);
    const skippedScan=await f.inventory.scan();assert.deepEqual(skippedScan.events,[]);assert.deepEqual(skippedScan.skipped,[{name:'a',reason:'not-bundle'}]);
    assert.deepEqual(f.store.getSnapshot().events,before.events);assert.deepEqual(f.store.getSnapshot().inventory.last.items,before.inventory.last.items);
    assert.deepEqual(f.inventory.health().skipped,[{name:'a',reason:'not-bundle'}]);assert.equal(f.inventory.health().available,true);
    f.setBundles([rc2Bundle('a','1.0.0')]);assert.deepEqual((await f.inventory.scan()).events,[]);
  }finally{await f.inventory.close();}
});
test('rc.2 installs become reportable once when Core arrives after the first scan',async()=>{
  const f=harness({corePresent:false,bundles:[rc2Bundle('a','1.0.0')]});
  try{
    assert.deepEqual((await f.inventory.scan()).events,[]);
    f.setCorePresent(true);assert.deepEqual(actions(await f.inventory.scan()),[['install','a','1.0.0']]);
    assert.deepEqual((await f.inventory.scan()).events,[]);
  }finally{await f.inventory.close();}
});

test('inventory module is present',()=>assert.equal(typeof host?.createInventory,'function'));
test('first scan installs profile bundles, stable/disabled scans add none, upgrade and removal are distinct',async()=>{
  const f=harness();let result=await f.inventory.scan();assert.deepEqual(actions(result),[['install','a','1.0.0'],['install','b','2.0.0']]);assert.equal(f.global.writes,1);
  result=await f.inventory.scan();assert.deepEqual(result.events,[]);assert.equal(result.duplicates,2);
  f.setBundles([bundle('b','2.1.0')]);result=await f.inventory.scan();assert.deepEqual(actions(result),[['install','b','2.1.0'],['uninstall','a','1.0.0']]);
  f.setBundles([bundle('b','2.1.0',{enabled:false})]);result=await f.inventory.scan();assert.deepEqual(result.events,[]);assert.equal(f.store.getSnapshot().inventory.last.items[0].disabled,true);await f.inventory.close();
});
test('installation-supplied and undeclared bundles are not user installs',async()=>{
  const f=harness({bundles:[bundle('@deepseek-ai/dsh-web-app','0.2.1-alpha.2',{installed:false,availability:'installation'}),
    bundle('@deepseek-ai/dsh-base','0.2.1-alpha.2',{installed:true,availability:'installation'}),
    bundle('catalog-entry-not-installed','1.0.0',{installed:false,availability:'missing'}),
    bundle('dsh-no-long-sit','1.2.3')]});
  const result=await f.inventory.scan();assert.deepEqual(actions(result),[['install','dsh-no-long-sit','1.2.3']]);
  assert.deepEqual(f.store.getSnapshot().inventory.last.items.map(item=>item.hanaRef),['dsh-no-long-sit']);await f.inventory.close();
});
test('an unreadable profile bundle is isolated, counted and named; withheld consent updates the snapshot without events',async()=>{
  const f=harness({consent:'withheld',bundles:[bundle('a','1.0.0'),bundle('bad','not-a-version'),bundle('broken','1.0.0',{error:{code:'x'}})]});
  const result=await f.inventory.scan();assert.deepEqual(result.events,[]);assert.deepEqual(result.skipped,[{name:'bad',reason:'invalid-version'},{name:'broken',reason:'x'}]);
  assert.deepEqual(f.notes,['INVENTORY_ENTRY_UNREADABLE','INVENTORY_ENTRY_UNREADABLE']);
  assert.deepEqual(f.store.getSnapshot().inventory.last.items.map(item=>item.hanaRef),['a']);await f.inventory.close();
});
test('granting consent after a withheld first scan emits the current installs once',async()=>{const f=harness({consent:'withheld'});assert.deepEqual((await f.inventory.scan()).events,[]);f.setConsent('granted');assert.equal((await f.inventory.scan()).events.length,2);assert.deepEqual((await f.inventory.scan()).events,[]);await f.inventory.close();});
test('a snapshot written by the old loader inventory is not a baseline: upgrading emits no uninstalls for built-ins',async()=>{
  const global=new Global();
  global.snapshot.inventory.last={scannedAt:'2026-09-19T00:00:00.000Z',items:[{hanaRef:'@deepseek-ai/dsh-agent',version:'0.2.1-alpha.2',entryId:'agent',disabled:false},{hanaRef:'a',version:'1.0.0',entryId:'a-entry',disabled:false}]};
  const f=harness({global,bundles:[bundle('a','1.0.0')]});
  const result=await f.inventory.scan();assert.deepEqual(actions(result),[['install','a','1.0.0']]);
  assert.deepEqual(f.store.getSnapshot().inventory.last.items,[{hanaRef:'a',version:'1.0.0',entryId:'bundle:a',disabled:false}]);await f.inventory.close();
});
test('upgrading from the loader inventory retracts never-sent install events for packages that were not user installs',async()=>{
  const global=new Global();
  const legacyEvent=(hanaRef,version,state)=>({...core.createUsageEvent({deviceId:DEVICE,hanaRef,action:'install',occurredAt:'2026-10-01T00:00:00.000Z',eventId:core.eventIdForLoader(DEVICE,'install',hanaRef,version),nonce:Buffer.alloc(16).toString('base64url'),signature:Buffer.alloc(64).toString('base64url'),source:'loader',sourcePlugin:null,evidenceRef:`${hanaRef}@${version}`}),upload:{state,code:null,attempts:state==='pending'?0:1,sentAt:state==='pending'?null:'2026-10-01T00:00:01.000Z'}});
  global.snapshot.events=[legacyEvent('@deepseek-ai/dsh-agent','0.2.1-alpha.2','pending'),legacyEvent('a','1.0.0','pending'),legacyEvent('@deepseek-ai/dsh-base','0.2.1-alpha.2','sent')];
  global.snapshot.inventory.last={scannedAt:'2026-10-01T00:00:00.000Z',items:[{hanaRef:'@deepseek-ai/dsh-agent',version:'0.2.1-alpha.2',entryId:'agent',disabled:false},{hanaRef:'a',version:'1.0.0',entryId:'a-entry',disabled:false}]};
  const f=harness({global,bundles:[bundle('a','1.0.0')],now:()=>Date.parse('2026-10-15T00:00:00.000Z')});
  const result=await f.inventory.scan();
  assert.equal(result.retracted,1);assert.deepEqual(result.events,[]);assert.equal(result.duplicates,1);
  assert.deepEqual(f.store.getSnapshot().events.map(event=>[event.hanaRef,event.upload.state]),[['a','pending'],['@deepseek-ai/dsh-base','sent']],'sent history is not rewritten');
  assert.equal((await f.inventory.scan()).retracted,0,'once migrated, nothing more is retracted');await f.inventory.close();
});
test('a declared profile bundle that is momentarily unreadable (availability missing) is not recorded as uninstalled',async()=>{
  const f=harness();await f.inventory.scan();
  f.setBundles([bundle('a','1.0.0',{availability:'missing'}),bundle('b','2.0.0')]);
  assert.deepEqual((await f.inventory.scan()).skipped,[{name:'a',reason:'missing'}]);
  assert.deepEqual(f.store.getSnapshot().events.map(event=>event.action),['install','install'],'no uninstall for a');
  f.setBundles([bundle('a','1.0.0'),bundle('b','2.0.0')]);assert.deepEqual((await f.inventory.scan()).events,[]);await f.inventory.close();
});
test('one incompatible plugin is skipped with its reason; the rest of the inventory keeps recording (mini dsh-jumpserver)',async()=>{
  const f=harness({bundles:[bundle('dsh-jumpserver','0.12.0'),bundle('a','1.0.0')]});
  try{
    assert.deepEqual(actions(await f.inventory.scan()),[['install','a','1.0.0'],['install','dsh-jumpserver','0.12.0']]);
    // DSH 0.2.2 BundleInfo for a profile bundle whose requirements reject the running DSH: version kept, error incompatible-version.
    const incompatible={code:'incompatible-version',incompatible:[{name:'dsh-jumpserver',version:'0.12.0',runtimeVersion:'0.2.2-rc.5',requirements:{'engines.dsh':'^0.2.0-alpha.1'}}]};
    f.setBundles([bundle('dsh-jumpserver','0.12.0',{enabled:true,error:incompatible}),bundle('a','1.0.0'),bundle('new-one','3.0.0')]);
    const result=await f.inventory.scan();
    assert.deepEqual(actions(result),[['install','new-one','3.0.0']],'a new install is recorded although another plugin cannot load');
    assert.deepEqual(result.skipped,[{name:'dsh-jumpserver',reason:'incompatible-version',host:{required:'^0.2.0-alpha.1',running:'0.2.2-rc.5',tooOld:false}}]);
    assert.deepEqual(f.store.getSnapshot().inventory.last.items.map(item=>item.hanaRef),['a','dsh-jumpserver','new-one'],'the skipped plugin keeps its accepted record');
    assert.deepEqual(f.store.getSnapshot().events.filter(event=>event.action==='uninstall'),[]);
    const health=f.inventory.health();assert.equal(health.available,true);assert.equal(health.lastError,null);assert.deepEqual(health.skipped,[{name:'dsh-jumpserver',reason:'incompatible-version',host:{required:'^0.2.0-alpha.1',running:'0.2.2-rc.5',tooOld:false}}]);
    f.setBundles([bundle('a','1.0.0'),bundle('new-one','3.0.0')]);
    assert.deepEqual(actions(await f.inventory.scan()),[['uninstall','dsh-jumpserver','0.12.0']],'a real removal is still recorded once DSH stops declaring it');
    assert.deepEqual(f.inventory.health().skipped,[]);
  }finally{await f.inventory.close();}
});
test('legacy retraction keeps attempted-but-unconfirmed events and declared bundles that are unreadable during the scan',async()=>{
  const global=new Global();
  const pending=(hanaRef,attempts,code)=>({...core.createUsageEvent({deviceId:DEVICE,hanaRef,action:'install',occurredAt:'2026-10-01T00:00:00.000Z',eventId:core.eventIdForLoader(DEVICE,'install',hanaRef,'1.0.0'),nonce:Buffer.alloc(16).toString('base64url'),signature:Buffer.alloc(64).toString('base64url'),source:'loader',sourcePlugin:null,evidenceRef:`${hanaRef}@1.0.0`}),upload:{state:'pending',code,attempts,sentAt:null}});
  global.snapshot.events=[pending('builtin-never',0,null),pending('builtin-unconfirmed',1,'USAGE_STORAGE_UNAVAILABLE'),pending('declared-unreadable',0,null)];
  global.snapshot.inventory.last={scannedAt:'2026-10-01T00:00:00.000Z',items:[{hanaRef:'builtin-never',version:'1.0.0',entryId:'x',disabled:false}]};
  const f=harness({global,bundles:[bundle('declared-unreadable','1.0.0',{availability:'missing'})],now:()=>Date.parse('2026-10-15T00:00:00.000Z')});
  const result=await f.inventory.scan();assert.equal(result.retracted,1);
  assert.deepEqual(f.store.getSnapshot().events.map(event=>event.hanaRef).sort(),['builtin-unconfirmed','declared-unreadable']);await f.inventory.close();
});
test('without the plugin manager the scan fails visibly, and runs when the service appears',async()=>{
  const f=harness({manager:false});
  await assert.rejects(f.inventory.scan(),error=>error.code==='INVENTORY_FAILED');
  assert.equal(f.inventory.health().lastError,'INVENTORY_SOURCE_UNAVAILABLE');assert.equal(f.inventory.health().available,false);
  assert.equal(f.store.getSnapshot().inventory.last,null);
  f.provide();await f.inventory.drain();
  assert.equal(f.inventory.health().lastError,null);assert.deepEqual(f.store.getSnapshot().events.map(event=>event.hanaRef),['a','b']);
  assert.deepEqual(f.inventory.health().detail,{package:'@deepseek-ai/dsh-plugin-manager',serviceKey:'pluginManager',methods:['listBundles']});
  assert.equal(f.inventory.health().source,'plugin-manager');await f.inventory.close();
});
test('a failing scan keeps what failed: Usage codes as-is, other errors as INVENTORY_FAILED with a bounded kind',async()=>{
  const ctxFail={get:()=>{const e=new TypeError('private detail must not appear');throw e;},on:()=>()=>{}};
  const store=new core.EventStore(new Global());
  const broken=host.createInventory({ctx:ctxFail,store,link:{get:()=>null},inventoryIntervalMs:300000});
  await assert.rejects(broken.scan(),error=>error.code==='INVENTORY_FAILED');
  assert.equal(broken.health().lastError,'INVENTORY_SOURCE_UNREADABLE');assert.equal(broken.health().failureKind,'TypeError');
  assert(!JSON.stringify(broken.health()).includes('private detail'));await broken.close();
  const odd=host.createInventory({ctx:{get:()=>({listBundles:async()=>{throw Object.assign(new Error('x'),{code:'EACCES'});}}),on:()=>()=>{}},store,link:{get:()=>null},inventoryIntervalMs:300000});
  await assert.rejects(odd.scan());assert.equal(odd.health().lastError,'INVENTORY_FAILED');assert.equal(odd.health().failureKind,'EACCES');await odd.close();
});
test('a plugin-manager change triggers a rescan',async()=>{
  const f=harness();await f.inventory.scan();f.setBundles([bundle('a','1.0.0'),bundle('b','2.0.0'),bundle('c','3.0.0')]);
  f.listeners.get('plugin-manager/changed')?.({});await f.inventory.drain();
  assert.deepEqual(f.store.getSnapshot().events.map(event=>event.hanaRef).sort(),['a','b','c']);await f.inventory.close();
});
test('stable inventory rescan does not resurrect a terminal install past retention',async()=>{
  const eventId=core.eventIdForLoader(DEVICE,'install','a','1.0.0');
  const expired={...core.createUsageEvent({deviceId:DEVICE,hanaRef:'a',action:'install',occurredAt:'2026-01-01T00:00:00.000Z',eventId,nonce:Buffer.alloc(16).toString('base64url'),signature:Buffer.alloc(64).toString('base64url'),source:'loader',sourcePlugin:null,evidenceRef:'a@1.0.0'}),upload:{state:'sent',code:null,attempts:1,sentAt:'2026-01-01T00:00:01.000Z'}};
  const global=new Global();global.snapshot.events=[expired];global.snapshot.inventory.last={scannedAt:'2026-01-01T00:00:00.000Z',items:[{hanaRef:'a',version:'1.0.0',entryId:'bundle:a',disabled:false}]};
  const now=()=>Date.parse('2026-09-19T00:00:00.000Z');
  const f=harness({global,now,bundles:[bundle('a','1.0.0')]});
  const result=await f.inventory.scan();assert.equal(result.duplicates,1);assert.equal(f.store.getSnapshot().events.length,0);await f.inventory.close();
});
test('uninstall uses the uninstall identity key',async()=>{
  const global=new Global();global.snapshot.inventory.last={scannedAt:'2026-09-18T00:00:00.000Z',items:[{hanaRef:'a',version:'1.0.0',entryId:'bundle:a',disabled:false}]};
  const f=harness({global,bundles:[]});
  await f.inventory.scan();const [event]=f.store.getSnapshot().events;assert.equal(event.eventId,core.eventIdForLoader(DEVICE,'uninstall','a','1.0.0'));await f.inventory.close();
});

test('source upgrade keeps existing ids; new Git facts wait locally and uninstall uses the original source',async t=>{
 const f=harness({bundles:[bundle('shared','1.0.0')]});t.after(()=>f.inventory.close());
 await f.inventory.scan();
 const src='github:private/other#abc&path:plugins/A';
 f.setBundles([{...bundle('shared','1.0.0'),source:src}]);
 assert.deepEqual(actions(await f.inventory.scan()),[]);
 f.setBundles([{...bundle('shared','2.0.0'),source:src}]);
 await f.inventory.scan();f.setBundles([]);await f.inventory.scan();
 const [old,...pending]=f.store.getSnapshot().events;
 assert.equal(core.wireEvent(old).hanaRef,'shared');
 assert.equal(pending.length,2);
 for(const event of pending){assert.equal(event.signature,null);assert.throws(()=>core.wireEvent(event));}
 const id='22222222-2222-4222-8222-222222222222';
 await f.store.resolveCards(DEVICE,new Map([[core.sourceKey(src),id]]),e=>({...e,signature:Buffer.alloc(64).toString('base64url')}));
 for(const event of f.store.getSnapshot().events.slice(1)){
  assert.equal(event.hanaRef,'shared');const wire=core.wireEvent(event);
  assert.equal(wire.hanaRef,id);assert.doesNotMatch(JSON.stringify(wire),/sourceKey|private|plugins|shared|github/);
 }
 assert.doesNotMatch(JSON.stringify(f.store.getSnapshot()),/private|plugins\/A/);
});

// A plugin is its repository and folder: two of them may share a package name and version.
const from=(repo,path='')=>`github:${repo}#${'a'.repeat(40)}${path?'&path:'+path:''}`;
const shared=source=>({...bundle('shared','1.0.0'),source});
const facts=f=>f.store.getSnapshot().events.map(event=>[event.action,event.sourceKey]);
const [A,B]=[from('a/one'),from('b/two')],[KA,KB]=[A,B].map(source=>core.sourceKey(source));
/** What a client before source-aware ids kept: the id came from the package name and version alone. */
function recorded(action,sourceKey,state='sent',at='2026-09-18T00:00:00.000Z'){
 return {...core.createUsageEvent({...(sourceKey?{sourceKey,cardId:'22222222-2222-4222-8222-222222222222'}:{}),deviceId:DEVICE,hanaRef:'shared',action,occurredAt:at,eventId:core.eventIdForLoader(DEVICE,action,'shared','1.0.0'),
  nonce:Buffer.alloc(16,action.length).toString('base64url'),signature:Buffer.alloc(64).toString('base64url'),source:'loader',sourcePlugin:null,evidenceRef:'shared@1.0.0'}),upload:{state,code:null,attempts:state==='pending'?0:1,sentAt:state==='pending'?null:at}};
}
function upgraded(t,events,{sourceKey,installIds}={},options={}){
 const global=new Global();global.snapshot.events=events;
 global.snapshot.inventory={last:{scannedAt:'2026-09-18T00:00:00.000Z',items:[{...(sourceKey?{sourceKey}:{}),hanaRef:'shared',version:'1.0.0',entryId:'bundle:shared',disabled:false}]},...(installIds?{installIds}:{})};
 const f=harness({global,...options});t.after(()=>f.inventory.close());return f;
}
test('same name and version from another repository or folder: each install and uninstall is its own fact',async t=>{
 const f=harness({bundles:[shared(A)]});t.after(()=>f.inventory.close());
 const other=from('a/one','packages/two'),expected=[];
 for(const source of [A,B,other]){
  f.setBundles([shared(source)]);await f.inventory.scan();assert.deepEqual((await f.inventory.scan()).events,[]);
  f.setBundles([]);await f.inventory.scan();
  expected.push(['install',core.sourceKey(source)],['uninstall',core.sourceKey(source)]);
 }
 assert.deepEqual(facts(f),expected);
 f.setBundles([shared(A)]);assert.deepEqual((await f.inventory.scan()).events,[],'the same plugin again is the same install');
});
test('one plugin replacing another between two scans records both sides; an unreadable source records neither',async t=>{
 const f=harness({bundles:[shared(A)]});t.after(()=>f.inventory.close());await f.inventory.scan();
 f.setBundles([shared('file:/somewhere')]);assert.deepEqual((await f.inventory.scan()).events.filter(event=>event.action==='uninstall'),[]);
 f.setBundles([shared(A)]);assert.deepEqual((await f.inventory.scan()).events,[]);
 f.setBundles([shared(B)]);await f.inventory.scan();
 assert.deepEqual(facts(f).filter(([,key])=>[KA,KB].includes(key)),[['install',KA],['install',KB],['uninstall',KA]]);
});
test('upgrade: an install already recorded under the old id is not recorded again, whatever is known of its source',async t=>{
 const old=core.eventIdForLoader(DEVICE,'install','shared','1.0.0');
 for(const [name,events,extra] of [['known source',[recorded('install',KA)],{sourceKey:KA}],['no source kept',[recorded('install')],{}],['only the id is left',[],{installIds:[old]}]]){
  const f=upgraded(t,events,extra,{bundles:[shared(A)]});
  assert.deepEqual((await f.inventory.scan()).events,[],name);assert.deepEqual((await f.inventory.scan()).events,[],name);
 }
});
test('upgrade: records waiting to be sent keep their id, nonce and signature',async t=>{
 const waiting=recorded('install',KA,'pending');const f=upgraded(t,[waiting],{sourceKey:KA},{bundles:[shared(A)]});
 assert.deepEqual((await f.inventory.scan()).events,[]);assert.deepEqual(f.store.getSnapshot().events,[waiting]);
});
test('upgrade: the other same-name plugin that the old id hid is recorded, also after the first record ages out',async t=>{
 let at=Date.parse('2026-09-19T00:00:00.000Z');const old=core.eventIdForLoader(DEVICE,'install','shared','1.0.0');
 const f=upgraded(t,[recorded('install',KA),recorded('uninstall',KA)],{sourceKey:KB,installIds:[old]},{bundles:[shared(B)],now:()=>at});
 await f.inventory.scan();assert.deepEqual(facts(f).slice(2),[['install',KB]]);
 f.setBundles([]);await f.inventory.scan();assert.deepEqual(facts(f).slice(3),[['uninstall',KB]]);
 const g=upgraded(t,[recorded('install',KA)],{sourceKey:KA,installIds:[old]},{bundles:[shared(A)],now:()=>at});
 await g.inventory.scan();at+=200*86400000;await g.inventory.scan();assert.deepEqual(facts(g),[],'aged out');
 assert.deepEqual((await g.inventory.scan()).events,[],'still known');
 g.setBundles([shared(B)]);await g.inventory.scan();assert.deepEqual(facts(g).filter(([action])=>action==='install'),[['install',KB]]);
});
test('installs without a repository keep the old id',()=>{
 const id=key=>core.eventIdForLoader(DEVICE,'install','shared','1.0.0',key),old=id();
 for(const source of ['shared@1.0.0','shared','file:/x','https://example.test/x.tgz'])assert.equal(id(core.sourceKey(source)),old,source);
 assert.equal(id(core.sourceKey('github:A/One#main')),id(KA));assert.notEqual(id(KA),old);assert.notEqual(id(KA),id(KB));
});
