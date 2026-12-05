// @ts-check
const path='/v1/usage/me/contributions';
const actions=/** @type {const} */(['install','open','use','uninstall']);
const count=(/** @type {unknown} */ value)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;

/**
 * Read a page of completed UTC days. Partial days cannot always be recovered from server rollups.
 * @param {import('./core-link.js').CoreService|null} core
 * @param {string|null} cursor
 * @param {typeof fetch} fetchImpl
 * @param {()=>number} now
 * @param {AbortSignal} [signal]
 * @returns {Promise<import('./contracts.js').ContributionPage|null>}
 */
export async function readContributions(core,cursor,fetchImpl,now,signal) {
  try {
    if(!core||core.getConsent()!=='granted'||signal?.aborted)return null;
    const deviceId=core.getDeviceId();
    const origin=core.getServerOrigin();
    if(!deviceId||!origin)return null;
    const requestSignal=AbortSignal.any([AbortSignal.timeout(8000),...(signal?[signal]:[])]);
    const authorized=()=>!requestSignal.aborted&&core.getConsent()==='granted'&&
      core.getServerOrigin()===origin&&core.getDeviceId()===deviceId;
    const day=86_400_000;
    const end=Math.floor(now()/day)*day;
    const split=cursor?.indexOf('~')??-1;
    const lastDay=split<0?end:Number(cursor?.slice(0,split));
    if(!Number.isSafeInteger(lastDay)||lastDay%day!==0||lastDay>end||lastDay<end-day)return null;
    const from=new Date(lastDay-30*day).toISOString(),to=new Date(lastDay).toISOString();
    const url=new URL(path,origin);
    url.search=new URLSearchParams({from,to,limit:'100',...(split<0?{}:{after:cursor?.slice(split+1)??''})}).toString();
    const headers=await core.signRequest({method:'GET',path,body:null});
    if(!authorized())return null;
    const response=await fetchImpl(url,{headers:{...headers,origin},redirect:'error',signal:requestSignal});
    if(!response.ok||!authorized())return null;
    const value=await response.json();
    if(!authorized()||value?.availability!=='available'||value.window?.from!==from||value.window?.to!==to||typeof value.bound!=='boolean'
      ||!count(value.deviceCount)||!Array.isArray(value.byHana)||(value.nextAfter!==null&&typeof value.nextAfter!=='string'))return null;
    /** @type {import('./contracts.js').ContributionPage['rows']} */
    const rows=[];
    for(const row of value.byHana){
      if(typeof row?.hanaRef!=='string'||!count(row.devices)||!actions.every(key=>count(row.actions?.[key])))return null;
      const {install,open,use,uninstall}=row.actions;
      rows.push({hanaRef:row.hanaRef,devices:row.devices,actions:{install,open,use,uninstall}});
    }
    const next=value.nextAfter===null?null:lastDay+'~'+value.nextAfter;
    if(next!==null&&next===cursor)return null;
    return {scope:value.bound?'account':'device',rows,next};
  } catch { return null; }
}
