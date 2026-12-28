import {join} from 'node:path';
import {mkdir,rm} from 'node:fs/promises';
import {agentEventForFact,agentInstallEventForFact,agentSigningJSON} from '../core/agent-event.js';
import {atomicJSON,readJSON} from './store.mjs';
import {requestJSON} from './runtime.mjs';
import {refreshAgentCatalog} from './remote-catalog.mjs';
import {collectAgentCompute} from './compute.mjs';
import {collectSkillUse, pruneSessions} from './skill-log.mjs';
import {RESENDS_PER_ROUND,afterFailure,attempt,nextPause,paused,sendable} from './resend.mjs';

export async function uploadOnce(r,{now=Date.now(),request=(origin,path,init)=>requestJSON(origin,path,init,r.config.requestTimeoutMs),random=Math.random}={}) {
  let state=await r.call({operation:'state'});
  if(state.consent.state==='granted'&&state.consent.authorization==='website'){await r.call({operation:'syncOnboarding'});state=await r.call({operation:'state'});}
  if(state.consent.state!=='granted'||state.consent.authorization!=='website')return {state:'withheld',code:'CONSENT_WITHHELD'};
  if(!r.config.serverOrigin)return {state:'offline',code:'SERVER_ORIGIN_UNAVAILABLE'};
  const pausePath=join(r.agentHome,'upload-pause.json');let pause=await readJSON(pausePath,null);
  if(paused(pause,now))return {state:'waiting',code:pause.code,nextAttemptAt:new Date(pause.until).toISOString(),bound:true,websiteOrigin:r.config.websiteOrigin};
  // No downgrade: missing endpoint/protocol means stopped, never send new bytes to v1.
  const catalog=await refreshAgentCatalog(r,{now,request});
  await mkdir(r.agentHome,{recursive:true,mode:0o700});
  await atomicJSON(join(r.agentHome,'catalog.json'),catalog);
  await r.store.prune(catalog.settings,now);
  await pruneSessions(r,now-catalog.settings.backfillWindowDays*86400000);
  await collectSkillUse(r,state.consent.changedAt);
  await r.store.scheduleResends(now,random);
  const pending=await r.store.pending(catalog,now),eligible=await r.store.eligible(catalog,now);
  if(eligible.length===0 && !(await r.store.computeRows()).some(turn=>turn.events.some(row=>sendable(row.delivery,now))))return {state:'idle',code:null,settings:catalog.settings};
  await r.call({operation:'register'});
  const device=await r.call({operation:'state'});
  const consentId=device.consent.consentId;
  if(device.consent.state!=='granted'||device.consent.authorization!=='website'||consentId!==state.consent.consentId||typeof consentId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(consentId))throw new Error('AGENT_CONSENT_INVALID');
  const active=async()=>{const current=await r.call({operation:'state'});if(current.consent.state!=='granted'||current.consent.authorization!=='website'||current.consent.consentId!==consentId||current.deviceId!==device.deviceId)throw new Error('AGENT_CONSENT_CHANGED');};
  const current=wire=>wire.deviceId===device.deviceId&&wire.nonce.startsWith(`g${consentId}.`);
  let resends=0;
  const send=async(wire,mark,key,previous=null)=>{
    if(previous&&++resends>RESENDS_PER_ROUND)return;
    const body=JSON.stringify([wire]),path='/v2/usage/events';
    const headers=await r.call({operation:'signRequest',method:'POST',path,body});await active();
    const sent=attempt(previous,now,random);await mark(sent);
    const inflight=join(r.agentHome,'inflight');await mkdir(inflight,{recursive:true,mode:0o700});const marker=join(inflight,`${key}.json`);
    await atomicJSON(marker,{eventId:wire.eventId});
    let result;
    try{
    result=await request(r.config.serverOrigin,path,{method:'POST',headers:{...headers,origin:r.config.serverOrigin,'content-type':'application/json'},body});
    if(result?.durability!=='committed'||Object.keys(result).sort().join('|')!=='accepted|duplicates|durability|rejected'||!Number.isSafeInteger(result.accepted)||!Number.isSafeInteger(result.duplicates)||!Array.isArray(result.rejected)||result.accepted+result.duplicates+result.rejected.length!==1||result.accepted<0||result.duplicates<0)throw Error('AGENT_UPLOAD_RESPONSE_INVALID');
    if(result.rejected.length&&result.rejected[0].eventId!==wire.eventId)throw Error('AGENT_UPLOAD_RESPONSE_INVALID');
    }catch(error){
      const outcome=afterFailure(error,sent,now);await mark(outcome.delivery);
      if(outcome.delivery.state==='rejected')await rm(marker,{force:true});
      if(outcome.pause){pause=nextPause(pause,error,now,random);await atomicJSON(pausePath,pause);}
      throw error;
    }
    if(pause){pause=null;await rm(pausePath,{force:true});}
    const rejection=result.rejected[0],code=rejection?(/^[A-Z][A-Z0-9_]{0,79}$/.test(rejection.code)?rejection.code:'REJECTION_UNREADABLE'):null;
    await mark({state:rejection?'rejected':result.duplicates?'duplicate':'sent',code});await rm(marker,{force:true});
  };
  // New records first: an old one waiting its turn never holds them up.
  for(const row of pending.sort((a,b)=>Number(Boolean(a.delivery))-Number(Boolean(b.delivery)))) {
    const entry=(await r.store.rows()).find(item=>item.factId===row.factId);
    await active();
    if(!entry)throw new Error('AGENT_FACT_CHANGED');
    let wire=entry.wire;
    // Signed under another consent or for another plugin owner: it stays here, unsent, and the records after it go on.
    if(wire && (!current(wire)||wire.hanaRef!==row.hanaRef))continue;
    if(!wire) {
      const event=agentEventForFact(device.deviceId,{...entry,hanaRef:row.hanaRef},consentId);
      const {signature}=await r.call({operation:'sign',bytes:Buffer.from(agentSigningJSON(event),'utf8').toString('base64')});
      wire={...event,signature};
      wire=await r.store.freezeWire(row.factId,wire);
    }
    await send(wire,delivery=>r.store.mark(row.factId,delivery),row.factId,entry.delivery);
  }
  const firstByHana=new Map();
  for(const row of eligible.sort((a,b)=>a.occurredAt.localeCompare(b.occurredAt)||a.factId.localeCompare(b.factId)))if(!firstByHana.has(row.hanaRef))firstByHana.set(row.hanaRef,row);
  for(const row of firstByHana.values()){
    await active();
    const event=agentInstallEventForFact(device.deviceId,row,consentId),existing=await r.store.installState(event.eventId);
    if(!sendable(existing?.delivery,now))continue;
    let wire=existing?.wire;
    if(wire&&!current(wire))continue;
    if(!wire){const {signature}=await r.call({operation:'sign',bytes:Buffer.from(agentSigningJSON(event),'utf8').toString('base64')});wire=await r.store.freezeInstall(row.factId,{...event,signature});}
    if(wire)await send(wire,delivery=>r.store.markInstall(wire.eventId,delivery),wire.eventId,existing?.delivery);
  }
  if (eligible.some(row=>row.transcript) || (await r.store.computeRows()).some(turn=>turn.events.some(row=>sendable(row.delivery,now)))) {
    await active();
    const usageSettings = await request(r.config.serverOrigin,'/v1/usage/settings',{method:'GET'});
    await collectAgentCompute(r,{eligible,deviceId:device.deviceId,consentId,active,send,
      maxTokens:usageSettings?.computeMaxTokensPerEvent,now,cutoff:now-catalog.settings.backfillWindowDays*86400000});
  }
  return {state:'idle',code:null,bound:true,websiteOrigin:r.config.websiteOrigin,settings:catalog.settings};
}
