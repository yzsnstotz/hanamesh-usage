import { UsageError } from './privacy.js';

/** Version of the explanation the person confirms before any plugin error is kept or sent. */
export const PLUGIN_ERROR_NOTICE = 'hm-plugin-errors-v1';
export const PLUGIN_ERROR_CODES = ['HOST_TOO_OLD','NAME_CONFLICT','NETWORK','PERMISSION','SOURCE_MISMATCH','UNKNOWN'] as const;
export const PLUGIN_ERROR_STAGES = ['install','upgrade','load','upload','bind','other'] as const;
export const PLUGIN_ERROR_DAILY_LIMIT = 50;
const HOUR = 3600000, DAY = 86400000, MAX_COUNT = 1000000;
export type PluginErrorCode = typeof PLUGIN_ERROR_CODES[number];
export type PluginErrorStage = typeof PLUGIN_ERROR_STAGES[number];
export type PluginErrorOS = 'mac'|'windows'|'linux';
export interface PluginErrorFacts { hostVersion:string|null; pluginVersion:string|null; os:PluginErrorOS }
export interface PluginErrorRow extends PluginErrorFacts {
  errorCode:PluginErrorCode; stage:PluginErrorStage; hour:string; count:number;
  hanaId?:string;
  /** One-way digest of the install source, kept only until the public card table names the plugin. Never sent. */
  sourceKey?:string;
  /** The count the server has confirmed; the row is sent again only when `count` is larger. */
  sent:number;
}
export interface PluginErrorSnapshot {
  schemaVersion:1;
  /** The explanation version confirmed on this device; null = nothing is kept or sent. */
  noticeVersion:string|null;
  /** When usage recording had last been switched at that moment; null = never. Another time makes the confirmation void. */
  consentAt:string|null;
  /** A version the server no longer accepts; confirming it again would not help. */
  refusedVersion:string|null;
  /** UTC day and how many different errors were kept that day. */
  day:string|null; dayRows:number;
  /** UTC day on which the server said the daily limit was reached. */
  haltedDay:string|null;
  rows:PluginErrorRow[];
}
export interface PluginErrorPort { get():PluginErrorSnapshot; set(value:PluginErrorSnapshot):Promise<void> }
/** Kept apart from the reports: set only when switching off could not be written there. */
export interface PluginErrorStop { schemaVersion:1; stopped:boolean }
export interface PluginErrorStopPort { get():PluginErrorStop; set(value:PluginErrorStop):Promise<void> }
export const initialPluginErrorStop = ():PluginErrorStop => ({schemaVersion:1,stopped:false});
export const isPluginErrorStop = (value:unknown):value is PluginErrorStop => value!==null&&typeof value==='object'&&keys(value,'schemaVersion|stopped')
  &&(value as PluginErrorStop).schemaVersion===1&&typeof (value as PluginErrorStop).stopped==='boolean';
export const initialPluginErrors = ():PluginErrorSnapshot => ({schemaVersion:1,noticeVersion:null,consentAt:null,refusedVersion:null,day:null,dayRows:0,haltedDay:null,rows:[]});

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const localVersion = /^\d+\.\d+(?:\.\d+){0,2}(?:[-+][0-9A-Za-z.-]+){0,2}$/;
/** The server's own rule, split into the numbers and the only suffixes that may leave the device. */
const release = /^[0-9]{1,9}(?:\.[0-9]{1,9}){1,3}/, channel = /^-(?:alpha|beta|rc|dev|canary|nightly|preview)(?:\.?[0-9]{1,9})?$/;
const noticeName = /^hm-plugin-errors-v[1-9]\d{0,3}$/;
const dayName = /^\d{4}-\d{2}-\d{2}$/;
const oneOf = <T extends string>(list:readonly T[],value:unknown):value is T => (list as readonly unknown[]).includes(value);
const count = (value:unknown,min:number):value is number => Number.isSafeInteger(value)&&Number(value)>=min&&Number(value)<=MAX_COUNT;
const readable = (value:unknown):value is string => typeof value==='string'&&value.length<=64&&localVersion.test(value);
/** A private build can carry a person's or computer's name in its suffix; anything but a plain release channel is cut off. */
export function cleanVersion(value:unknown):string|null {
  if (!readable(value)) return null;
  const numbers = release.exec(value)?.[0]; if (numbers===undefined) return null;
  const rest = value.slice(numbers.length);
  return rest===''||channel.test(rest)?value:/^[-+]/.test(rest)?numbers:null;
}
const isHour = (value:unknown):value is string => typeof value==='string'&&Number.isFinite(Date.parse(value))&&Date.parse(value)%HOUR===0&&new Date(value).toISOString()===value;
const keys = (value:object,required:string,optional:string[]=[]) => Object.keys(value).filter(key=>!optional.includes(key)).sort().join('|')===required;

export function validatePluginErrors(value:unknown):asserts value is PluginErrorSnapshot {
  const bad = () => new UsageError('INVALID_PLUGIN_ERRORS');
  const v = value as PluginErrorSnapshot;
  if (v===null||typeof v!=='object'||!keys(v,'consentAt|day|dayRows|haltedDay|noticeVersion|refusedVersion|rows|schemaVersion')||v.schemaVersion!==1
    ||[v.noticeVersion,v.refusedVersion].some(name=>name!==null&&(typeof name!=='string'||!noticeName.test(name)))
    ||v.consentAt!==null&&(typeof v.consentAt!=='string'||!Number.isFinite(Date.parse(v.consentAt)))
    ||[v.day,v.haltedDay].some(day=>day!==null&&(typeof day!=='string'||!dayName.test(day)))
    ||!count(v.dayRows,0)||!Array.isArray(v.rows)) throw bad();
  for (const row of v.rows) if (row===null||typeof row!=='object'
    ||!keys(row,'count|errorCode|hostVersion|hour|os|pluginVersion|sent|stage',['hanaId','sourceKey'])
    ||!oneOf(PLUGIN_ERROR_CODES,row.errorCode)||!oneOf(PLUGIN_ERROR_STAGES,row.stage)||!oneOf(['mac','windows','linux'],row.os)
    ||!isHour(row.hour)||!count(row.count,1)||!count(row.sent,0)
    ||[row.hostVersion,row.pluginVersion].some(item=>item!==null&&cleanVersion(item)!==item)
    ||row.hanaId!==undefined&&(typeof row.hanaId!=='string'||!uuid.test(row.hanaId))
    ||row.sourceKey!==undefined&&(typeof row.sourceKey!=='string'||!/^[a-f0-9]{64}$/.test(row.sourceKey))) throw bad();
}

/** Any caller's report reduced to the closed list. Everything else it carries is ignored, never stored. */
export function cleanPluginError(input:unknown):{errorCode:PluginErrorCode;stage:PluginErrorStage;hanaId?:string;sourceKey?:string} {
  const value = (input!==null&&typeof input==='object'?input:{}) as Record<string,unknown>;
  const {errorCode,stage,hanaId,sourceKey} = value;
  return {errorCode:oneOf(PLUGIN_ERROR_CODES,errorCode)?errorCode:'UNKNOWN',stage:oneOf(PLUGIN_ERROR_STAGES,stage)?stage:'other',
    ...(typeof hanaId==='string'&&uuid.test(hanaId)?{hanaId}:typeof sourceKey==='string'&&/^[a-f0-9]{64}$/.test(sourceKey)?{sourceKey}:{})};
}
/** The only shape that leaves the device: named fields, one by one. */
export function pluginErrorWire(row:PluginErrorRow) {
  return {errorCode:row.errorCode,stage:row.stage,hostVersion:row.hostVersion,pluginVersion:row.pluginVersion,os:row.os,hour:row.hour,count:row.count,
    ...(row.hanaId===undefined?{}:{hanaId:row.hanaId})};
}
const identity = (row:PluginErrorRow) => JSON.stringify([row.errorCode,row.stage,row.hostVersion,row.pluginVersion,row.os,row.hour,row.hanaId??null,row.sourceKey??null]);
const dayOf = (now:number) => new Date(now).toISOString().slice(0,10);

export class PluginErrorStore {
  private snapshot:PluginErrorSnapshot;
  private tail:Promise<unknown> = Promise.resolve();
  constructor(private readonly port:PluginErrorPort) { validatePluginErrors(port.get()); this.snapshot = structuredClone(port.get()); }
  private change<T>(edit:(next:PluginErrorSnapshot)=>T):Promise<T> {
    const run = this.tail.then(async()=>{
      const next = structuredClone(this.snapshot), result = edit(next);
      if (JSON.stringify(next)!==JSON.stringify(this.snapshot)) { validatePluginErrors(next); await this.port.set(next); this.snapshot = next; }
      return result;
    });
    this.tail = run.catch(()=>{}); return run;
  }
  getSnapshot():PluginErrorSnapshot { return structuredClone(this.snapshot); }
  confirmed():boolean { return this.snapshot.noticeVersion!==null; }
  confirm(name:string,consentAt:string|null):Promise<void> {
    if (name!==PLUGIN_ERROR_NOTICE||name===this.snapshot.refusedVersion) return Promise.reject(new UsageError('PLUGIN_ERROR_NOTICE_CHANGED'));
    return this.change(next=>{ next.noticeVersion = name; next.consentAt = consentAt; next.refusedVersion = null; });
  }
  /** Usage recording or error reports were switched off: nothing unsent survives, and a later start needs a new confirmation. */
  clear():Promise<void> { return this.change(next=>{ next.noticeVersion = null; next.consentAt = null; next.rows = []; }); }
  /** The server wants another explanation version: stop, and do not ask about the same one again. */
  refuse():Promise<void> { return this.change(next=>{ next.refusedVersion = next.noticeVersion; next.noticeVersion = null; next.consentAt = null; next.rows = []; }); }
  halt(now:number):Promise<void> { return this.change(next=>{ next.haltedDay = dayOf(now); }); }
  halted(now:number):boolean { return this.snapshot.haltedDay===dayOf(now); }
  record(input:unknown,facts:PluginErrorFacts,now:number,allowed:()=>boolean):Promise<boolean> {
    return this.change(next=>{
      // Read inside the write queue: a switch-off queued before this must win.
      if (next.noticeVersion===null||!allowed()) return false;
      const day = dayOf(now); if (next.haltedDay===day) return false;
      if (next.day!==day) { next.day = day; next.dayRows = 0; }
      const row:PluginErrorRow = {...cleanPluginError(input),hostVersion:cleanVersion(facts.hostVersion),pluginVersion:cleanVersion(facts.pluginVersion),os:facts.os,
        hour:new Date(Math.floor(now/HOUR)*HOUR).toISOString(),count:1,sent:0};
      const same = next.rows.find(item=>identity(item)===identity(row));
      if (same) { same.count = Math.min(MAX_COUNT,same.count+1); return true; }
      if (next.dayRows>=PLUGIN_ERROR_DAILY_LIMIT) return false;
      next.dayRows++; next.rows.push(row); return true;
    });
  }
  /** Drop finished and expired rows. A confirmed row stays for its hour, so later repeats continue its running total. */
  prune(now:number,windowDays:number):Promise<void> {
    const oldest = now-Math.min(90,Math.max(0,windowDays))*DAY;
    return this.change(next=>{ next.rows = next.rows.filter(row=>Date.parse(row.hour)>=oldest&&(row.count>row.sent||Date.parse(row.hour)+HOUR>now)); });
  }
  /** Name the plugin from the public card table; one that is not listed is reported without any plugin. */
  resolve(table:ReadonlyMap<string,string|null>):Promise<void> {
    return this.change(next=>{
      const rows:PluginErrorRow[] = [];
      for (const row of next.rows) {
        const {sourceKey,...rest} = row, hanaId = sourceKey===undefined?undefined:table.get(sourceKey);
        const named:PluginErrorRow = hanaId?{...rest,hanaId}:rest;
        const same = rows.find(item=>identity(item)===identity(named));
        if (same) { same.count = Math.min(MAX_COUNT,same.count+named.count); same.sent = Math.max(same.sent,named.sent); } else rows.push(named);
      }
      next.rows = rows;
    });
  }
  waiting():PluginErrorRow[] { return structuredClone(this.snapshot.rows.filter(row=>row.count>row.sent).slice(0,PLUGIN_ERROR_DAILY_LIMIT)); }
  sent(batch:readonly PluginErrorRow[]):Promise<void> {
    return this.change(next=>{ for (const done of batch) { const row = next.rows.find(item=>identity(item)===identity(done)); if (row) row.sent = Math.max(row.sent,done.count); } });
  }
  drop(batch:readonly PluginErrorRow[]):Promise<void> {
    const gone = new Set(batch.map(identity));
    return this.change(next=>{ next.rows = next.rows.filter(row=>!gone.has(identity(row))); });
  }
  async drain():Promise<void> { await this.tail; }
}

/** Compare release numbers, then prerelease parts, as semver orders them. */
function compareVersions(a:string,b:string):number {
  const split = (value:string) => { const [main,...pre] = value.split('+')[0]!.split('-'); return {main:main!.split('.').map(Number),pre:pre.join('-')}; };
  const x = split(a), y = split(b);
  for (let i=0;i<3;i++) { const d = (x.main[i]??0)-(y.main[i]??0); if (d) return d; }
  if (!x.pre||!y.pre) return x.pre===y.pre?0:x.pre?-1:1;
  const p = x.pre.split('.'), q = y.pre.split('.');
  for (let i=0;i<Math.max(p.length,q.length);i++) {
    if (p[i]===undefined) return -1; if (q[i]===undefined) return 1; if (p[i]===q[i]) continue;
    const m = /^\d+$/.test(p[i]!), n = /^\d+$/.test(q[i]!);
    if (m&&n) return Number(p[i])-Number(q[i]); if (m!==n) return m?-1:1; return p[i]!<q[i]!?-1:1;
  }
  return 0;
}
/** True only when the running version is below the lowest version of every alternative: "update DSH" is then right.
 * A range that cannot be read, or one the running version is above, is false. */
export function hostTooOld(running:unknown,range:unknown):boolean {
  if (!readable(running)||typeof range!=='string'||!range.trim()||range.length>500) return false;
  return range.split('||').every(part=>{
    const lows = [...part.replace(/\s+-\s+.*$/,'').matchAll(/(<=|>=|<|>|\^|~|=)?\s*v?(\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?)/g)].filter(match=>!match[1]?.startsWith('<')).map(match=>match[2]!);
    return lows.length>0&&lows.some(low=>compareVersions(running,low)<0);
  });
}
/** What DSH said about packages its version rejects (`incompatible-version`), bounded for the local page. */
export function hostRequirement(error:unknown):{required:string;running:string;tooOld:boolean}|null {
  const row = (error as {incompatible?:{runtimeVersion?:unknown;requirements?:unknown}[]}|undefined)?.incompatible?.[0];
  const running = readable(row?.runtimeVersion)?row.runtimeVersion:null, requirements = row?.requirements;
  if (running===null||requirements===null||typeof requirements!=='object') return null;
  const ranges = Object.values(requirements as object).filter((range):range is string=>typeof range==='string'&&/^[\w.+*^~<>=| -]{1,200}$/.test(range));
  if (!ranges.length) return null;
  const old = ranges.find(range=>hostTooOld(running,range));
  return {required:old??ranges[0]!,running,tooOld:old!==undefined};
}
