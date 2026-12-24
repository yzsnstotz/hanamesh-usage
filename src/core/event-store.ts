import { UsageError } from './privacy.js';
import { canonicalJSON } from './canonical.js';
import { safeMetadata } from './privacy.js';
import { validateEvent, validateStoredEvent, hasLegacyNonce, type UsageEvent, type UploadState } from './events.js';
import { eventIdForLoader } from './identity.js';
import { DEFAULT_EVENT_RETENTION_DAYS, DEFAULT_QUERY_LIMIT, DAY_MS, validateRetentionDays, validateQueryLimit } from './policy.js';

export interface WithdrawalState {
  requestedAt: string;
  deviceId: string;
  state: 'pending' | 'sent' | 'offline' | 'unconfirmed';
  attempts: number;
  deletedEvents: number | null;
  lastError: string | null;
}
export interface InventoryItem { sourceKey?:string; hanaRef: string; version: string; entryId: string; disabled: boolean }
export interface EventSnapshot {
  schemaVersion: 1;
  events: UsageEvent[];
  withdrawal: WithdrawalState | null;
  inventory: { last: { scannedAt: string; items: InventoryItem[] } | null; installIds?: string[] };
}
export interface EventGlobalPort { get(): EventSnapshot; set(value: EventSnapshot): Promise<void> }
/** Local storage admission DTO; public declarations stay independent of dev-only contracts. */
/** C-USAGE per-item host rejection, stored as `USAGE_EVENT_HOST_REJECTED[:REASON]`. */

export interface IngestBatchResult { accepted:number; duplicates:number; rejected:readonly {eventId:string;code:string;reason?:{code?:string;need?:string}}[]; durability:'committed'|'pending-host-commit' }

const terminal = new Set<UploadState>(['sent','duplicate','rejected']);
const isUnconfirmed=(event:UsageEvent)=>event.upload.state==='pending'&&['UPLOAD_ATTEMPT_UNCONFIRMED','USAGE_STORAGE_UNAVAILABLE'].includes(event.upload.code??'');
/** 去重身份：rc.7 起把归因两字段与回执纳入；同 eventId 不同归因/回执是 EVENT_IDENTITY_CONFLICT。 */
function identity(event: UsageEvent): string {
  if (event.compute) return canonicalJSON({
    deviceId:event.deviceId,hanaRef:event.hanaRef,action:event.action,occurredAt:event.occurredAt,
    source:event.source,sourcePlugin:event.sourcePlugin,evidenceRef:event.evidenceRef,
    compute:event.compute,tokens:event.tokens??null,
  });
  const receipt=event.receipt??null;
  return JSON.stringify([event.deviceId,event.hanaRef,event.action,event.occurredAt,event.source,event.sourcePlugin,event.evidenceRef,event.sourceHanaRef,event.targetRef,receipt===null?null:[receipt.providerId,receipt.model,receipt.count]]);
}
function validIso(value: unknown): value is string { const time=typeof value==='string'?Date.parse(value):NaN;return Number.isFinite(time)&&new Date(time).toISOString()===value; }
/** Public Core identities are hashes, not prose/credential metadata. The full
 * canonical base64url alphabet includes leading '-'/'_' and secret-like hash
 * substrings. Keep previously admitted local fixture identifiers unchanged. */
function validDeviceId(value:unknown):value is string {
  return typeof value==='string'&&(/^[A-Za-z0-9_-]{43}$/.test(value)
    &&Buffer.from(value,'base64url').toString('base64url')===value||safeMetadata(value));
}
function validateWithdrawal(value: unknown): asserts value is WithdrawalState {
  if(value===null||typeof value!=='object'||Array.isArray(value))throw new UsageError('INVALID_EVENT_SNAPSHOT');
  const item=value as Record<string,unknown>;
  if(Object.keys(item).sort().join('|')!==['requestedAt','deviceId','state','attempts','deletedEvents','lastError'].sort().join('|')||!validIso(item.requestedAt)||!validDeviceId(item.deviceId)||!['pending','sent','offline','unconfirmed'].includes(String(item.state))||!Number.isSafeInteger(item.attempts)||Number(item.attempts)<0||(item.deletedEvents!==null&&(!Number.isSafeInteger(item.deletedEvents)||Number(item.deletedEvents)<0))||(item.lastError!==null&&!safeMetadata(item.lastError)))throw new UsageError('INVALID_EVENT_SNAPSHOT');
}
export function validateEventSnapshot(value: unknown): asserts value is EventSnapshot {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new UsageError('INVALID_EVENT_SNAPSHOT');
  const snapshot = value as Record<string, unknown>;
  if (Object.keys(snapshot).sort().join('|') !== ['schemaVersion','events','withdrawal','inventory'].sort().join('|') || snapshot.schemaVersion !== 1 || !Array.isArray(snapshot.events)) throw new UsageError('INVALID_EVENT_SNAPSHOT');
  const ids = new Set<string>();
  for (const event of snapshot.events) { validateStoredEvent(event); if (ids.has(event.eventId)) throw new UsageError('INVALID_EVENT_SNAPSHOT'); ids.add(event.eventId); }
  if (snapshot.withdrawal !== null) validateWithdrawal(snapshot.withdrawal);
  if (snapshot.inventory === null || typeof snapshot.inventory !== 'object' || Array.isArray(snapshot.inventory) || !Object.hasOwn(snapshot.inventory,'last')) throw new UsageError('INVALID_EVENT_SNAPSHOT');
  const installIds=(snapshot.inventory as Record<string,unknown>).installIds;
  if(installIds!==undefined&&(!Array.isArray(installIds)||installIds.some(id=>typeof id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))||new Set(installIds).size!==installIds.length))throw new UsageError('INVALID_EVENT_SNAPSHOT');
}

/** Retire only old, wire-incompatible pending facts before mounting a sender. Keep identity/signature/history intact. */
export function retireLegacyPendingNonces(snapshot: EventSnapshot): EventSnapshot {
  validateEventSnapshot(snapshot);
  if (!snapshot.events.some(event => event.upload.state === 'pending' && hasLegacyNonce(event))) return snapshot;
  const next = structuredClone(snapshot);
  for (const event of next.events) if (event.upload.state === 'pending' && hasLegacyNonce(event)) {
    event.upload = {...event.upload, state: 'rejected', code: 'LEGACY_NONCE_UNSUPPORTED'};
  }
  return next;
}

export class EventStore {
  private snapshot: EventSnapshot;
  private tail: Promise<void> = Promise.resolve();
  constructor(private readonly global: EventGlobalPort, private readonly maxEvents = 5000, private readonly now: () => number = Date.now, private readonly eventRetentionDays = DEFAULT_EVENT_RETENTION_DAYS, private readonly queryLimit = DEFAULT_QUERY_LIMIT) {
    validateRetentionDays(eventRetentionDays);
    validateQueryLimit(queryLimit);
    if (!Number.isSafeInteger(maxEvents) || maxEvents < 1 || maxEvents > 100000) throw new UsageError('INVALID_CAPACITY');
    validateEventSnapshot(global.get());
    this.snapshot = structuredClone(global.get());
  }
  private async commit(next: EventSnapshot): Promise<void> {
    validateEventSnapshot(next);
    await this.global.set(next);
    this.snapshot = next;
  }
  put(input: UsageEvent): Promise<'inserted'|'duplicate'> {
    return this.putBatch([input]).then(inserted => inserted > 0 ? 'inserted' : 'duplicate');
  }
  /** The use references and all shares of one DSH turn commit together. */
  putBatch(inputs: readonly UsageEvent[]): Promise<number> {
    const items = inputs.map(input => {
      validateEvent(input);
      return structuredClone(input);
    });
    let inserted = 0;
    const run = this.tail.then(async () => {
      const cutoff = this.now() - this.eventRetentionDays * DAY_MS;
      const events = this.snapshot.events.filter(event => !(terminal.has(event.upload.state) && event.upload.sentAt !== null && Date.parse(event.upload.sentAt) < cutoff));
      const known = new Map(this.snapshot.events.map(event=>[event.eventId,event]));
      for (const item of items) {
        const existing = known.get(item.eventId);
        if (existing) {
          if (identity(existing) !== identity(item)) throw new UsageError('EVENT_IDENTITY_CONFLICT');
          continue;
        }
        if (events.length >= this.maxEvents) throw new UsageError('EVENTS_CAPACITY_REACHED');
        events.push(item);
        known.set(item.eventId,item);
        inserted++;
      }
      if (inserted > 0) await this.commit({...this.snapshot,events});
    });
    this.tail = run.catch(() => {});
    return run.then(() => inserted);
  }
  /** Resolve and sign in one durable update. Replays cannot retarget signed bytes. */
  resolveCards(device:string,table:ReadonlyMap<string,string|null>,sign:(event:UsageEvent)=>UsageEvent):Promise<void>{
    const run=this.tail.then(async()=>{
      let changed=false;
      const events=this.snapshot.events.map(event=>{
        if(event.deviceId!==device||!event.sourceKey||event.upload.state!=='pending'||event.signature!==null)return event;
        const cardId=table.get(event.sourceKey);
        changed=true;
        if(!cardId)return {...event,upload:{...event.upload,state:'rejected' as const,code:'SOURCE_MISMATCH',sentAt:new Date(this.now()).toISOString()}};
        const signed=sign({...structuredClone(event),cardId});
        if(!signed.signature||signed.cardId!==cardId||signed.eventId!==event.eventId||identity(signed)!==identity(event))throw new UsageError('CORE_SIGNATURE_INVALID');
        return signed;
      });
      if(changed)await this.commit({...this.snapshot,events});
    });
    this.tail=run.catch(()=>{});return run;
  }
  signPending(signer: (event: UsageEvent) => UsageEvent): Promise<number> {
    let count=0;
    const run=this.tail.then(async()=>{
      const events=this.snapshot.events.map(event=>{
        if(event.upload.state!=='pending'||event.signature!==null||event.sourceKey)return structuredClone(event);
        const signed=signer(structuredClone(event));validateEvent(signed);
        if(identity(signed)!==identity(event)||signed.eventId!==event.eventId||signed.nonce!==event.nonce||signed.upload.state!==event.upload.state||signed.signature===null)throw new UsageError('CORE_SIGNATURE_INVALID');
        count++;return structuredClone(signed);
      });
      if(count>0)await this.commit({...structuredClone(this.snapshot),events});
    });
    this.tail=run.catch(()=>{});return run.then(()=>count);
  }
  /** `dropPendingLoader`: never-sent loader install/uninstall events for these package names are removed in the same
   *  commit (an inventory source migration retracting records that were never valid user installs). */
  updateInventory(scannedAt:string,items:InventoryItem[],inputs:UsageEvent[],dropPendingLoader:readonly string[]=[],bundled:ReadonlyMap<string,string>=new Map()):Promise<{inserted:string[];duplicates:number;dropped:number}>{
    const inserted:string[]=[];let duplicates=0,dropped=0;const drop=new Set(dropPendingLoader);
    const run=this.tail.then(async()=>{
      if(!validIso(scannedAt))throw new UsageError('INVALID_INVENTORY');
      const seenItems=new Set<string>();
      for(const item of items){if(item===null||typeof item!=='object'||(item.sourceKey!==undefined&&(typeof item.sourceKey!=='string'||!/^[a-f0-9]{64}$/.test(item.sourceKey)))||Object.keys(item).filter(k=>k!=='sourceKey').sort().join('|')!==['hanaRef','version','entryId','disabled'].sort().join('|')||typeof item.hanaRef!=='string'||!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(item.hanaRef)||typeof item.version!=='string'||!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(item.version)||!safeMetadata(item.entryId)||typeof item.disabled!=='boolean'||seenItems.has(item.entryId))throw new UsageError('INVALID_INVENTORY');seenItems.add(item.entryId);}
      const cutoff=this.now()-this.eventRetentionDays*DAY_MS;
      const installIds=new Set(this.snapshot.inventory.installIds??[]);
      const events=this.snapshot.events.filter(event=>{
        const retract=event.source==='loader'&&event.upload.state==='pending'&&event.upload.attempts===0&&event.upload.code===null&&drop.has(event.hanaRef)&&!bundled.has(event.hanaRef);
        if(retract){dropped++;return false;}
        // Keep the installation identity after its detailed record ages out.
        if(event.source==='loader'&&event.action==='install'){
          // An id without its source would later hide another plugin of the same name; name the source while it is known.
          const version=event.evidenceRef?.slice(event.hanaRef.length+1);
          const id=event.sourceKey&&version?eventIdForLoader(event.deviceId,'install',event.hanaRef,version,event.sourceKey):event.eventId;
          if(id!==event.eventId)installIds.delete(event.eventId);
          installIds.add(id);
        }
        return !(terminal.has(event.upload.state)&&event.upload.sentAt!==null&&Date.parse(event.upload.sentAt)<cutoff);
      }).map(event=>{
        if(event.upload.state==='sent'||event.upload.state==='duplicate'||isUnconfirmed(event))return event;
        const version=bundled.get(event.hanaRef);
        if(version===undefined||(event.source==='loader'&&event.evidenceRef!==`${event.hanaRef}@${version}`)||event.upload.code==='USAGE_EVENT_CONFLICT'||event.upload.code==='USAGE_BUILTIN_LOCAL_ONLY')return event;
        return {...event,upload:{...event.upload,state:'rejected' as const,code:'USAGE_BUILTIN_LOCAL_ONLY'}};
      });
      for(const input of inputs){
        validateEvent(input);
        const existing=events.find(event=>event.eventId===input.eventId);
        if(existing){if(identity(existing)!==identity(input))throw new UsageError('EVENT_IDENTITY_CONFLICT');duplicates++;continue;}
        if(installIds.has(input.eventId)){duplicates++;continue;}
        if(events.length>=this.maxEvents)throw new UsageError('EVENTS_CAPACITY_REACHED');
        events.push(structuredClone(input));inserted.push(input.eventId);
        if(input.source==='loader'&&input.action==='install')installIds.add(input.eventId);
      }
      const next={...structuredClone(this.snapshot),events,inventory:{last:{scannedAt,items:structuredClone(items)},...(installIds.size>0?{installIds:[...installIds]}:{})}};
      await this.commit(next);
    });
    this.tail=run.catch(()=>{});return run.then(()=>({inserted,duplicates,dropped}));
  }
  /** Retire records outside the current server backfill window without touching their signed payload. */
  expirePending(deviceId:string,backfillWindowDays:number,at:number):Promise<void>{
    const run=this.tail.then(async()=>{
      const cutoff=at-backfillWindowDays*DAY_MS;
      let changed=false;
      const events=this.snapshot.events.map(event=>{
        if(event.deviceId!==deviceId||isUnconfirmed(event))return event;
        const occurred=Date.parse(event.occurredAt);
        const pending=event.upload.state==='pending'&&occurred<cutoff;
        const oldClockRejection=event.upload.state==='rejected'&&event.upload.code==='USAGE_CLOCK_SKEW'&&event.upload.sentAt!==null
          &&occurred<Date.parse(event.upload.sentAt)-backfillWindowDays*DAY_MS;
        if(!pending&&!oldClockRejection)return event;
        changed=true;
        return {...event,upload:{...event.upload,state:'rejected' as const,code:'USAGE_BACKFILL_EXPIRED'}};
      });
      if(changed)await this.commit({...this.snapshot,events});
    });
    this.tail=run.catch(()=>{});
    return run;
  }
  applyUpload(eventIds: string[], result: IngestBatchResult, sentAt: string): Promise<void> {
    const run=this.tail.then(async()=>{
      if(!validIso(sentAt)||!Number.isSafeInteger(result.accepted)||result.accepted<0||!Number.isSafeInteger(result.duplicates)||result.duplicates<0||result.durability!=='committed'||!Array.isArray(result.rejected)||new Set(eventIds).size!==eventIds.length)throw new UsageError('INVALID_UPLOAD_RESULT');
      const rejected=new Map<string,string>();
      for(const item of result.rejected){if(!item||typeof item!=='object'||!eventIds.includes(item.eventId)||rejected.has(item.eventId)||!safeMetadata(item.code))throw new UsageError('INVALID_UPLOAD_RESULT');
        // C-USAGE per-item host reason ({code, need}): keep both, `CODE:REASON`, so a host rejection (not stored by the
        // server, may be resent once the reason is resolved) stays distinguishable from a permanent per-item refusal.
        const reason:unknown=item.reason?.code;
        // A reason that is present but unreadable is kept as `CODE:REASON_UNREADABLE`, never silently dropped.
        const readable=typeof reason==='string'&&/^[A-Z][A-Z0-9_]{0,79}$/.test(reason)&&safeMetadata(`${item.code}:${reason}`);
        rejected.set(item.eventId,readable?`${item.code}:${reason}`:item.reason!==undefined&&safeMetadata(`${item.code}:REASON_UNREADABLE`)?`${item.code}:REASON_UNREADABLE`:item.code);}
      const remaining=eventIds.filter(id=>!rejected.has(id));
      if(result.accepted+result.duplicates!==remaining.length)throw new UsageError('INVALID_UPLOAD_RESULT');
      // Mixed counts identify no individual membership. `sent` means confirmed
      // ingestion here; label duplicate only when every non-rejected row is one.
      const duplicates=new Set(result.accepted===0?remaining:[]),sent=new Set(result.accepted===0?[]:remaining);
      const found=new Set<string>();
      const events=this.snapshot.events.map(event=>{
        if(!eventIds.includes(event.eventId))return structuredClone(event);
        if(event.upload.state!=='pending')throw new UsageError('INVALID_UPLOAD_RESULT');found.add(event.eventId);
        const state:UploadState=rejected.has(event.eventId)?'rejected':sent.has(event.eventId)?'sent':duplicates.has(event.eventId)?'duplicate':'pending';
        return {...structuredClone(event),upload:{state,code:rejected.get(event.eventId)??null,attempts:event.upload.attempts+1,sentAt}};
      });
      if(found.size!==eventIds.length)throw new UsageError('INVALID_UPLOAD_RESULT');
      await this.commit({...structuredClone(this.snapshot),events});
    });
    this.tail=run.catch(()=>{});return run;
  }
  rejectBeforeUpload(rejected: readonly {eventId:string;code:string}[], checkedAt: string): Promise<void> {
    const run = this.tail.then(async () => {
      const byId = new Map(rejected.map(item=>[item.eventId,item.code]));
      if (!validIso(checkedAt) || byId.size !== rejected.length || rejected.some(item=>!safeMetadata(item.code))) throw new UsageError('INVALID_UPLOAD_RESULT');
      const events = this.snapshot.events.map(event => {
        const code = byId.get(event.eventId);
        if (!code) return event;
        if (event.action!=='compute' || event.upload.state!=='pending') throw new UsageError('INVALID_UPLOAD_RESULT');
        byId.delete(event.eventId);
        return {...event,upload:{...event.upload,state:'rejected' as const,code,sentAt:checkedAt}};
      });
      if (byId.size) throw new UsageError('INVALID_UPLOAD_RESULT');
      await this.commit({...this.snapshot,events});
    });
    this.tail=run.catch(()=>{});
    return run;
  }
  /** Conservative send intent uses the existing local diagnostic slot only.
   * Neither the signed event nor its attempt count changes at admission. */
  markUploadIntent(eventIds:string[],pending=true):Promise<void>{
    const run=this.tail.then(async()=>{
      const ids=new Set(eventIds);let found=0;
      if(ids.size!==eventIds.length)throw new UsageError('INVALID_UPLOAD_RESULT');
      const events=this.snapshot.events.map(event=>{
        if(!ids.has(event.eventId))return structuredClone(event);
        if(event.upload.state!=='pending'||event.upload.code==='USAGE_STORAGE_UNAVAILABLE')throw new UsageError('INVALID_UPLOAD_RESULT');
        found++;return {...structuredClone(event),upload:{...event.upload,code:pending?'UPLOAD_ATTEMPT_UNCONFIRMED':null}};
      });
      if(found!==ids.size)throw new UsageError('INVALID_UPLOAD_RESULT');
      if(found>0)await this.commit({...structuredClone(this.snapshot),events});
    });this.tail=run.catch(()=>{});return run;
  }
  markAttempts(eventIds:string[],code:string|null=null,clearCode=false):Promise<void>{
    const run=this.tail.then(async()=>{
      if(code!==null&&!safeMetadata(code))throw new UsageError('INVALID_UPLOAD_RESULT');
      const ids=new Set(eventIds);let found=0;const events=this.snapshot.events.map(event=>ids.has(event.eventId)?(found++,{...structuredClone(event),upload:{...event.upload,...(code===null&&!clearCode?{}:{code}),attempts:event.upload.attempts+1}}):structuredClone(event));
      if(found!==ids.size)throw new UsageError('INVALID_UPLOAD_RESULT');if(found>0)await this.commit({...structuredClone(this.snapshot),events});
    });this.tail=run.catch(()=>{});return run;
  }
  discardRetiredDevices(retired: (deviceId:string)=>boolean):Promise<void>{
    const run=this.tail.then(async()=>{
      const next=structuredClone(this.snapshot);
      const devices=new Set(next.events.map(event=>event.deviceId));
      if(next.withdrawal)devices.add(next.withdrawal.deviceId);
      const removed=new Set([...devices].filter(retired));
      if(!removed.size)return;
      next.events=next.events.filter(event=>!removed.has(event.deviceId));
      if(next.withdrawal&&removed.has(next.withdrawal.deviceId))next.withdrawal=null;
      next.inventory={last:next.inventory.last};
      await this.commit(next);
    });
    this.tail=run.catch(()=>{});return run;
  }
  withdrawLocal(requestedAt:string,deviceId:string):Promise<void>{
    const run=this.tail.then(async()=>{if(!validIso(requestedAt)||!validDeviceId(deviceId))throw new UsageError('INVALID_WITHDRAWAL');await this.commit({...structuredClone(this.snapshot),events:[],inventory:{last:this.snapshot.inventory.last},withdrawal:{requestedAt,deviceId,state:'pending',attempts:0,deletedEvents:null,lastError:null}});});
    this.tail=run.catch(()=>{});return run;
  }
  markWithdrawal(input:{state:'pending'|'sent'|'offline'|'unconfirmed';deletedEvents:number|null;lastError:string|null}):Promise<void>{
    const run=this.tail.then(async()=>{const current=this.snapshot.withdrawal;if(current===null)throw new UsageError('INVALID_WITHDRAWAL');const next={...structuredClone(current),...input,attempts:current.attempts+1};await this.commit({...structuredClone(this.snapshot),withdrawal:next});});
    this.tail=run.catch(()=>{});return run;
  }
  clearWithdrawal():Promise<void>{
    const run=this.tail.then(async()=>{if(this.snapshot.withdrawal!==null)await this.commit({...structuredClone(this.snapshot),withdrawal:null});});this.tail=run.catch(()=>{});return run;
  }
  query(filter: {state?: UploadState; limit?: number; after?: string} = {}): {total:number; events:UsageEvent[]} {
    if (filter.state !== undefined && !terminal.has(filter.state) && filter.state !== 'pending') throw new UsageError('INVALID_FILTER');
    const limit = filter.limit ?? this.queryLimit;
    validateQueryLimit(limit);
    let events = this.snapshot.events;
    if (filter.state !== undefined) events = events.filter(event => event.upload.state === filter.state);
    if (filter.after !== undefined) { const index = events.findIndex(event => event.eventId === filter.after); if (index < 0) throw new UsageError('INVALID_FILTER'); events = events.slice(index + 1); }
    return { total:events.length, events:structuredClone(events.slice(0,limit)) };
  }
  getSnapshot(): EventSnapshot { return structuredClone(this.snapshot); }
  async drain(): Promise<void> { await this.tail; }
}
