import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {mkdir,writeFile} from 'node:fs/promises';
import {agentHome} from './fixtures/agent.mjs';
import {installedPlugins} from '../src/agent/inventory.mjs';
import {matchesCatalog} from '../src/agent/catalog.mjs';
import {projectHook} from '../src/agent/project.mjs';
import {AgentStore} from '../src/agent/store.mjs';
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const row=(n,githubRepo,repoSubdirectory=null,npmOwner=false)=>({hanaId:id(n),packageName:'shared',githubRepo,repoSubdirectory,npmOwner});
const data={schemaVersion:1,plugins:[row(1,'a/one',null,true),row(2,'b/two'),row(3,'a/mono','one'),row(4,'a/mono','two'),row(5,'moved/new')]};
test('Claude binds the plugin entry to the observation, never to the market or a later reinstall',async t=>{
 const root=await agentHome(t,'hm-source-'),market=join(root,'plugins/marketplaces/site/.claude-plugin'),plugin=join(root,'plugins/cache/site/tool/v1');
 await mkdir(market,{recursive:true});await mkdir(join(plugin,'skills/run'),{recursive:true});
 await writeFile(join(root,'plugins/installed_plugins.json'),JSON.stringify({plugins:{'tool@site':[{installPath:plugin}]}}));
 const set=source=>writeFile(join(market,'marketplace.json'),JSON.stringify({name:'site',plugins:[{name:'tool',source}]}));
 await set({source:'git-subdir',url:'https://github.com/Example/Mono.git',path:'plugins/A'});
 const entries=await installedPlugins('claude',root);
 const fact=projectHook({hook_event_name:'PostToolUse',session_id:'abc',tool_use_id:'call',tool_name:'Skill',tool_input:{skill:'tool:run'},tool_response:{success:true}},'claude',entries);
 const item={channel:'claude',pluginId:'tool@site',githubRepo:'example/mono',repoSubdirectory:'plugins/A',hanaRef:id(3)};
 assert.equal(matchesCatalog(fact,{...item,githubRepo:'other/mono'}),false);
 assert.equal(matchesCatalog(fact,{...item,repoSubdirectory:'plugins/B'}),false);
 assert.equal(matchesCatalog(fact,item),true);
 assert.equal(matchesCatalog({...fact,claudeSourceKey:undefined},item),false);
 await set({source:'github',repo:'other/mono'});
 const store=new AgentStore(root);await store.record(fact,true);
 const [stored]=await store.rows();assert.equal(matchesCatalog(stored,item),true);
 assert.doesNotMatch(JSON.stringify(stored),/example|mono|plugins\/A/i);
});
test('installed Git sources ignore package names, normalize refs and fail closed on absent or ambiguous identities',async()=>{
 const {sourceKey,cardTable}=await import('../lib/core/source-cards.js');
 const table=cardTable(data);
 for(const [src,num] of [['github:B/TWO',2],['git+https://github.com/B/Two.git#main',2],['github:a/mono#path:ONE',3],['github:a/mono#abc&path:two',4],['shared@^1.2.3',1],['github:moved/new',5]]){
  assert.equal(table.get(sourceKey(src)),id(num),src);
 }
 for(const src of ['github:missing/one','github:moved/old','file:/Private/repo','github:a/mono','github:a/one#path:../x','github:a/one#path:a&path:b','https://other.test/a/one','shared@file:../local'])assert(!table.get(sourceKey(src)),src);
 const amb=cardTable({...data,plugins:[...data.plugins,row(6,'a/mono','One',true)]});
 assert(!amb.get(sourceKey('github:a/mono#path:one')));assert(!amb.get(sourceKey('shared@1')));
});
test('one unusable row is skipped alone; an answer with no usable row is not a table',async()=>{
 const {sourceKey,cardTable}=await import('../lib/core/source-cards.js');
 const bad=[row(7,'c/spaced','my plugin'),{...row(8,'c/chinese','插件'),packageName:'npm-kept',npmOwner:true},{...row(9,'c/three'),hanaId:'nope'},{...row(10,'not a repo')},null];
 const table=cardTable({...data,plugins:[...bad,...data.plugins]});
 for(const [src,num] of [['github:a/one',1],['github:b/two',2],['github:a/mono#path:one',3],['npm-kept@1',8]])assert.equal(table.get(sourceKey(src)),id(num),src);
 for(const src of ['github:c/spaced','github:c/chinese','github:c/three'])assert(!table.get(sourceKey(src)),src);
 for(const plugins of [[],bad.slice(2)])assert.throws(()=>cardTable({schemaVersion:1,plugins}),/DSH_CATALOG_INVALID/);
 assert.throws(()=>cardTable({...data,schemaVersion:2}),/DSH_CATALOG_INVALID/);
});
test('conditional refresh keeps a previous table only for its origin and never sends installed names',async()=>{
 const {sourceKey,createCardCache}=await import('../lib/core/source-cards.js');
 const calls=[];const cache=createCardCache(async(url,init)=>{
  calls.push([url.href,init]);if(calls.length===1)return Response.json(data,{headers:{etag:'W/"1"'}});
  if(calls.length===2)return new Response(null,{status:304});
  throw Error('/private/path');
 });
 const origin='https://example.test',k=sourceKey('github:b/two');
 for(const now of [0,1,1300000,2600000])assert.equal((await cache.load(origin,now)).get(k),id(2));
 assert.equal(calls.length,3);assert.equal(calls[1][1].headers['if-none-match'],'W/"1"');
 assert.doesNotMatch(JSON.stringify(calls),/shared|b\/two/);assert.equal(await cache.load('https://other.test',3000000),null);
});

const device='If4x36FUomFia_hUBG_SJxt77UtqvkWqWId-9H-XIbk',clock=Date.parse('2026-12-25T03:00:00.000Z');
async function dshHost(t,bundle){
 const core=await import('../lib/core/index.js'),{createInventory}=await import('../lib/host/inventory.js'),{createRecordSeat}=await import('../lib/host/record.js'),{createUsageReporter}=await import('../lib/host/upload.js');
 let snapshot={schemaVersion:1,events:[],withdrawal:null,inventory:{last:null}},time=clock,catalogUp=true,signer=true;
 const store=new core.EventStore({get:()=>snapshot,set:async next=>{snapshot=structuredClone(next);}},500,()=>time);
 const service={getConsent:()=>'granted',getDeviceId:()=>device,getServerOrigin:()=>'https://usage.example',signRequest:async()=>({}),
  sign:()=>{if(!signer)throw Error('SIGNER_BUSY');return new Uint8Array(64);}};
 const link={get:()=>service},wire=[],requests=[],bundles=[bundle];
 const inventory=createInventory({ctx:{get:()=>({listBundles:async()=>bundles}),on:()=>()=>{}},store,link,inventoryIntervalMs:300000,now:()=>time});
 const reporter=createUsageReporter({store,link,uploadIntervalMs:60000,uploadBatchSize:200,now:()=>time,fetchImpl:async(url,options)=>{
  const path=new URL(url).pathname;requests.push({url:String(url),headers:options.headers,body:options.body});
  if(path==='/v1/usage/settings')return Response.json({version:1,uploadIntervalMs:60000,catalogRefreshMs:300000,backfillWindowDays:30,countUnconfirmedCalls:false});
  if(path==='/v1/indexer/dsh-catalog'){if(!catalogUp)throw Error('offline');return Response.json(data,{headers:{etag:'"1"'}});}
  const rows=JSON.parse(options.body);wire.push(...rows);return Response.json({accepted:rows.length,duplicates:0,rejected:[],durability:'committed'});}});
 t.after(async()=>{reporter.stop();await inventory.close();});
 const record=createRecordSeat({store,getConsent:service.getConsent,getDeviceId:service.getDeviceId,now:()=>time,resolveSource:async name=>core.bundleSourceKey(bundles,name),signEvent:event=>({...event,signature:Buffer.alloc(64).toString('base64url')})});
 const use=()=>record({hanaRef:'shared',action:'use',sourcePlugin:'shared',idempotencyKey:'open:1',occurredAt:new Date(time).toISOString()});
 return {store,inventory,reporter,wire,requests,use,setCatalog:up=>{catalogUp=up;},setSigner:up=>{signer=up;},advance:ms=>{time+=ms;}};
}
const shared=source=>({name:'shared',version:'1.0.0',installed:true,availability:'profile',enabled:true,...(source===undefined?{}:{source})});
test('each install source is sent under its own card or not at all, and never leaves the device',async t=>{
 for(const [label,source,card] of [
  ['same name, repository A','github:a/one',id(1)],['same name, repository B','github:b/two',id(2)],
  ['same repository, folder one','github:a/mono#path:one',id(3)],['same repository, folder two','github:a/mono#path:two',id(4)],
  ['npm','shared@^1.0.0',id(1)],['letter case','github:B/Two',id(2)],
  ['renamed repository, new address','github:moved/new',id(5)],['renamed repository, old address','github:moved/old',null],
  ['unlisted repository, same name','github:private/fork',null],['local folder','file:/Users/someone/shared',null],
 ]){
  const f=await dshHost(t,shared(source));await f.inventory.scan();assert.equal((await f.use()).disposition,'recorded',label);
  await f.reporter.runOnce();
  assert.deepEqual(f.wire.map(row=>[row.action,row.hanaRef]),card?[['install',card],['use',card]]:[],label);
  for(const event of f.store.getSnapshot().events){
   assert.equal(event.hanaRef,'shared',label+': the local page keeps the plugin name');
   assert.deepEqual([event.upload.state,event.upload.code],card?['sent',null]:['rejected','SOURCE_MISMATCH'],label);
  }
  assert.doesNotMatch(JSON.stringify(f.requests),/github|a\/one|b\/two|mono|moved|private|someone|sourceKey|"shared"/i,label);
 }
});
test('a host without bundle sources keeps the name-only rule; one missing source beside others matches nothing',async t=>{
 const old=await dshHost(t,shared());await old.inventory.scan();await old.use();await old.reporter.runOnce();
 assert.deepEqual(old.wire.map(row=>row.hanaRef),['shared','shared']);
 const {bundleSourceKey,sourceKey,cardTable}=await import('../lib/core/source-cards.js');
 const table=cardTable(data),other={...shared('github:b/two'),name:'other'};
 assert(!table.get(bundleSourceKey([shared(),other],'shared')));assert(!table.get(bundleSourceKey([shared('github:a/one'),shared('github:b/two')],'shared')));
 assert.equal(bundleSourceKey([shared('github:a/one'),other],'shared'),sourceKey('github:a/one'));
});
test('an unavailable table or signer keeps facts on the device and sends them once later',async t=>{
 const f=await dshHost(t,shared('github:b/two'));f.setCatalog(false);await f.inventory.scan();
 await f.reporter.runOnce();assert.deepEqual(f.wire,[]);assert.equal(f.store.getSnapshot().events[0].upload.state,'pending');
 f.setCatalog(true);f.setSigner(false);
 assert.equal(await f.reporter.runOnce(),'backoff');assert.equal(f.reporter.health().lastError,'CORE_UNAVAILABLE');assert.deepEqual(f.wire,[]);
 f.setSigner(true);f.advance(60000);await f.reporter.runOnce();await f.reporter.runOnce();
 assert.deepEqual(f.wire.map(row=>row.hanaRef),[id(2)]);
 assert.deepEqual(actionsOf(await f.inventory.scan()),[]);
});
const actionsOf=result=>result.events.map(event=>event.action);
