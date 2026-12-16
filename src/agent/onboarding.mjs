import {join} from 'node:path';
import {mkdir,rm} from 'node:fs/promises';
import {readJSON,atomicJSON} from './store.mjs';
import {agentLock} from './sender-lock.mjs';
import {beginWithdrawal,finishWithdrawal} from './withdraw.mjs';

// Unknown device, or a known device without this consent row.
const notRegistered=new Set(['USAGE_AUTH_REQUIRED','CORE_AGENT_ONBOARDING_UNCONFIRMED']);
export async function localRecordingEnabled(r,state=null){
 const core=state ?? await r.call({operation:'state'});
 const withdrawal=await readJSON(join(r.agentHome,'withdrawal.json'),null);
 if(withdrawal&&!(withdrawal.state==='sent'&&core.consent.state==='granted'))return false;
 if(core.consent.state==='granted')return true;
 if(core.consent.changedAt!==null)return false;
 if(core.agentProtocolVersion!==2)throw Error('AGENT_CORE_CAPABILITY_REQUIRED');
 return true;
}
/** The user asked to bind again after unlinking. The withdrawal finishes first, which also clears older local records. */
async function reopen(r){
 const release=await agentLock(r.agentHome,'reopen',r.config.requestTimeoutMs);if(!release)throw Error('AGENT_REOPEN_BUSY');
 try{
  const core=await r.call({operation:'state'});if(await localRecordingEnabled(r,core))return;
  const path=join(r.agentHome,'withdrawal.json'),saved=await readJSON(path,null);
  // Without a receipt the website closed it, or an unlink stopped half way.
  const receipt=saved?await finishWithdrawal(r):await beginWithdrawal(r);
  if(receipt.state!=='sent')throw Error(receipt.code??'AGENT_WITHDRAWAL_UNCONFIRMED');
  if(core.consent.changedAt!==null)await r.call({operation:'restartOnboarding',consentId:receipt.consentId});
  await rm(path,{force:true}); // Last: while it is there recording stays off, so an interrupted reopen can be repeated.
 }finally{await release();}
}
/** Only an explicit request from the user passes `reopen`; background work and reminders never do. */
export async function refreshOnboarding(r,{link=false,reopen:again=false}={}){
 let core=await r.call({operation:'state'});
 if(again&&!await localRecordingEnabled(r,core)){await reopen(r);core=await r.call({operation:'state'});}
 if(!await localRecordingEnabled(r,core))return {state:'closed'};
 if(core.consent.state==='granted'&&core.consent.authorization==='website'){
  await r.call({operation:'syncOnboarding'});await mkdir(r.agentHome,{recursive:true,mode:0o700});await atomicJSON(join(r.agentHome,'onboarding.json'),{state:'active'});return {state:'active'};
 }
 if(core.agentProtocolVersion!==2)throw Error('AGENT_CORE_CAPABILITY_REQUIRED');
 let registered=true;
 if(core.consent.consentId){
  let synced=null;
  // The local pair is written before the server confirms it, so an interrupted first attempt must register again.
  try{synced=await r.call({operation:'syncOnboarding'});}catch(error){if(!core.deviceId||!notRegistered.has(error.message))throw error;registered=false;}
  if(synced?.consent.state==='granted'&&synced.consent.authorization==='website'){await mkdir(r.agentHome,{recursive:true,mode:0o700});await atomicJSON(join(r.agentHome,'onboarding.json'),{state:'active'});return {state:'active'};}
  // A committed device binding stops reminders even if the later usage audit is still pending.
  if(synced?.onboarding?.binding){await mkdir(r.agentHome,{recursive:true,mode:0o700});await atomicJSON(join(r.agentHome,'onboarding.json'),{state:'bound-pending-audit'});return {state:'bound-pending-audit'};}
 }
 const cached=await readJSON(join(r.agentHome,'onboarding.json'),null);
 if(!link&&registered&&cached?.url)return cached;
 const result=await r.call({operation:'prepareOnboarding'});
 if(typeof result.url!=='string'||typeof result.expiresAt!=='string'||result.deviceId!==core.deviceId&&core.deviceId!==null)throw Error('AGENT_ONBOARDING_UNCONFIRMED');
 const url=new URL(result.url);if(url.origin!==r.config.websiteOrigin||url.pathname!=='/me/bind'||url.searchParams.get('flow')!=='agent')throw Error('AGENT_ONBOARDING_UNCONFIRMED');
 const next={...result,state:'pending'};await mkdir(r.agentHome,{recursive:true,mode:0o700});await atomicJSON(join(r.agentHome,'onboarding.json'),next);return next;
}
