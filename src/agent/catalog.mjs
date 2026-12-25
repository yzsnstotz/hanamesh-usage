import {createHash} from 'node:crypto';

// Antigravity has no installation source ID. Compare only the publisher across host-specific repositories.
// Keep the digest on the local call so a later reinstall cannot change its attribution.
export const githubOwnerKey = owner => createHash('sha256').update(owner.toLowerCase()).digest('hex');

export function matchesCatalogIdentity(row,item) {
  if(item.channel!==row.channel)return false;
  if(row.channel==='claude')return !row.remote&&!item.remotePluginId&&item.pluginId===row.pluginId&&
    !!row.claudeSourceKey&&row.claudeSourceKey===claudeKey(item.githubRepo,item.repoSubdirectory);
  if(row.remote)return item.remotePluginId===row.remote.remotePluginId;
  if(item.remotePluginId!==undefined||item.pluginId!==row.pluginId)return false;
  // The catalog names a Codex folder only once Registry sends it; until then the repository alone decides.
  if(row.channel==='codex'&&row.codexRepoKey)return item.repoSubdirectory===undefined?
    row.codexRepoKey===claudeKey(item.githubRepo,null):!!row.codexSourceKey&&row.codexSourceKey===claudeKey(item.githubRepo,item.repoSubdirectory);
  // Older records and installations without a recognizable repository retain name-based matching.
  return row.channel!=='antigravity'||!row.githubOwnerKey||
    (typeof item.githubRepo==='string'&&githubOwnerKey(item.githubRepo.split('/')[0])===row.githubOwnerKey);
}

// An installed Store plugin can contain more skills than its verified catalog entry.
export function matchesCatalog(row,item) {
  if(!matchesCatalogIdentity(row,item))return false;
  if(row.channel!=='codex'||!row.remote||!row.feature?.startsWith('skill:'))return true;
  return Array.isArray(item.skills)&&item.skills.includes(row.feature.slice('skill:'.length));
}

const token=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value);
const knownChannels=new Set(['claude','codex','antigravity']);
export function validateCatalog(value) {
  if(value?.schemaVersion!==1||value.eventProtocol!=='hm-agent-v1'||!Array.isArray(value.plugins)||new Date(value.generatedAt).toISOString()!==value.generatedAt)throw new Error('AGENT_CATALOG_INVALID');
  const s=value.settings;
  if(!s||typeof s.countUnconfirmedCalls!=='boolean'||!['uploadIntervalMs','catalogRefreshMs'].every(key=>Number.isSafeInteger(s[key])&&s[key]>0&&s[key]<=2147483647)||!Number.isSafeInteger(s.backfillWindowDays)||s.backfillWindowDays<0)throw new Error('AGENT_SETTINGS_INVALID');
  const plugins=[];
  for(const p of value.plugins) {
    if(!p||typeof p!=='object'||Array.isArray(p)||typeof p.channel!=='string'||!p.channel)throw Error('AGENT_CATALOG_INVALID');
    if(!knownChannels.has(p.channel))continue;
    plugins.push(p);
    if(typeof p.hanaRef!=='string')throw Error('AGENT_CATALOG_INVALID');
    const remoteId=p.remotePluginId;
    if(remoteId!==undefined){if(typeof remoteId!=='string'||!remoteId)throw Error('AGENT_CATALOG_INVALID');continue;}
    if(!token(p.pluginName)||!token(p.marketplace)||p.pluginId!==`${p.pluginName}@${p.marketplace}`||!/^\w[\w.-]*\/\w[\w.-]*$/.test(p.githubRepo)||!Array.isArray(p.mcpServers)||!p.mcpServers.every(token)||!Array.isArray(p.skills)||!p.skills.every(token))throw Error('AGENT_CATALOG_INVALID');
  }
  return plugins.length===value.plugins.length?value:{...value,plugins};
}

// Keep the plugin's repository unit at observation time. Only this digest
// survives a reinstall. Git paths are case-sensitive.
export function claudeKey(repo,path){
 if(typeof repo!=='string'||!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(repo))return;
 if(path!==null&&(typeof path!=='string'||path.split('/').some(p=>p===''||p==='.'||p==='..'||/[\\\p{Cc}]/u.test(p))))return;
 return createHash('sha256').update(JSON.stringify([repo.toLowerCase(),path])).digest('hex');
}

/** The repository and repository-folder digests a Codex installation gives to its calls. */
export const codexSource=(channel,value)=>channel!=='codex'?{}:Object.fromEntries(['codexRepoKey','codexSourceKey'].filter(key=>value[key]!==undefined).map(key=>[key,value[key]]));
