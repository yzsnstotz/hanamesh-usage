// @ts-check
import {bundleSourceKey,differentSource} from '../core/source-cards.js';
import {randomBytes} from 'node:crypto';
import {hostRequirement,createUsageEvent,eventIdForLoader,eventNonceFromBytes,validLoaderReference,UsageError} from '../core/index.js';
import {signUsageEvent} from './core-link.js';
import {bundleAvailability} from './bundle-compat.js';

/** Profile-installed bundles, as the Host's plugin manager reports them (@deepseek-ai/dsh-plugin-manager BundleInfo).
 * A bundle the installation supplies (dsh-base, dsh-web-app, …) or a catalog entry that is not installed is not a user
 * install: only profile-owned bundles are Hana installs (rc.2 uses installed/removable; alpha has availability).
 * The loader's full entry list is the
 * composed platform, not what the person installed, so it is never scanned.
 * @typedef {{name?:unknown,version?:unknown,installed?:unknown,removable?:unknown,availability?:unknown,source?:unknown,enabled?:unknown,error?:unknown}} BundleInfo
 */
const versionPattern=/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SOURCE_DETAIL=Object.freeze({package:'@deepseek-ai/dsh-plugin-manager',serviceKey:'pluginManager',methods:['listBundles']});
/** Entry ids this inventory writes; older snapshots (loader entry ids) are not a baseline for uninstalls. */
const BUNDLE_ENTRY='bundle:';
/** A bounded, secret-free description of an unexpected error: its own token code, else its constructor name. @param {unknown} error @returns {string} */
export function causeOf(error){
  const code=/** @type {{code?:unknown}} */(error)?.code;
  if(typeof code==='string'&&/^[A-Z][A-Z0-9_]{0,63}$/.test(code))return code;
  const name=/** @type {{name?:unknown}} */(error)?.name;
  return typeof name==='string'&&/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(name)?name:'UNKNOWN';
}

/** Why a declared bundle was skipped: DSH's own ManagementError code (e.g. `incompatible-version` when the running DSH
 * rejects the package's requirements), else what was missing. A bounded token; the page words it.
 * @param {BundleInfo} bundle @param {unknown} availability @returns {string} */
function skipReason(bundle,availability){
  const code=/** @type {{code?:unknown}|undefined} */(bundle.error)?.code;
  if(typeof code==='string'&&/^[a-z][a-z0-9-]{0,63}$/.test(code))return code;
  if(bundle.error!==undefined)return 'load-error';
  if(availability==='missing')return 'missing';
  if(availability!=='profile')return 'unknown-availability';
  return 'invalid-version';
}

/**
 * @param {{
 *  ctx: import('@deepseek-ai/cordis').Context,
 *  store: import('../core/index.js').EventStore,
 *  link: {get(): import('./core-link.js').CoreService|null},
 *  inventoryIntervalMs:number,
 *  now?: ()=>number,
 *  note?: (code:string)=>void,
 *  onProblem?: (problem:{errorCode:string,sourceKey?:string})=>Promise<boolean>,
 * }} options
 */
export function createInventory({ctx,store,link,inventoryIntervalMs,now=Date.now,note=()=>{},onProblem=async()=>false}){
  const host=/** @type {{get?(name:string):unknown}} */(/** @type {unknown} */(ctx));
  let tail=Promise.resolve(),lastScanAt=/** @type {string|null} */(null),lastError=/** @type {string|null} */(null),lastFailureKind=/** @type {string|null} */(null),closed=false;
  /** @type {import('./contracts.js').SkippedPlugin[]} */let lastSkipped=[];
  /** Load failures already reported by this run; the scan repeats every few minutes. */const reported=new Set();
  /** @type {ReturnType<typeof setInterval>|null} */let timer=null;
  const on=/** @type {(name:string,listener:(...args:any[])=>void)=>()=>void} */(ctx.on.bind(ctx));
  const stops=[on('loader/config-update',()=>{backgroundScan();}),on('plugin-manager/changed',()=>{backgroundScan();}),
    on('internal/service',name=>{if(name==='pluginManager'&&lastError==='INVENTORY_SOURCE_UNAVAILABLE')backgroundScan();})];
  /** @returns {{listBundles():Promise<BundleInfo[]>}|null} */
  function manager(){
    let value;
    // Reading the service can throw (Cordis rejects some lookups); that is not "absent" — keep it as a distinct, visible cause.
    try{value=/** @type {{listBundles?:unknown}|undefined} */(host.get?.('pluginManager'));}catch(error){lastFailureKind=causeOf(error);throw new UsageError('INVENTORY_SOURCE_UNREADABLE');}
    return value&&typeof value.listBundles==='function'?/** @type {any} */(value):null;
  }
  async function scanRaw(){
    if(closed)throw new UsageError('INVENTORY_CLOSED');
    const source=manager();
    if(source===null){lastError='INVENTORY_SOURCE_UNAVAILABLE';lastFailureKind=null;throw new UsageError('INVENTORY_SOURCE_UNAVAILABLE');}
    const bundles=await source.listBundles();
    if(!Array.isArray(bundles))throw new UsageError('INVENTORY_FAILED');
    const acceptedItems=(store.getSnapshot().inventory.last?.items??[]).filter(item=>item.entryId.startsWith(BUNDLE_ENTRY));
    /** @type {import('./contracts.js').SkippedPlugin[]} */const skipped=[];const carried=new Set();
    const scannedAt=new Date(now()).toISOString(),items=[];
    /** Names the profile declares (installed), readable or not: an unreadable declared bundle is not a removal. */
    const declared=new Set(), bundled=new Map();
    for(const bundle of bundles){
      if(bundle===null||typeof bundle!=='object')continue;
      const availability=bundleAvailability(bundle);
      if(availability==='installation'){
        if(typeof bundle.name==='string'&&typeof bundle.version==='string')bundled.set(bundle.name,bundle.version);
        continue;
      }
      if(bundle.installed!==true)continue;
      if(typeof bundle.name==='string')declared.add(bundle.name);
      // availability 'missing' (files unreadable, e.g. while pnpm rewrites node_modules) is unreadable, not uninstalled.
      if(availability!=='profile'||bundle.error!==undefined||typeof bundle.version!=='string'||!versionPattern.test(bundle.version)||!validLoaderReference(bundle.name,bundle.version)){
        note('INVENTORY_ENTRY_UNREADABLE');const reason=skipReason(bundle,availability),host=hostRequirement(bundle.error);
        skipped.push({name:typeof bundle.name==='string'?bundle.name:null,reason,...(host?{host}:{})});
        // Only an error DSH reported is a failure; files that are missing for a moment are not.
        const seen=`${bundle.name}\0${reason}`;
        if(bundle.error!==undefined&&typeof bundle.name==='string'&&!reported.has(seen)){
          const key=bundleSourceKey(bundles,bundle.name);
          if(await onProblem({errorCode:host?.tooOld?'HOST_TOO_OLD':'UNKNOWN',...(key?{sourceKey:key}:{})}))reported.add(seen);
        }
        // One unreadable bundle is skipped, never the whole scan. It cannot prove that a previously accepted install
        // was removed, so its accepted record is carried forward unchanged (no install or uninstall event).
        if(typeof bundle.name==='string')for(const item of acceptedItems)if(item.hanaRef===bundle.name){items.push({...item});carried.add(item.hanaRef);}
        continue;}
      const name=/** @type {string} */(bundle.name),version=/** @type {string} */(bundle.version);
      const key=bundleSourceKey(bundles,name);
      items.push({...(key?{sourceKey:key}:{}),hanaRef:name,version,entryId:`${BUNDLE_ENTRY}${name}`,disabled:bundle.enabled===false});
    }
    items.sort((a,b)=>a.hanaRef.localeCompare(b.hanaRef)||a.version.localeCompare(b.version));
    const previous=(store.getSnapshot().inventory.last?.items??[]).filter(item=>item.entryId.startsWith(BUNDLE_ENTRY)&&validLoaderReference(item.hanaRef,item.version)),previousByName=new Map(previous.map(item=>[item.hanaRef,item])),currentByName=new Map(items.map(item=>[item.hanaRef,item]));
    /** @type {{action:'install'|'uninstall',item:import('../core/index.js').InventoryItem}[]} */const changes=[];
    for(const item of items){const before=previousByName.get(item.hanaRef);if(before?.version!==item.version||differentSource(before.sourceKey,item.sourceKey))changes.push({action:'install',item});}
    for(const item of previous){const after=currentByName.get(item.hanaRef);if(!bundled.has(item.hanaRef)&&(!after||differentSource(item.sourceKey,after.sourceKey)))changes.push({action:'uninstall',item});}
    const core=link.get(),inputs=[],byId=new Map();let observedDuplicates=0;
    if(core!==null&&core.getConsent()==='granted'){
      const deviceId=core.getDeviceId(), snapshot=store.getSnapshot();
      const eventsById=new Map(snapshot.events.map(event=>[event.eventId,event])),installIds=new Set(snapshot.inventory.installIds??[]);
      /** Already recorded, under its own id or under the id without a source that earlier versions gave it. That older id
       * is another plugin's only when the record it belongs to names another source.
       * @param {'install'|'uninstall'} action @param {import('../core/index.js').InventoryItem} item @param {string} eventId */
      const recorded=(action,item,eventId)=>{
        if(eventsById.has(eventId)||installIds.has(eventId))return true;
        const older=eventIdForLoader(deviceId,action,item.hanaRef,item.version),event=eventsById.get(older);
        return event?!event.sourceKey||event.sourceKey===item.sourceKey:installIds.has(older);
      };
      // A withheld/core-absent first scan still records inventory.last. On later consent,
      // current installs without a durable event must become reportable exactly once.
      // Count an existing install as an observed duplicate, but never replay the old
      // event into the store: updateInventory must remain free to prune terminal
      // events after the 90-day retention window. A carried-forward (skipped) record was not observed: no event.
      for(const item of items){if(carried.has(item.hanaRef))continue;const eventId=eventIdForLoader(deviceId,'install',item.hanaRef,item.version,item.sourceKey);if(recorded('install',item,eventId))observedDuplicates++;else if(!changes.some(change=>change.action==='install'&&change.item===item))changes.push({action:'install',item});}
      for(const {action,item} of changes){const {hanaRef,version,sourceKey}=item,eventId=eventIdForLoader(deviceId,action,hanaRef,version,sourceKey);if(recorded(action,item,eventId))continue;
        const fact=createUsageEvent({...(sourceKey?{sourceKey}:{}),deviceId,hanaRef,action,occurredAt:scannedAt,eventId,nonce:eventNonceFromBytes(randomBytes(16)),signature:null,source:'loader',sourcePlugin:null,evidenceRef:`${hanaRef}@${version}`});
        const event=fact.sourceKey?fact:signUsageEvent(core,fact);inputs.push(event);byId.set(eventId,{action,hanaRef,version});}
    }
    // Migration from the loader inventory (rc.26 and earlier): it recorded the whole composed platform. Its never-sent
    // install/uninstall events for packages that are not profile-installed bundles were never user installs; retract them.
    const legacy=(store.getSnapshot().inventory.last?.items??[]).some(item=>!item.entryId.startsWith(BUNDLE_ENTRY));
    // Only events never attempted (attempts 0, no code): an attempted-but-unconfirmed upload may already be on the server.
    const retract=legacy?[...new Set(store.getSnapshot().events.filter(event=>event.source==='loader'&&event.upload.state==='pending'&&event.upload.attempts===0&&event.upload.code===null&&!declared.has(event.hanaRef)).map(event=>event.hanaRef))]:[];
    const committed=await store.updateInventory(scannedAt,items,inputs,retract,bundled);lastScanAt=scannedAt;lastError=null;lastFailureKind=null;lastSkipped=skipped;return {scannedAt,events:committed.inserted.map(id=>byId.get(id)),duplicates:observedDuplicates+committed.duplicates,skipped,retracted:committed.dropped};
  }
  // Callers get one INVENTORY_FAILED; health keeps what actually failed: a Usage code as-is, anything else as
  // INVENTORY_FAILED with its bounded cause.
  function scan(){const run=tail.then(scanRaw).catch(error=>{
    if(error instanceof UsageError){lastError=error.code;if(error.code!=='INVENTORY_SOURCE_UNREADABLE')lastFailureKind=null;}
    else{lastError='INVENTORY_FAILED';lastFailureKind=causeOf(error);}
    note(lastError);throw new UsageError('INVENTORY_FAILED');});tail=run.then(()=>{},()=>{});return run;}
  // scan() records failure before a background caller observes its rejection.
  function backgroundScan(){void scan().then(()=>undefined,()=>undefined);}
  async function start(){
    // A missing plugin manager is reported in health and rescanned when the service appears; the timer still runs.
    try{return await scan();}finally{if(!closed&&timer===null){timer=setInterval(()=>{backgroundScan();},inventoryIntervalMs);timer.unref?.();}}
  }
  async function close(){if(closed)return;closed=true;for(const stop of stops)stop();if(timer!==null)clearInterval(timer);await tail;}
  return {scan,start,close,drain:()=>tail,health:()=>({available:lastScanAt!==null&&lastError===null,source:/** @type {const} */('plugin-manager'),lastScanAt,lastError,failureKind:lastFailureKind,skipped:lastSkipped.map(row=>({...row})),detail:SOURCE_DETAIL})};
}
