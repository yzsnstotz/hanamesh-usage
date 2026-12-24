// @ts-check
import { createPublicKey, verify } from 'node:crypto';
import { PLUGIN_ERROR_NOTICE, signingJSON, validTargetRef, DEFAULT_EVENT_RETENTION_DAYS, DEFAULT_QUERY_LIMIT, MAX_QUERY_LIMIT } from '../core/index.js';

/** Read-only projection: one device, no signatures/nonces or raw source contents.
 * @param {import('./contracts.js').HealthSnapshot} health
 * @param {import('../core/index.js').UsageEvent[]} events
 * @param {import('./core-link.js').CoreService|null} core
 * @param {import('./contracts.js').UsagePolicy} [policy]
 * @param {import('./contracts.js').PluginErrorState} [pluginErrors]
 * @returns {import('./contracts.js').PanelSnapshot}
 */
export function projectUsagePanel(health, events, core, policy={eventRetentionDays:DEFAULT_EVENT_RETENTION_DAYS,queryLimit:DEFAULT_QUERY_LIMIT,maxQueryLimit:MAX_QUERY_LIMIT}, pluginErrors={available:false,noticeVersion:PLUGIN_ERROR_NOTICE,confirmed:false,stopping:false}) {
  let principalId=null, key=null;
  if(core!==null){
    try {const session=core.getSession();if(session.deviceId===health.deviceId&&validTargetRef(session.principalId))principalId=session.principalId;} catch {}
    try {
      const value=core.getPublicKey();
      if(/^[A-Za-z0-9_-]{43}$/.test(value)){
        const bytes=Buffer.from(value,'base64url');
        if(bytes.length===32&&bytes.toString('base64url')===value)key=createPublicKey({key:Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),bytes]),format:'der',type:'spki'});
      }
    } catch {}
  }
  const scoped=health.deviceId===null?[]:events.filter(e=>e.deviceId===health.deviceId);
  return {
    policy:{...policy},
    subject:{deviceId:health.deviceId,principalId,reason:health.deviceId===null?'DEVICE_UNAVAILABLE':principalId===null?'PRINCIPAL_UNAVAILABLE':null},
    consent:health.consent,core:health.core,total:scoped.length,withdrawal:health.withdrawal??null,
    outbox:{...health.outbox,pending:scoped.filter(e=>e.upload.state==='pending').length,sent:scoped.filter(e=>e.upload.state==='sent').length,duplicate:scoped.filter(e=>e.upload.state==='duplicate').length,rejected:scoped.filter(e=>e.upload.state==='rejected').length},failures:{...health.failures},inventory:{...health.inventory},filtered:{...health.filtered},pluginErrors:{...pluginErrors},
    events:scoped.map(event=>{
      /** @type {import('./contracts.js').PanelEvent['signature']} */
      let signature={state:'unknown',code:event.signature===null?'SIGNATURE_MISSING':'SIGNER_KEY_UNAVAILABLE'};
      if(event.signature!==null&&key!==null){
        try {
          const bytes=Buffer.from(event.signature,'base64url');
          const valid=bytes.length===64&&bytes.toString('base64url')===event.signature&&verify(null,Buffer.from(signingJSON(event)),key,bytes);
          signature={state:valid?'success':'failure',code:valid?null:'SIGNATURE_INVALID'};
        } catch {signature={state:'failure',code:'SIGNATURE_INVALID'};}
      }
      return {eventId:event.eventId,deviceId:event.deviceId,hanaRef:event.hanaRef,action:event.action,occurredAt:event.occurredAt,source:event.source,...(event.action==='compute'?{tokens:event.tokens??null}:{}),sourcePlugin:event.sourcePlugin,evidenceRef:event.evidenceRef,signature,upload:{...event.upload}};
    }),
  };
}
