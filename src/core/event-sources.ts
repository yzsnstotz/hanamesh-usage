import { UsageError } from './privacy.js';
import type { EventGlobalPort, EventSnapshot } from './event-store.js';

/** Install sources live beside the event file, never in it: Usage 0.5.6 refuses an event with a key it does not know
 * and would not start after a downgrade. The event file therefore keeps the 0.5.6 shape, unsigned, for these events. */
interface EventSource { sourceKey:string; cardId?:string; signature?:string }
export interface EventSourceSnapshot {
  schemaVersion:1;
  events:Record<string,EventSource>;
  /** Sources of the plugins in the last scan, under that scan's time; another version's later scan leaves them unused. */
  scans:Record<string,Record<string,string>>;
}
export interface EventSourcePort { get():EventSourceSnapshot; set(value:EventSourceSnapshot):Promise<void> }
export const initialEventSources = ():EventSourceSnapshot => ({schemaVersion:1,events:{},scans:{}});

const record = (value:unknown):value is Record<string,unknown> => value!==null&&typeof value==='object'&&!Array.isArray(value);
const key = (value:unknown) => typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
export function validateEventSources(value:unknown):asserts value is EventSourceSnapshot {
  if (!record(value)||Object.keys(value).sort().join('|')!=='events|scans|schemaVersion'||value.schemaVersion!==1||!record(value.events)||!record(value.scans)
    ||Object.values(value.events).some(row=>!record(row)||!key(row.sourceKey)||Object.keys(row).some(name=>!['sourceKey','cardId','signature'].includes(name))
      ||[row.cardId,row.signature].some(item=>item!==undefined&&typeof item!=='string'))
    ||Object.values(value.scans).some(scan=>!record(scan)||!Object.values(scan).every(key))) throw new UsageError('INVALID_EVENT_SOURCES');
}

function split(value:EventSnapshot):{base:EventSnapshot;sources:EventSourceSnapshot} {
  const base = structuredClone(value), sources = initialEventSources();
  for (const event of base.events) {
    const {sourceKey,cardId,signature} = event;
    if (!sourceKey) continue;
    // The signature covers the card, not the name in this file; another version must sign its own bytes.
    sources.events[event.eventId] = {sourceKey,...(cardId?{cardId}:{}),...(signature===null?{}:{signature})};
    delete event.sourceKey; delete event.cardId; event.signature = null;
  }
  const last = base.inventory.last, scan:Record<string,string> = {};
  for (const item of last?.items??[]) if (item.sourceKey) { scan[item.entryId] = item.sourceKey; delete item.sourceKey; }
  if (last&&Object.keys(scan).length) sources.scans[last.scannedAt] = scan;
  return {base,sources};
}
function join(base:EventSnapshot,sources:EventSourceSnapshot):EventSnapshot {
  const value = structuredClone(base);
  for (const event of value.events) {
    const source = sources.events[event.eventId];
    // A signature in the event file means another version already signed this event by name; those bytes stay.
    if (source&&event.signature===null) Object.assign(event,source);
  }
  const last = value.inventory.last, scan = last?sources.scans[last.scannedAt]:undefined;
  if (last&&scan) for (const item of last.items) if (scan[item.entryId]) item.sourceKey = scan[item.entryId]!;
  return value;
}
const same = (a:unknown,b:unknown) => JSON.stringify(a)===JSON.stringify(b);

/** One event store over the two files. Sources are written first and removed last, so an interrupted write can never
 * leave an event that should be matched by source looking like one that is matched by name. */
export function withEventSources(events:EventGlobalPort,sources:EventSourcePort):EventGlobalPort {
  return {
    get:() => join(events.get(),sources.get()),
    async set(value) {
      const next = split(value), stored = sources.get();
      const both = {...next.sources,events:{...stored.events,...next.sources.events},scans:{...stored.scans,...next.sources.scans}};
      if (!same(both,stored)) await sources.set(both);
      await events.set(next.base);
      // The events are committed; sources left over from removed events go with the next write if this one fails.
      if (!same(both,next.sources)) await sources.set(next.sources).catch(()=>{});
    },
  };
}
