import {mkdir,readFile,readdir,open,rm,rename} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {codexSource,matchesCatalog,matchesCatalogIdentity} from './catalog.mjs';
import {agentLock} from './sender-lock.mjs';

export async function readJSON(path,fallback) {
  try{return JSON.parse(await readFile(path,'utf8'));}catch(error){if(error.code === 'ENOENT')return fallback;throw error;}
}
export async function atomicJSON(path,value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try{const fd=await open(temp,'wx',0o600);try{await fd.writeFile(JSON.stringify(value));await fd.sync();}finally{await fd.close();}await rename(temp,path);}finally{await rm(temp,{force:true});}
}
const tails=new Map();
const owner=row=>(row.remote?typeof row.remote.remotePluginId==='string'&&row.remote.remotePluginId.length>0:typeof row.pluginId==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(row.pluginId))&&typeof row.feature==='string'&&/^(mcp|skill):[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(row.feature);
/** A call owns one row and one signed event. All modifications serialize across hook/sender processes. */
export class AgentStore {
  constructor(root,{timeoutMs=10000}={}){this.root=root;this.dir=join(root,'events');this.installDir=join(root,'installs');this.computeDir=join(root,'compute');this.stopDir=join(root,'stops');this.timeoutMs=timeoutMs;}
  async mutate(task){
    const run=(tails.get(this.root) ?? Promise.resolve()).then(async()=>{
      await mkdir(this.root,{recursive:true,mode:0o700});
      const release=await agentLock(this.root,'events',this.timeoutMs);if(!release)throw new Error('AGENT_STORE_BUSY');
      try{return await task();}finally{await release();}
    });
    const tail=run.then(()=>{},()=>{});tails.set(this.root,tail);void tail.then(()=>{if(tails.get(this.root)===tail)tails.delete(this.root);});return run;
  }
  async record(row,consent){return this.observe({factId:row?.factId,channel:row?.channel,occurredAt:row?.occurredAt},row,consent);}
  async observe(identity,row,consent,{outcome=row?.success,transcript=null}={}){
    if(!consent)return 'withheld';
    if(!row)return 'unattributed';
    if(!identity||!/^[a-f0-9]{64}$/.test(identity.factId)||!['codex','claude','antigravity'].includes(identity.channel)||new Date(identity.occurredAt).toISOString()!==identity.occurredAt)throw Error('AGENT_FACT_INVALID');
    let value=null;
    if(row!==null){
    if(!row||row.factId!==identity.factId||row.channel!==identity.channel)throw Error('AGENT_FACT_INVALID');
    value={factId:row.factId,channel:row.channel,occurredAt:row.occurredAt,disposition:row.disposition,pluginId:row.pluginId,feature:row.feature,success:row.success};
    if(row.channel==='claude'&&row.claudeSourceKey!==undefined){
      if(typeof row.claudeSourceKey!=='string'||!/^[a-f0-9]{64}$/.test(row.claudeSourceKey))throw Error('AGENT_FACT_INVALID');
      value.claudeSourceKey=row.claudeSourceKey;
    }
    if(row.channel==='antigravity'&&row.githubOwnerKey!==undefined){
      if(typeof row.githubOwnerKey!=='string'||!/^[a-f0-9]{64}$/.test(row.githubOwnerKey))throw Error('AGENT_FACT_INVALID');
      value.githubOwnerKey=row.githubOwnerKey;
    }
    for(const [name,key] of Object.entries(codexSource(row.channel,row))){
      if(typeof key!=='string'||!/^[a-f0-9]{64}$/.test(key))throw Error('AGENT_FACT_INVALID');
      value[name]=key;
    }
    if(row.remote){
      const v=row.remote;if(typeof v.remotePluginId!=='string'||!v.remotePluginId||typeof v.name!=='string'||!v.name)throw Error('AGENT_FACT_INVALID');
      value.remote={remotePluginId:v.remotePluginId,name:v.name};
    }
    if(!['codex','claude','antigravity'].includes(value.channel)||!['attributed','ambiguous','unverified'].includes(value.disposition)||new Date(value.occurredAt).toISOString()!==value.occurredAt||(value.success!==null&&typeof value.success!=='boolean')||(value.disposition==='attributed'&&(typeof value.success!=='boolean'||!owner(value)))||(['unverified'].includes(value.disposition)&&(!owner(value)||value.success!==null))||(value.disposition==='ambiguous'&&(value.pluginId!==null||value.feature!==null||value.success!==null)))throw new Error('AGENT_FACT_INVALID');
    }
    return this.mutate(async()=>{
      await mkdir(this.dir,{recursive:true,mode:0o700});
      const path=join(this.dir,identity.factId+'.json'),existing=await readJSON(path,null);
      if(!existing){
        await atomicJSON(path,transcript && value.disposition!=='ambiguous' ? {...value,transcript} : value);
        return 'recorded';
      }
      if(existing.channel!==identity.channel
        || (existing.remote ? existing.remote.remotePluginId!==value.remote?.remotePluginId : existing.pluginId!==value.pluginId)
        || existing.claudeSourceKey!==value.claudeSourceKey
        // A market being refreshed can hide the source for a moment; only two different sources are two calls.
        || (existing.codexRepoKey&&value.codexRepoKey&&(existing.codexRepoKey!==value.codexRepoKey||existing.codexSourceKey!==value.codexSourceKey))
        || (existing.githubOwnerKey&&value.githubOwnerKey&&existing.githubOwnerKey!==value.githubOwnerKey)
        || existing.feature!==value.feature) return 'duplicate';
      const next=transcript && existing.disposition!=='ambiguous' && !existing.transcript
        ? {...existing,transcript} : existing;
      if(existing.success!==null || typeof outcome!=='boolean'){
        if(next!==existing)await atomicJSON(path,next);
        return 'duplicate';
      }
      if(existing.wire){
        // Signed bytes/delivery never change. A late result is a local observation, not another credit.
        if(typeof existing.observedSuccess==='boolean')return 'duplicate';
        await atomicJSON(path,{...next,observedSuccess:outcome});return 'observed';
      }
      if(value.githubOwnerKey)next.githubOwnerKey=value.githubOwnerKey;
      await atomicJSON(path,{...next,success:outcome,disposition:'attributed'});return 'promoted';
    });
  }
  /** Calls recorded before sources were kept: the plugin's present source is theirs only when every present install of
   * it was installed and last updated before the call and names that one source. All others stay unreported. */
  async recoverClaudeSources(installed){
    return this.mutate(async()=>{
      for(const row of await this.rows()){
        if(row.channel!=='claude'||row.claudeSourceKey||row.wire||row.delivery||row.remote)continue;
        const installs=installed.filter(plugin=>plugin.pluginId===row.pluginId),key=installs[0]?.claudeSourceKey;
        if(key&&installs.every(plugin=>plugin.claudeSourceKey===key&&plugin.sourceSince<=Date.parse(row.occurredAt)))
          await atomicJSON(join(this.dir,row.factId+'.json'),{...row,claudeSourceKey:key});
      }
    });
  }
  async rows(){
    let names;try{names=await readdir(this.dir);}catch(error){if(error.code==='ENOENT')return [];throw error;}
    return Promise.all(names.filter(name=>/^[a-f0-9]{64}\.json$/.test(name)).sort().map(name=>readJSON(join(this.dir,name),null)));
  }
  async observeClaudeStop(sessionKey, stoppedAt){
    return this.mutate(async()=>{
      const latest = (await this.rows()).filter(row => row.channel==='claude'
        && row.transcript?.sessionKey===sessionKey && row.occurredAt<=stoppedAt)
        .sort((a,b)=>b.occurredAt.localeCompare(a.occurredAt))[0];
      if(!latest || (latest.transcript.stoppedAt??'')>=stoppedAt)return;
      await atomicJSON(join(this.dir,latest.factId+'.json'),{...latest,transcript:{...latest.transcript,stoppedAt}});
    });
  }
  /** Antigravity hooks carry no turn id. A turn starts at a known boundary (SessionStart or the previous Stop) and ends
   * at the next Stop; without a known boundary the turn is not reported, so earlier history is never added. */
  async antigravityBoundary(sessionKey){if(!/^[a-f0-9]{64}$/.test(sessionKey))throw Error('AGENT_FACT_INVALID');return (await readJSON(join(this.stopDir,sessionKey+'.json'),null))?.at??null;}
  async startAntigravityTurn(sessionKey, at){
    if(!/^[a-f0-9]{64}$/.test(sessionKey))throw Error('AGENT_FACT_INVALID');
    return this.mutate(async()=>{await mkdir(this.stopDir,{recursive:true,mode:0o700});await atomicJSON(join(this.stopDir,sessionKey+'.json'),{at});});
  }
  /** Closes only the calls opened after the current boundary; calls whose boundary was lost stay open and unreported. */
  async observeAntigravityStop(sessionKey, stoppedAt){
    if(!/^[a-f0-9]{64}$/.test(sessionKey))throw Error('AGENT_FACT_INVALID');
    return this.mutate(async()=>{
      const boundary=(await readJSON(join(this.stopDir,sessionKey+'.json'),null))?.at??null;
      if(boundary)for(const row of await this.rows())if(row.channel==='antigravity'&&row.transcript?.sessionKey===sessionKey&&row.transcript.startedAfter===boundary&&!row.transcript.stoppedAt&&row.occurredAt<=stoppedAt)
        await atomicJSON(join(this.dir,row.factId+'.json'),{...row,transcript:{...row.transcript,stoppedAt}});
      await mkdir(this.stopDir,{recursive:true,mode:0o700});
      await atomicJSON(join(this.stopDir,sessionKey+'.json'),{at:stoppedAt});
    });
  }
  /** A Stop that could not be recorded makes the next turn's start unknown. */
  async forgetAntigravityBoundary(sessionKey){if(/^[a-f0-9]{64}$/.test(sessionKey))await rm(join(this.stopDir,sessionKey+'.json'),{force:true});}
  async computeRows(){
    let names;
    try{names=await readdir(this.computeDir);}catch(error){if(error.code==='ENOENT')return [];throw error;}
    return Promise.all(names.filter(name=>/^[a-f0-9]{64}\.json$/.test(name)).sort()
      .map(name=>readJSON(join(this.computeDir,name),null)));
  }
  async freezeCompute(turnKey,occurredAt,wires,callKeys=[],factIds=[]){
    return this.mutate(async()=>{
      const path=join(this.computeDir,turnKey+'.json');
      if(await readJSON(path,null))return;
      const claims=new Set(callKeys);
      if(claims.size && (await this.computeRows()).some(turn=>turn.callKeys?.some(key=>claims.has(key))))return;
      await mkdir(this.computeDir,{recursive:true,mode:0o700});
      await atomicJSON(path,{turnKey,occurredAt,callKeys,factIds,events:wires.map(wire=>({wire,delivery:null}))});
    });
  }
  async markCompute(turnKey,eventId,delivery){
    return this.mutate(async()=>{
      const path=join(this.computeDir,turnKey+'.json'),turn=await readJSON(path,null);
      const row=turn?.events.find(item=>item.wire.eventId===eventId);
      if(!row)throw Error('AGENT_FACT_CHANGED');
      row.delivery=delivery;
      await atomicJSON(path,turn);
    });
  }
  async prune(settings,now=Date.now()){
    if(!settings)return;
    return this.mutate(async()=>{
      for(const row of await this.rows())if(Date.parse(row.occurredAt)<now-settings.backfillWindowDays*86400000){await rm(join(this.dir,`${row.factId}.json`),{force:true});}
      for(const turn of await this.computeRows()){
        if(Date.parse(turn.occurredAt)<now-settings.backfillWindowDays*86400000){
          await rm(join(this.computeDir,turn.turnKey+'.json'),{force:true});
        }
      }
      let stops;try{stops=await readdir(this.stopDir);}catch(error){if(error.code!=='ENOENT')throw error;stops=[];}
      for(const name of stops.filter(n=>/^[a-f0-9]{64}\.json$/.test(n))){const entry=await readJSON(join(this.stopDir,name),null);if(!(Date.parse(entry?.at)>=now-settings.backfillWindowDays*86400000))await rm(join(this.stopDir,name),{force:true});}
      let names;try{names=await readdir(this.installDir);}catch(error){if(error.code!=='ENOENT')throw error;names=[];}
      for(const name of names.filter(n=>/^[a-f0-9-]{36}\.json$/.test(n))){const path=join(this.installDir,name),entry=await readJSON(path,null);if(entry?.wire&&Date.parse(entry.wire.occurredAt)<now-settings.backfillWindowDays*86400000)await atomicJSON(path,{eventId:entry.eventId,delivery:{state:'expired',code:'INSTALL_WINDOW_EXPIRED'}});}
    });
  }
  async eligible(catalog,now=Date.now()){
    const cutoff=now-catalog.settings.backfillWindowDays*86400000,result=[];
    for(const row of await this.rows()){
      if(!['attributed','unverified'].includes(row.disposition)||!owner(row)||Date.parse(row.occurredAt)<cutoff||Date.parse(row.occurredAt)>now||(row.success===null&&(catalog.settings.countUnconfirmedCalls!==true||row.channel==='codex'&&row.feature.startsWith('skill:'))))continue; // Codex skill results come from its journal.
      const matches=catalog.plugins.filter(item=>matchesCatalogIdentity(row,item));
      const owners=[...new Map(matches.map(item=>[item.hanaRef,item])).values()];
      if(owners.length===1&&matches.some(item=>matchesCatalog(row,item)))result.push({...row,hanaRef:owners[0].hanaRef});
    }return result;
  }
  async pending(catalog,now=Date.now()){return (await this.eligible(catalog,now)).filter(row=>!row.delivery);}
  async installState(eventId){if(!/^[a-f0-9-]{36}$/.test(eventId))throw Error('AGENT_EVENT_INVALID');return readJSON(join(this.installDir,`${eventId}.json`),null);}
  async freezeInstall(factId,wire){return this.mutate(async()=>{
    const existing=await this.installState(wire.eventId);if(existing)return existing.wire??null;
    const row=await readJSON(join(this.dir,`${factId}.json`),null);
    if(!row||wire.action!=='install'||['success','channel','feature','occurredAt'].some(key=>row[key]!==wire[key]))throw Error('AGENT_FACT_CHANGED');
    await mkdir(this.installDir,{recursive:true,mode:0o700});await atomicJSON(join(this.installDir,`${wire.eventId}.json`),{eventId:wire.eventId,wire});return wire;
  });}
  async markInstall(eventId,delivery){return this.mutate(async()=>{
    const path=join(this.installDir,`${eventId}.json`),entry=await readJSON(path,null);if(!entry)throw Error('AGENT_FACT_CHANGED');
    // Terminal dedup metadata is not a retained usage record. Unknown signed bytes stay frozen until local expiry.
    await atomicJSON(path,delivery.state==='unconfirmed'?{...entry,delivery}:{eventId,delivery});
  });}
  async mark(factId,delivery){return this.mutate(async()=>{const path=join(this.dir,`${factId}.json`),row=await readJSON(path,null);if(row)await atomicJSON(path,{...row,delivery});});}
  async freezeWire(factId,wire){return this.mutate(async()=>{
    const path=join(this.dir,`${factId}.json`),row=await readJSON(path,null);if(!row)throw new Error('AGENT_FACT_CHANGED');
    if(row.wire)return row.wire;
    if(['success','channel','feature','occurredAt'].some(key=>row[key]!==wire[key]))throw new Error('AGENT_FACT_CHANGED');
    await atomicJSON(path,{...row,wire});return wire;
  });}
  async withdraw(){return this.mutate(async()=>{await rm(this.dir,{recursive:true,force:true});await rm(this.installDir,{recursive:true,force:true});await rm(this.computeDir,{recursive:true,force:true});await rm(this.stopDir,{recursive:true,force:true});await rm(join(this.root,'skill-sessions'),{recursive:true,force:true});await rm(join(this.root,'remote-inventory-diagnostics.json'),{force:true});});}
}
