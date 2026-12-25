import {createCoreProviderFixture} from '@hanamesh/core/contract/fixtures';
import { MemoryGlobal, session, root } from './helpers.mjs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const {mountUsage}=await import(pathToFileURL(resolve(root,'lib/host/mount.js')).href);
/** Strictly a FIXTURE of the documented calls, not Cordis/Registry/DSH itself. */
export async function fixtureHost({beforeMount,waitForRecovery=true,live=true,participated=true,persisted=true,bound=true,snapshot,eventSnapshot,allowExport=false,inheritedEventCount=0,throwRead=false,consent='withheld',deviceId='If4x36FUomFia_hUBG_SJxt77UtqvkWqWId-9H-XIbk',coreStatus='present',loaderEntries=[],packageOf,pluginInventory,pluginManager={listBundles:async()=>[]},publicKey,eventRetentionDays=90,queryLimit=100,errorDomain=null,serverOrigin}={}) {
  const observing=new Set();
  const input=session({inheritedEventCount}), log=[], handlers=new Map(), g=new MemoryGlobal(snapshot),eg=new MemoryGlobal(eventSnapshot??{schemaVersion:1,events:[],withdrawal:null,inventory:{last:null}});
  const originalSet=g.set.bind(g);g.set=async next=>{log.push('summary.set');await originalSet(next);};
  const originalEventSet=eg.set.bind(eg);eg.set=async next=>{log.push('event.set');await originalEventSet(next);};
  const s={id:input.sessionId,header:{id:input.sessionId},inheritedEventCount, snapshotEvents:()=>structuredClone(input.events),isOwnSeq:seq=>seq>=inheritedEventCount};
  let closes=0,handleCloses=0;
  const internalGet=[],disposed=new Set();
  const ctx={
    loader:{entries:()=>loaderEntries.values()},
    get(name){return name==='pluginPackages'&&packageOf?{packageOf}:name==='pluginInventory'?pluginInventory:name==='pluginManager'?pluginManager:undefined;},
    on(name,fn){
      if(name==='internal/get'){
        const chain=internalGet;
        chain.push(fn);
        handlers.set(name,(caller,key,error,next)=>{
          const run=index=>index<chain.length?chain[index](caller,key,error,()=>run(index+1)):next();
          return run(0);
        });
        return ()=>{chain.splice(chain.indexOf(fn),1);if(!chain.length)handlers.delete(name);};
      }
      if(name==='session/disposed'){
        disposed.add(fn);
        handlers.set(name,value=>{for(const listener of disposed)listener(value);});
        return ()=>{disposed.delete(fn);if(!disposed.size)handlers.delete(name);};
      }
      if(name==='session/event'){ // every listener hears it, in order, as in the real container
        observing.add(fn);handlers.set(name,(...args)=>{for(const listener of [...observing])listener(...args);});
        return ()=>{observing.delete(fn);if(!observing.size)handlers.delete(name);};
      }
      handlers.set(name,fn);return ()=>handlers.delete(name);
    },
    provide(name,value){ctx[name]=value;},
    inject(names,fn){log.push('optional-connection');return {dispose:async()=>{}};},
    sessions:{get:id=>live&&id===s.id?s:undefined,list:()=>live?[s]:[],flush:async()=>{log.push('source.flush');return participated;}},
    sessionPersistence:{list:async()=>[{header:s.header}],flush:async()=>{log.push('cold.flush');},open:async(id,mode)=>{
      if(mode!=='read')throw Error('UNAUTHORIZED_WRITE_HANDLE');
      log.push('source.open.read');
      return {header:s.header,inheritedEventCount, read:async(offset=0,length=Infinity)=>{log.push('source.read');if(throwRead)throw Error('sk-SYNTHETIC_ERROR_MUST_NOT_LOG');return {events:persisted?structuredClone(input.events.slice(offset,offset+length)):[]};},close:async()=>{handleCloses++;log.push('source.close');}};
    }},
  };
  const domain={global:g,close:async()=>{closes++;}},eventDomain={global:eg,close:async()=>{closes++;}};
  const provider=createCoreProviderFixture({deviceId,initialConsent:consent});
  const service=publicKey===undefined&&serverOrigin===undefined?provider.service:Object.freeze({...provider.service,...(publicKey===undefined?{}:{getPublicKey:()=>publicKey}),...(serverOrigin===undefined?{}:{getServerOrigin:()=>serverOrigin})});
  let status=coreStatus,linked=status==='present'?service:null;
  const linkListeners=new Set();
  const coreLink={status:()=>status,get:()=>linked,onChange:listener=>{linkListeners.add(listener);return()=>linkListeners.delete(listener);},close:()=>linkListeners.clear()};
  beforeMount?.(ctx,g);
  const mounted=mountUsage(ctx,domain,eventDomain,{maxRecords:5000,maxPending:128,allowExport,maxEvents:5000,uploadIntervalMs:60000,uploadBatchSize:200,inventoryIntervalMs:300000,eventRetentionDays,queryLimit},coreLink,undefined,errorDomain);
  await mounted.ready;
  if(waitForRecovery)await mounted.recovered;
  return {...mounted,log,g,eg,input,s,ctx,handlers,setConsent:value=>provider.setConsent(value),attachCore(){status='present';linked=service;for(const listener of linkListeners)listener(status,linked);},get domainCloses(){return closes;},get handleCloses(){return handleCloses;}};
}
