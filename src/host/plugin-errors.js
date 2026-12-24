// @ts-check
import {createRequire} from 'node:module';
import {PluginErrorStore,PLUGIN_ERROR_NOTICE,pluginErrorWire} from '../core/index.js';

const PATH='/v1/usage/plugin-errors',CYCLE=60000;

/** Versions and system of this run. DSH's own version comes from the running host, never from our build.
 * @returns {Promise<import('../core/index.js').PluginErrorFacts>} */
export async function pluginErrorFacts(){
  // Named through a variable: the package's own types need declarations this repository does not install.
  const host='@deepseek-ai/dsh-app-boot',hostVersion=await import(host).then(boot=>boot.getDshRuntimeVersion()).catch(()=>null);
  return {hostVersion:hostVersion??null,pluginVersion:createRequire(import.meta.url)('../../package.json').version,
    os:process.platform==='darwin'?'mac':process.platform==='win32'?'windows':'linux'};
}

/** Error reports have their own file, queue and backoff. Nothing here can fail a caller, an install or a usage upload.
 * @param {{
 *  global:import('../core/index.js').PluginErrorPort|null,
 *  link:{get():import('./core-link.js').CoreService|null},
 *  facts:import('../core/index.js').PluginErrorFacts,
 *  settings:()=>import('./contracts.js').SharedUsageSettings|null,
 *  cards:(origin:string)=>Promise<ReadonlyMap<string,string|null>|null>,
 *  fetchImpl?:typeof fetch,now?:()=>number,
 * }} options */
export function createPluginErrors({global,link,facts,settings,cards,fetchImpl=fetch,now=Date.now}){
  /** @type {PluginErrorStore|null} */let store=null;
  try{if(global)store=new PluginErrorStore(global);}catch{/* an unreadable file switches only this feature off */}
  /** @type {ReturnType<typeof setInterval>|null} */let timer=null;
  let tail=Promise.resolve(),cancel=new AbortController(),failures=0,nextAt=0;
  const granted=()=>{try{return link.get()?.getConsent()==='granted';}catch{return false;}};
  const allowed=()=>store!==null&&store.confirmed()&&granted();
  /** @param {unknown} [after] seconds the server asked for */
  const later=after=>{failures++;const asked=Number(after);nextAt=now()+Math.max(Math.min(15,2**(failures-1))*60000,Number.isFinite(asked)?Math.min(asked,3600)*1000:0);};
  /** @param {unknown} input @returns {Promise<boolean>} whether it was kept */
  async function report(input){
    if(!store||!allowed())return false;
    try{return await store.record(input,facts,now(),granted);}catch{return false;}
  }
  async function send(){
    if(!store||!allowed()||now()<nextAt||store.halted(now()))return;
    const {signal}=cancel,core=link.get(),origin=core?.getServerOrigin()??null,policy=settings();
    if(!core||origin===null||!policy)return;
    const device=core.getDeviceId(),notice=store.getSnapshot().noticeVersion;
    const current=()=>!signal.aborted&&link.get()===core&&allowed()&&store?.getSnapshot().noticeVersion===notice&&core.getDeviceId()===device&&core.getServerOrigin()===origin;
    await store.prune(now(),policy.backfillWindowDays);
    let rows=store.waiting();
    if(!rows.length||typeof core.getSession==='function'&&core.getSession().registration!=='registered')return;
    if(rows.some(row=>row.sourceKey)){
      const table=await cards(origin);if(!current())return;
      if(table)await store.resolve(table);
      rows=store.waiting().filter(row=>!row.sourceKey);if(!rows.length)return;
    }
    const json=JSON.stringify({host:'dsh',consentId:null,noticeVersion:notice,reports:rows.map(pluginErrorWire)});
    if(!current())return;
    const signed=await core.signRequest({method:'POST',path:PATH,body:new TextEncoder().encode(json)});
    if(!current())return;
    const response=await fetchImpl(new URL(PATH,origin),{method:'POST',redirect:'error',credentials:'omit',headers:{...signed,'content-type':'application/json',origin},body:json,signal:AbortSignal.any([signal,AbortSignal.timeout(10000)])});
    const body=/** @type {{accepted?:unknown,updated?:unknown,durability?:unknown,error?:{code?:unknown}}|null} */(await response.json().catch(()=>null));
    if(!current())return;
    const code=body?.error?.code;
    if(response.status===200&&body?.durability==='committed'&&Number(body.accepted)+Number(body.updated)===rows.length){await store.sent(rows);failures=0;nextAt=0;return;}
    if(code==='USAGE_PLUGIN_ERROR_NOTICE_REQUIRED')return await store.refuse();
    if(code==='USAGE_PLUGIN_ERROR_DAILY_LIMIT')return await store.halt(now());
    // An older server has no such address; a batch it calls malformed will never pass either.
    if(response.status===404||response.status===400&&code!=='USAGE_CLOCK_SKEW')return await store.drop(rows);
    later(response.headers.get('retry-after'));
  }
  function runOnce(){const run=tail.then(send).catch(()=>later());tail=run;return run;}
  function start(){if(store&&timer===null){timer=setInterval(()=>{void runOnce();},CYCLE);timer.unref?.();}}
  /** Synchronous, so nothing leaves between the switch and the cleanup that follows. */
  function stop(){cancel.abort();cancel=new AbortController();if(timer!==null){clearInterval(timer);timer=null;}}
  /** Remove everything unsent and the confirmation. */
  async function clear(){stop();await tail;failures=0;nextAt=0;
    // A confirmation that could not be removed must not be used again.
    try{await store?.clear();}catch{store=null;}
  }
  /** @param {unknown} notice the explanation version the person confirmed, or null to stop */
  async function choose(notice){
    if(notice===null)await clear();
    else if(store&&granted()&&typeof notice==='string')await store.confirm(notice);
    if(granted())start();
    return state();
  }
  const state=()=>({available:store!==null&&store.getSnapshot().refusedVersion!==PLUGIN_ERROR_NOTICE,noticeVersion:PLUGIN_ERROR_NOTICE,confirmed:allowed()});
  return {report,runOnce,start,stop,clear,choose,state,drain:async()=>{await tail;await store?.drain();}};
}
