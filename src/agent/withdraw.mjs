import {join} from 'node:path';
import {mkdir,readdir,rm} from 'node:fs/promises';
import {atomicJSON,readJSON} from './store.mjs';
import {agentLock,senderLock} from './sender-lock.mjs';

const latestPending = value => ({consentId:value.consentId ?? null, ...(value.localUnlink ? {localUnlink:value.localUnlink} : {})});
const pendingUnlink = value => value?.state === 'sent' && value.localUnlink?.state === 'pending';

async function finishLocalUnlink(r, path, receipt) {
  if (!pendingUnlink(receipt)) return receipt;
  const {deviceId} = receipt.localUnlink;
  let localUnlink;
  try {
    const result = await r.call({operation:'forgetDevice',deviceId,consentId:receipt.consentId});
    if (result?.deviceId !== deviceId || result.forgotten !== true) throw new Error('AGENT_DEVICE_FORGET_UNCONFIRMED');
    localUnlink = {state:'removed',deviceId,websiteUrl:new URL('/me/devices',r.config.websiteOrigin).href};
  } catch (error) {
    localUnlink = {state:'failed',deviceId,code:safeCode(error)};
  }
  const next = {...receipt,localUnlink};
  await atomicJSON(path,next);
  return next;
}
const safeCode=error=>/^[A-Z][A-Z0-9_]{0,79}$/.test(error.message)?error.message:'AGENT_WITHDRAWAL_FAILED';
export async function finishWithdrawal(r) {
  const path=join(r.agentHome,'withdrawal.json');
  const current=await readJSON(path,null);
  if (current?.state === 'pending') {
    const collection=await agentLock(r.agentHome,'collection',r.config?.requestTimeoutMs ?? 10000);
    if(!collection)throw new Error('AGENT_COLLECTION_BUSY');
    try { if ((await readJSON(path,null))?.state === 'pending') await r.store.withdraw(); }
    finally { await collection(); }
  } else if (!pendingUnlink(current)) return current;
  const release=await senderLock(r.agentHome);
  if(!release)return {state:'pending',localDeleted:true,code:'UPLOAD_IN_PROGRESS'};
  try {
    const latest=await readJSON(path,null);
    if(latest?.state!=='pending')return await finishLocalUnlink(r,path,latest);
    let receipt;
    try {
      // Server tombstones the grant under the same lock as activation and ingest.
      const result=await r.call({operation:'withdraw', ...(latest.localUnlink ? {deviceId:latest.localUnlink.deviceId} : {})});
      let unknown=[];try{unknown=(await readdir(join(r.agentHome,'inflight'))).filter(name=>/^(?:[a-f0-9]{64}|[a-f0-9-]{36})\.json$/.test(name));}catch(error){if(error.code!=='ENOENT')throw error;}
      const committed=result&&Object.keys(result).sort().join('|')==='barrier|consentId|deletedEvents|state'&&result.barrier==='committed'&&result.state==='withdrawn'&&typeof latest.consentId==='string'&&result.consentId===latest.consentId&&Number.isSafeInteger(result.deletedEvents)&&result.deletedEvents>=0;
      let noDevice=false;
      if(result?.barrier==='no-device'&&unknown.length===0&&result.deletedEvents===0&&result.consentId===latest.consentId){const state=await r.call({operation:'state'});noDevice=state.deviceId===null&&state.consent.state==='withheld'&&state.consent.consentId===latest.consentId;}
      if(!committed&&!noDevice)throw new Error('AGENT_WITHDRAWAL_UNCONFIRMED');
      // A committed barrier also covers independent/late uploads; their local markers may now be removed.
      await rm(join(r.agentHome,'inflight'),{recursive:true,force:true});
      receipt={...latestPending(latest),state:'sent',deletedEvents:result.deletedEvents,consentId:result.consentId,barrier:result.barrier};
      await atomicJSON(path,receipt);
    } catch(error){const next={...latestPending(latest),state:'pending',code:safeCode(error)};await atomicJSON(path,next);return next;}
    return await finishLocalUnlink(r,path,receipt);
  }finally{await release();}
}
export async function beginWithdrawal(r,{deviceId}={}) {
  await mkdir(r.agentHome,{recursive:true,mode:0o700});
  const release=await agentLock(r.agentHome,'collection',r.config?.requestTimeoutMs ?? 10000);
  if(!release)throw new Error('AGENT_COLLECTION_BUSY');
  try {
    const path=join(r.agentHome,'withdrawal.json');
    const previous=await readJSON(path,null);
    if (deviceId !== undefined) {
      const state=await r.call({operation:'state'});
      if (state.canForgetDevice !== true) throw new Error('AGENT_DEVICE_FORGET_UNAVAILABLE');
      if (state.deviceId !== deviceId && (state.deviceId !== null || previous?.localUnlink?.deviceId !== deviceId)) {
        throw new Error('AGENT_DEVICE_CHANGED');
      }
      if (previous?.localUnlink?.deviceId === deviceId && previous.localUnlink.state === 'removed') return previous;
    }
    const stopped=await r.call({operation:'consent',state:'withheld'});
    const consentId=stopped.consent.consentId;
    const localUnlink=deviceId === undefined ? previous?.localUnlink : {state:'pending',deviceId};
    const sameReceipt=previous?.state === 'sent' && previous.consentId === consentId &&
      previous.localUnlink?.deviceId === localUnlink?.deviceId && localUnlink !== undefined;
    await atomicJSON(path,{...(sameReceipt ? previous : {state:'pending',consentId}), ...(localUnlink ? {localUnlink} : {})});
    await r.store.withdraw();
    await rm(join(r.agentHome,'preparation'),{recursive:true,force:true});
    await rm(join(r.agentHome,'onboarding.json'),{force:true});
  }
  finally{await release();}
  return await finishWithdrawal(r);
}
