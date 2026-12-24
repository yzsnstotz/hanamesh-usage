// @ts-check
import { UsageError, UsageStore, EventStore, commitAfterSource, computeForTerminal, createUsageEvent, eventIdForSeat, eventNonceForSeat, projectTerminal, DEFAULT_EVENT_RETENTION_DAYS, DEFAULT_QUERY_LIMIT, MAX_QUERY_LIMIT } from '../core/index.js';
import {bundleSourceKey} from '../core/source-cards.js';
import { computeKey, splitComputeUsage } from '../core/compute.js';
import { computeEventForTurn } from '../core/compute-event.js';
import { signUsageEvent } from './core-link.js';
import { mountTransport } from './transport.js';
import { createRecordSeat } from './record.js';
import { createUsageReporter } from './upload.js';
import { createPluginErrors } from './plugin-errors.js';
import { createInventory } from './inventory.js';
import { commandPackage } from './command-source.js';
import { mountStartupObservers } from './startup-observers.js';
import { createPageFacts } from './page-facts.js';
import { ownedByProfileBundle } from './page-source.js';
import { HOST_VERSIONS } from './pins.js';
import { projectUsagePanel } from './panel.js';
import { readContributions } from './contributions.js';

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{global: import('../core/index.js').GlobalPort, close(): Promise<void>}} domain
 * @param {{global: import('../core/index.js').EventGlobalPort, close(): Promise<void>}} eventDomain
 * @param {Required<import('./contracts.js').Config>} config
 * @param {{status(): 'absent'|'incompatible'|'present',get(): import('./core-link.js').CoreService|null,onChange(listener:(status:'absent'|'incompatible'|'present',core:import('./core-link.js').CoreService|null)=>void):()=>void,close():void}} coreLink
 * @param {ReturnType<typeof mountStartupObservers>} [observers]
 * @param {{global:import('../core/index.js').PluginErrorPort,stopMark?:import('../core/index.js').PluginErrorStopPort|null,close():Promise<void>,facts:import('../core/index.js').PluginErrorFacts}|null} [errorDomain]
 */
export function mountUsage(ctx, domain, eventDomain, config, coreLink, observers, errorDomain = null) {
  /** Only an observer made here is closed here; the plugin's own outlives a reload of the services below it. */
  const ownObservers=observers?null:mountStartupObservers(ctx,config.maxPending),observed=observers??/** @type {NonNullable<typeof ownObservers>} */(ownObservers);
  const eventRetentionDays=config.eventRetentionDays??DEFAULT_EVENT_RETENTION_DAYS,queryLimit=config.queryLimit??DEFAULT_QUERY_LIMIT;
  const store = new UsageStore(domain.global, config.maxRecords, queryLimit);
  const eventStore = new EventStore(eventDomain.global, config.maxEvents, Date.now, eventRetentionDays, queryLimit);
  /** @type {Map<string, {jobs: number}>} */
  const pending = new Map();
  /** @type {Record<string, number>} */
  const failures = {};
  let closing = false;
  let recoveryComplete = false;
  let jobs = Promise.resolve();
  let accepted=0,collectionFailed=false;
  /** Observations deliberately not recorded because no bundle the person installed owns them (platform commands/pages). */
  const filtered={commands:0,pages:0};
  const coreState=()=>{
    const core=coreLink.get();if(core===null)return {core:null,deviceId:null,consent:/** @type {const} */('unknown')};
    try{return {core,deviceId:core.getDeviceId(),consent:core.getConsent()};}catch{return {core:null,deviceId:null,consent:/** @type {const} */('unknown')};}
  };
  /** When recording was last switched on or off; undefined when Core cannot say. */
  const consentSince=()=>{try{return coreLink.get()?.getConsentChangedAt?.();}catch{return undefined;}};
  let consentEpoch = 1;
  const tools = observed.connectTools(() => coreState().consent === 'granted' ? consentEpoch : 0);
  /** @typedef {NonNullable<ReturnType<typeof tools.observe>>} Attribution */
  /** Bounded code-only diagnostics: never print raw errors, sessions or payloads. @param {unknown} error */
  const note = (error) => {
    collectionFailed=true;
    const allowed = ['CAPACITY_REACHED','SOURCE_IDENTITY_CONFLICT','NO_DURABILITY_LISTENER','SOURCE_NOT_DURABLE','QUEUE_FULL','BINDING_ID_MISMATCH','INVALID_SOURCE_ID','INVALID_DECLARATION','EVENTS_CAPACITY_REACHED','EVENT_IDENTITY_CONFLICT','DERIVE_FAILED','INVENTORY_ENTRY_UNREADABLE','INVENTORY_FAILED','INVENTORY_PACKAGE_UNRESOLVED','INVENTORY_PACKAGE_INVALID','INVENTORY_PACKAGE_READ_FAILED','COMMAND_SOURCE_INVALID','COMMAND_SOURCE_UNAVAILABLE','COMMAND_SOURCE_UNREADABLE','COMMAND_SOURCE_OWNER_NOT_FOUND','COMMAND_SOURCE_OWNER_INVALID','PAGE_SOURCE_UNREADABLE','INVALID_COMPUTE_USAGE'];
    const code = error instanceof UsageError && allowed.includes(error.code) ? error.code : 'OBSERVATION_FAILED';
    failures[code] = (failures[code] ?? 0) + 1;
  };
  /**
   * @param {import('@deepseek-ai/dsh-session').SessionId} id
   * @param {import('@deepseek-ai/dsh-session').SessionEvent<'turn/end'>} expected
   */
  async function verifyTerminal(id, expected) {
    const handle = await ctx.sessionPersistence.open(id, 'read');
    try {
      const read = await handle.read(expected.seq, 1);
      const actual = read.events[0];
      if (!actual || actual.type !== 'turn/end' || actual.seq !== expected.seq || actual.time !== expected.time || actual.data.turn !== expected.data.turn || actual.data.reason.kind !== expected.data.reason.kind) throw new UsageError('SOURCE_NOT_DURABLE');
    } finally { await handle.close(); }
  }
  /**
   * @param {import('../core/index.js').SessionObservation} session
   * @param {import('../core/index.js').EventObservation} end
   * @param {import('../core/index.js').Declaration} record
   * @param {Attribution} attribution
   */
  async function recordCompute(session, end, record, attribution) {
    const original = coreState();
    if (attribution.epoch !== consentEpoch || !original.core || !original.deviceId || original.consent !== 'granted'
      || record.time.endedAt.state !== 'reported') return;
    const compute = computeForTerminal(session,end,record);
    if (!compute) return;
    const plugins = new Set();
    for (const source of attribution.owners) {
      const hanaRef = commandPackage(ctx,source,code=>note(new UsageError(code)));
      if (hanaRef === null) continue;
      const owner = await ownedByProfileBundle(/** @type {any} */(ctx.get('pluginManager')),source);
      if (owner === hanaRef) plugins.add(hanaRef);
    }
    const current = coreState();
    if (closing || attribution.epoch !== consentEpoch || original.core !== current.core
      || original.deviceId !== current.deviceId || current.consent !== 'granted') return;
    const occurredAt = new Date(record.time.endedAt.value).toISOString();
    const turnKey = computeKey('dsh',session.sessionId,record.execution.turn);
    const {deviceId,core} = original;
    const events = [];
    for (const share of splitComputeUsage(compute,[...plugins])) {
      const {hanaRef} = share;
      const eventId = eventIdForSeat(deviceId,hanaRef,'compute-use:dsh:' + turnKey);
      const use = {deviceId,hanaRef,action:/** @type {const} */('use'),occurredAt,eventId,
        nonce:eventNonceForSeat(eventId),signature:null,source:/** @type {const} */('session-log'),sourcePlugin:hanaRef,evidenceRef:null};
      let event;
      try { event = computeEventForTurn({...use,channel:'dsh'},turnKey,occurredAt,share.compute); }
      catch (error) { if (error instanceof UsageError && error.code === 'INVALID_COMPUTE_USAGE') { note(error); continue; } throw error; }
      const key=await resolveSource(hanaRef);
      const local=key?{sourceKey:key}:{};
      const fact=createUsageEvent({...use,...local});
      events.push(key?fact:signUsageEvent(core,fact));
      const shareEvent=createUsageEvent({...local,
        ...use,action:'compute',eventId:event.eventId,nonce:event.nonce,compute:event.compute,tokens:share.compute.totalTokens??null,
      });
      events.push(key?shareEvent:signUsageEvent(core,shareEvent));
    }
    if (events.length&&!closing&&attribution.epoch===consentEpoch&&coreState().deviceId===deviceId&&coreState().consent==='granted')await eventStore.putBatch(events);
  }
  /** @param {import('@deepseek-ai/dsh-session').Session} session @param {number} [through] @param {Attribution} [attribution] */
  async function observeLive(session,through=Infinity,attribution) {
    const events = session.snapshotEvents().filter(event=>event.seq<=through);
    /** @type {import('../core/index.js').SessionObservation} */
    const input = {
      sessionId: session.id, events, inheritedEventCount: session.inheritedEventCount,
      ...(session.header.parentSession ? { parentSession: session.header.parentSession } : {}),
      sampleKind: 'runtime_observation', hostVersions: HOST_VERSIONS,
    };
    /** @type {Promise<void> | undefined} */
    let flush;
    for (const end of events) {
      if (end.type !== 'turn/end' || !session.isOwnSeq(end.seq)) continue;
      const record = projectTerminal(input, end);
      await commitAfterSource(async () => {
        flush ??= ctx.sessions.flush(session).then(participated => {
          if (!participated) throw new UsageError('NO_DURABILITY_LISTENER');
        });
        await flush;
        await verifyTerminal(session.id, end);
      }, async () => await store.put(record));
      if (attribution?.seq === end.seq) await recordCompute(input,end,record,attribution);
    }
  }
  /** @param {import('@deepseek-ai/dsh-session').SessionId} id */
  async function observeCold(id) {
    const live = ctx.sessions.get(id);
    if (live) return await observeLive(live);
    const handle = await ctx.sessionPersistence.open(id, 'read');
    try {
      const { events } = await handle.read();
      /** @type {import('../core/index.js').SessionObservation} */
      const input = { sessionId: id, events, inheritedEventCount: handle.inheritedEventCount,
        ...(handle.header.parentSession ? { parentSession: handle.header.parentSession } : {}),
        sampleKind: 'runtime_observation', hostVersions: HOST_VERSIONS };
      for (const end of events) {
        if (end.type !== 'turn/end' || end.seq < handle.inheritedEventCount) continue;
        const record = projectTerminal(input, end);
        await commitAfterSource(async () => {
          // flush() is the published persistence barrier; read() alone is not one.
          await ctx.sessionPersistence.flush();
          await verifyTerminal(id, end);
        }, async () => await store.put(record));
      }
    } finally { await handle.close(); }
  }
  /** @param {import('@deepseek-ai/dsh-session').Session} session @param {Attribution} [attribution] */
  function schedule(session,attribution) {
    if (closing) return;
    const existing = pending.get(session.id);
    if (!existing&&pending.size >= config.maxPending) { note(new UsageError('QUEUE_FULL')); recoveryComplete = false; return; }
    // Every accepted notification has an immutable queue edge and original
    // session-sequence boundary. Later notifications cannot extend its work.
    let through;
    try{through=session.snapshotEvents().reduce((last,event)=>Math.max(last,event.seq),-1);}catch(error){note(error);recoveryComplete=false;return;}
    const item = existing??{jobs:0};item.jobs++;
    pending.set(session.id, item);
    accepted++;
    jobs = jobs.then(async () => {
      if(!closing)await observeLive(session,through,attribution);
    }).catch(error => { note(error); recoveryComplete = false; }).finally(() => { item.jobs--;if(item.jobs===0)pending.delete(session.id); });
  }
  // Callbacks are synchronous notifications; all async failures are observed by jobs.
  const stopCreated = ctx.on('agent/created', ({ agent }) => { schedule(agent.session); return undefined; });
  /** @param {string} name */
  async function resolveSource(name){
    const manager=/** @type {{listBundles?():Promise<{name:string,installed:boolean,source?:unknown}[]>}|undefined} */(ctx.get('pluginManager'));
    if(!manager?.listBundles)return undefined;
    return bundleSourceKey(await manager.listBundles(),name);
  }
  const recordSeat=createRecordSeat({store:eventStore,resolveSource,getConsent:()=>{const value=coreState().consent;if(value==='unknown')throw new UsageError('CORE_UNAVAILABLE');return value;},getDeviceId:()=>coreState().deviceId,signEvent:event=>{const core=coreLink.get();if(core===null)throw new UsageError('CORE_UNAVAILABLE');return signUsageEvent(core,event);}});
  /** @param {import('./contracts.js').RecordInput} input */
  function record(input){
    if(closing)return Promise.resolve({disposition:/** @type {const} */('rejected'),code:'RECORD_FAILED'});
    accepted++;
    const run=jobs.then(async()=>{const result=await recordSeat(input);if(result.disposition==='rejected')collectionFailed=true;return result;});
    jobs=run.then(()=>{},error=>{note(error);});return run;
  }
  // A command success is a Host-observed operation, never a browser claim or a GUI-open assertion.
  const recordCommand=(/** @type {import('./startup-observers.js').CommandFact} */item)=>{
    if(closing||coreState().consent!=='granted')return;
    if(item.source===null){failures.COMMAND_SOURCE_OWNER_NOT_FOUND=(failures.COMMAND_SOURCE_OWNER_NOT_FOUND??0)+1;return;}
    const hanaRef=commandPackage(ctx,item.source,code=>note(new UsageError(code)));if(hanaRef===null)return;
    const observedAt=new Date(item.occurredAt);if(!Number.isFinite(observedAt.getTime()))return;
    const occurredAt=observedAt.toISOString();
    const idempotencyKey=`command:${item.commandId}:succeeded`;
    const source=item.source;
    accepted++;
    jobs=jobs.then(async()=>{
      // Same rule as page opens: only a command owned by a bundle the person installed counts as plugin use.
      // The credited package must be the owning bundle itself (a bundle row naming another package's module is not that package's use).
      let owner=null;try{owner=await ownedByProfileBundle(/** @type {any} */(ctx.get('pluginManager')),source);}catch{note(new UsageError('COMMAND_SOURCE_UNREADABLE'));return;}
      if(owner!==hanaRef){filtered.commands++;return;}
      const result=await recordSeat({hanaRef,action:'use',occurredAt,idempotencyKey,sourcePlugin:hanaRef});if(result.disposition==='rejected')note(new UsageError(result.code??'RECORD_FAILED'));}).catch(note);
  };
  /** What ended earlier waits until Core can say whether, and since when, recording is on. */
  let commandsConnected=false;
  const stopEvent = ctx.on('session/event', (session, event) => {
    const attribution = tools.observe(session,event);
    if (event.type === 'turn/end') schedule(session, attribution);
  });
  const pages=createPageFacts(ctx,()=>!closing&&coreState().consent==='granted',(input,allowed)=>{
    accepted++;
    const run=jobs.then(async()=>{const result=allowed()?await recordSeat(/** @type {import('./contracts.js').RecordInput} */(input)):{disposition:/** @type {const} */('rejected')};if(result.disposition==='rejected')collectionFailed=true;return result;});jobs=run.then(()=>{}).catch(note);return run;
  },config.maxPending,code=>note(new UsageError(code)),()=>{filtered.pages++;});
  const stopPages=ctx.inject(['typertGateway'],async child=>{
    const {mountPagesRemote}=await import('./pages-remote.js');
    return mountPagesRemote(child,pages);
  });
  const reporter=createUsageReporter({store:eventStore,link:coreLink,uploadIntervalMs:config.uploadIntervalMs,uploadBatchSize:config.uploadBatchSize,onProblem:errorCode=>{void errors.report({errorCode,stage:'upload'});}});
  const errors=createPluginErrors({global:errorDomain?.global??null,stopMark:errorDomain?.stopMark??null,link:coreLink,facts:errorDomain?.facts??{hostVersion:null,pluginVersion:null,os:'linux'},settings:()=>reporter.health().settings,cards:reporter.cardTable});
  const inventory=createInventory({ctx,store:eventStore,link:coreLink,inventoryIntervalMs:config.inventoryIntervalMs,note:code=>note(new UsageError(code)),onProblem:problem=>errors.report({...problem,stage:'load'})});
  /** @type {(()=>void)|null} */let stopConsent=null;
  /** @param {'absent'|'incompatible'|'present'} status @param {import('./core-link.js').CoreService|null} core */
  const attachCore=(status,core)=>{
    consentEpoch++;tools.reset();pages.revoke();stopConsent?.();stopConsent=null;
    if(status!=='present'||core===null){reporter.stop();errors.stop();return;}
    if(!commandsConnected){commandsConnected=true;if(observed.connectCommands(recordCommand,consentSince())&&coreState().consent==='granted')note(new UsageError('QUEUE_FULL'));}
    const discardRetired=()=>core.isDeviceRetired?eventStore.discardRetiredDevices(core.isDeviceRetired):Promise.resolve();
    stopConsent=core.onConsentChange((state,changedAt)=>{
      consentEpoch++;tools.reset();pages.revoke();if(state==='withheld'){reporter.stop();errors.stop();}accepted++;
      const deviceId=coreState().deviceId;
      const revoked=!!deviceId&&core.isDeviceRetired?.(deviceId);
      jobs=jobs.then(async()=>{
        // Unsent error reports go first, then the server is told that usage is off.
        if(revoked||state==='withheld')await errors.clear();
        if(revoked){await reporter.drain();await discardRetired();return;}
        if(state==='withheld'){await reporter.withdraw(changedAt,deviceId);return;}
        await discardRetired();
        await eventStore.signPending(event=>signUsageEvent(core,event));
        try{await inventory.scan();}catch{note(new UsageError('INVENTORY_FAILED'));}
        await reporter.grant();errors.start();
      }).catch(error=>note(error));
    });
    // A scan that ran before Core attached recorded the inventory without events; with consent already granted, rescan
    // so current profile installs become reportable (same as on a later grant).
    jobs=jobs.then(async()=>{if(core.getConsent()==='granted')errors.start();else await errors.clear();await discardRetired();await eventStore.signPending(event=>signUsageEvent(core,event));if(core.getConsent()==='granted'){try{await inventory.scan();}catch{note(new UsageError('INVENTORY_FAILED'));}}reporter.start();}).catch(error=>note(error));
  };
  const stopCore=coreLink.onChange(attachCore);attachCore(coreLink.status(),coreLink.get());
  const api = {
    /** @param {import('../core/index.js').Filter} [filter] */
    query: (filter = {}) => store.query(filter),
    /** @param {import('../core/index.js').Filter} [filter] */
    export: (filter = {}) => {
      if (!config.allowExport) throw new UsageError('EXPORT_DISABLED');
      return store.export(filter);
    },
    /** @param {{state?: import('../core/index.js').UploadState, limit?: number, after?: string}} [filter] */
    events: (filter = {}) => eventStore.query(filter),
    record,
    async observeCollection(){
      if(closing)return {state:/** @type {const} */('failed'),code:/** @type {const} */('USAGE_UNAVAILABLE'),through:null,events:[],health:null};
      const through=accepted,work=jobs,send=reporter.drain(),scan=inventory.drain().then(()=>inventory.health().lastError!==null);
      await work;
      // Capture membership before waiting on the already-started sender. Later
      // records may complete in the meantime but do not belong to this boundary.
      const ids=eventStore.getSnapshot().events.map(event=>event.eventId),failed=collectionFailed;
      const scanFailed=await scan;await send;
      if(closing)return {state:/** @type {const} */('failed'),code:/** @type {const} */('USAGE_UNAVAILABLE'),through:null,events:[],health:null};
      const events=eventStore.getSnapshot().events.filter(event=>ids.includes(event.eventId)).map(event=>reporter.delivery(event));
      const health=api.health(),localFailure=health.outbox.lastError==='UPLOAD_STATE_PERSIST_FAILED';
      return {state:/** @type {'processed'|'failed'} */(failed||scanFailed||localFailure?'failed':'processed'),code:/** @type {'COLLECTION_FAILED'|null} */(failed||scanFailed||localFailure?'COLLECTION_FAILED':null),through,events,health};
    },
    remote: () => reporter.readRemote(),
    /** @type {import('./contracts.js').UsageService['contributions']} */
    contributions: (cursor,signal) => readContributions(coreLink.get(),cursor,fetch,Date.now,signal),
    panel: () => projectUsagePanel(api.health(),eventStore.getSnapshot().events,coreLink.get(),{eventRetentionDays,queryLimit,maxQueryLimit:MAX_QUERY_LIMIT},errors.state()),
    /** @type {import('./contracts.js').UsageService['reportPluginError']} */
    reportPluginError: input => errors.report({errorCode:input?.errorCode,stage:input?.stage,hanaId:input?.hanaId}),
    /** @type {import('./contracts.js').UsageService['choosePluginErrors']} */
    choosePluginErrors: notice => errors.choose(notice),
    health: () => {
      if(closing)throw new UsageError('USAGE_UNAVAILABLE');
      const current=coreState(),outbox=reporter.health(),{available,source,lastScanAt,lastError,failureKind,skipped,detail}=inventory.health();
      return { pending: pending.size, recoveryComplete, failures: { ...failures }, consent:current.consent, core:coreLink.status(), deviceId:current.deviceId, outbox, withdrawal:eventStore.getSnapshot().withdrawal, inventory:{available,source,lastScanAt,lastError,failureKind,skipped,detail}, filtered:{...filtered} };
    },
    async drain() { await jobs; await inventory.drain(); await reporter.drain(); await errors.drain(); await store.drain(); await eventStore.drain(); },
    async reconcile() {
      if (closing) throw new UsageError('STORE_CLOSED');
      const run = jobs.then(async () => {
        let complete = true;
        for (const snapshot of await ctx.sessionPersistence.list()) {
          if (closing) { complete = false; break; }
          try { await observeCold(snapshot.header.id); }
          catch (error) { note(error); complete = false; }
        }
        // Include just-created live sessions not yet materialized in list().
        for (const session of ctx.sessions.list()) {
          if (closing) { complete = false; break; }
          try { await observeLive(session); }
          catch (error) { note(error); complete = false; }
        }
        recoveryComplete = complete;
      });
      jobs = run.catch(error => { note(error); recoveryComplete = false; });
      await run;
    },
  };
  ctx.provide('hanameshUsage', api);
  // CLI-only hosts still record locally. This child mounts only when Connection exists.
  ctx.inject(['connection'], child => { mountTransport(child, api); });
  const ready = Promise.all([
    api.reconcile().catch(error => { note(error); recoveryComplete = false; }),
    inventory.start().catch(() => { note(new UsageError('INVENTORY_FAILED')); }),
  ]).then(()=>{});
  return {
    api, ready, pages,
    async close() {
      if (closing) return;
      closing = true;
      stopEvent(); stopCreated();tools.close();observed.disconnectCommands();ownObservers?.close();pages.close();await stopPages.dispose();stopCore();stopConsent?.();reporter.stop();errors.stop();coreLink.close();
      try { await jobs; await inventory.close(); await reporter.drain(); await errors.close(); await store.close(); await eventStore.drain(); }
      finally { await Promise.all([domain.close(),eventDomain.close(),errorDomain?.close()]); }
    },
  };
}
