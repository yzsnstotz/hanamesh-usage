import {readFile,readdir,lstat} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {readJSON} from './store.mjs';
import {remotePlugins} from './codex-remote.mjs';
import {claudeKey,githubOwnerKey} from './catalog.mjs';

// Native multi-host manifest takes precedence (https://antigravity.google/docs/build-plugins/).
async function antigravityOwner(root) {
  for(const dir of ['.antigravity-plugin','','.claude-plugin']) {
    try {
      if(dir&&!(await lstat(join(root,dir))).isDirectory())continue;
      const path=join(root,dir,'plugin.json');
      if(!(await lstat(path)).isFile())return;
      const manifest=await readJSON(path,null);
      if(manifest===null||typeof manifest!=='object'||Array.isArray(manifest))return;
      // agy generates a root manifest without the repository and keeps the author's own file beside it.
      if(!Object.hasOwn(manifest,'repository'))continue;
      const repository=manifest.repository;
      const url=typeof repository==='string'?repository:repository?.url;
      if(typeof url!=='string')return;
      const source=url.trim();
      const match=/^(?:(?:git\+)?(?:https?|git|ssh):\/\/(?:git@)?github\.com\/|git@github\.com:)([a-z0-9][a-z0-9-]*)\/([\w.-]+)(?:[/?#]|$)/i.exec(source)
        ?? /^(?:github:)?([a-z0-9][a-z0-9-]*)\/([\w.-]+)(?:#.*)?$/i.exec(source);
      if(match&&match[2]!=='.'&&match[2]!=='..')return githubOwnerKey(match[1]);
      return;
    } catch(error) {
      if(error.code!=='ENOENT')return; // Optional metadata must not disable unrelated plugins.
    }
  }
}

const safeName = value => typeof value==='string' && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value);
async function describe(pluginId,root,mcpFile='.mcp.json') {
  const [pluginName,marketplace]=pluginId.split('@');
  if(!safeName(pluginName)||!safeName(marketplace))throw new Error('AGENT_INVENTORY_INVALID');
  const mcp=await readJSON(join(root,mcpFile),{});
  let skills=[];try{skills=(await readdir(join(root,'skills'),{withFileTypes:true})).filter(item=>item.isDirectory()&&safeName(item.name)).map(item=>item.name);}catch(error){if(error.code!=='ENOENT')throw error;}
  return {pluginId,pluginName,marketplace,root:resolve(root),mcpServers:Object.keys(mcp.mcpServers ?? mcp).filter(safeName),skills};
}
/** Read only the selected host's installed metadata, never session histories or credentials. */
export async function installedPlugins(channel,hostHome,options={}) {
  const result=[];
  if(channel==='claude') {
    const installed=await readJSON(join(hostHome,'plugins/installed_plugins.json'),{plugins:{}});
    const settings=await readJSON(join(hostHome,'settings.json'),{});
    const markets=new Map();
    for(const [id,rows] of Object.entries(installed.plugins)) {
      if(settings.enabledPlugins?.[id]===false)continue;
      for(const row of rows) if(typeof row.installPath==='string'){
        const plugin=await describe(id,row.installPath);
        if(!markets.has(plugin.marketplace))markets.set(plugin.marketplace,await claudeSources(hostHome,plugin.marketplace));
        // Installs from the official directory name their repository on the row itself and have no local market.
        const key=row.directoryRepositoryKey===undefined?markets.get(plugin.marketplace).get(plugin.pluginName):directoryKey(row.directoryRepositoryKey);
        if(key)plugin.claudeSourceKey=key;
        // An update can come from a market that has since moved to another repository, so both times count.
        const changed=[row.installedAt,row.lastUpdated].map(value=>typeof value==='string'?Date.parse(value):NaN);
        if(changed.every(Number.isFinite))plugin.sourceSince=Math.max(...changed);
        result.push(plugin);
      }
    }
  } else if(channel==='codex') {
    let config;try{config=await readFile(join(hostHome,'config.toml'),'utf8');}catch(error){if(error.code==='ENOENT')config='';else throw error;}
    const sources=await codexSources(hostHome,config);
    let table=null;
    for(const raw of config.split('\n')) {
      const header=/^\[plugins\."([^"\\]+)"\]\s*(?:#.*)?$/.exec(raw.trim());
      if(header){table=header[1];continue;}if(raw.trim().startsWith('[')){table=null;continue;}
      if(!table || !/^enabled\s*=\s*true\s*(?:#.*)?$/.test(raw.trim()))continue;
      const [name,market]=table.split('@');if(!safeName(name)||!safeName(market))throw new Error('AGENT_INVENTORY_INVALID');
      if(market==='openai-curated-remote')continue; // Config alone never enables a remote install.
      const root=join(hostHome,'plugins/cache',market,name);
      let versions;try{versions=await readdir(root,{withFileTypes:true});}catch(error){if(error.code==='ENOENT')throw new Error('AGENT_INSTALLATION_UNREADABLE');throw error;}
      // Config does not identify an active cache revision; several revisions remain ambiguous rather than choosing latest.
      for(const version of versions.filter(item=>item.isDirectory()))result.push({...await describe(table,join(root,version.name)),...await sources(market,name)});
    }
    const remote=await remotePlugins(hostHome,options.remote);result.push(...remote.plugins);
    options.diagnostics?.push(...remote.diagnostics);
  } else if(channel==='antigravity') {
    // `agy plugin install` writes one directory per plugin and the enable flag to config/config.json (agy 1.5.30).
    const settings=await readJSON(join(hostHome,'config/config.json'),{});
    let rows;try{rows=await readdir(join(hostHome,'config/plugins'),{withFileTypes:true});}catch(error){if(error.code==='ENOENT')rows=[];else throw error;}
    for(const row of rows) {
      if(!row.isDirectory()||!safeName(row.name)||settings.plugins?.[row.name]?.enabled===false)continue;
      const plugin=await describe(`${row.name}@antigravity`,join(hostHome,'config/plugins',row.name),'mcp_config.json');
      const key=await antigravityOwner(plugin.root);
      if(key)plugin.githubOwnerKey=key;
      result.push(plugin);
    }
  } else throw new Error('AGENT_CHANNEL_REQUIRED');
  // Deduplicate identical install rows, retain different roots as ambiguity.
  return [...new Map(result.map(row=>[`${row.pluginId}:${row.root}`,row])).values()];
}

const githubRepo=url=>typeof url==='string'?/^(?:https:\/\/github\.com\/|git@github\.com:|(?:https:\/\/)?github:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(url)?.[1]:undefined;
const folder=path=>typeof path==='string'?path.replace(/^\.\//,'').replace(/\/$/,'')||null:path??null;
/** `github.com/owner/repo#folder`, as Claude records it; nothing after `#` is the repository root. */
function directoryKey(value){
 const match=typeof value==='string'&&/^github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?(?:#(.*))?$/i.exec(value);
 return match?claudeKey(match[1],folder(match[2])):undefined;
}
async function claudeSources(home,market){
 const result=new Map();
 try{
  const known=await readJSON(join(home,'plugins/known_marketplaces.json'),{});
  const meta=known?.[market];
  const root=meta?.installLocation??join(home,'plugins/marketplaces',market);
  const manifest=await readJSON(join(root,'.claude-plugin/marketplace.json'),null);
  if(manifest?.name!==market||!Array.isArray(manifest.plugins))return result;
  for(const entry of manifest.plugins){
   if(!safeName(entry?.name))continue;
   const source=entry.source;
   let repo,path;
   if(typeof source==='string'){
    // Only a relative plugin belongs to the marketplace tree: `.`, `./folder`, or a bare name under metadata.pluginRoot.
    const root=manifest.metadata?.pluginRoot;
    if(source==='.')path=null;
    else if(source.startsWith('./'))path=source;
    else if(safeName(source)&&typeof root==='string')path=[root==='.'?null:folder(root),source].filter(Boolean).join('/');
    else continue;
    const from=meta?.source;
    repo=from?.source==='github'?from.repo:from?.source==='git'?githubRepo(from.url):undefined;
   }else if(source?.source==='github'){
    repo=source.repo;path=source.path;
   }else if(['url','git-subdir'].includes(source?.source)&&typeof source.url==='string'){
    repo=githubRepo(source.url)??(source.source==='git-subdir'?source.url:undefined);path=source.path;
    if(source.source==='git-subdir'&&!path)repo=undefined;
   }
   result.set(entry.name,result.has(entry.name)?undefined:claudeKey(repo,folder(path)));
  }
  return result;
 }catch{return new Map();}
}

// The manifest places Codex reads, in its order (codex-rs/core-plugins/src/marketplace.rs, rust-v0.178.0).
const codexManifests=['.agents/plugins/marketplace.json','.agents/plugins/api_marketplace.json','.claude-plugin/marketplace.json','.cursor-plugin/marketplace.json'];
// Codex reserves these names, refuses them from any other source and keeps its own copy of openai/plugins here.
const codexOwn=new Map([['openai-curated',codexManifests[0]],['openai-api-curated',codexManifests[1]]]);
/** The marketplace tables `codex plugin marketplace add` writes: `source_type` and `source`, both strings. */
function codexMarkets(config){
 const markets=new Map();let table=null;
 for(const raw of config.split('\n')){
  const line=raw.trim(),header=/^\[marketplaces\.(?:"([^"\\]+)"|'([^']+)'|([\w-]+))\]\s*(?:#.*)?$/.exec(line);
  if(header){table={};markets.set(header[1]??header[2]??header[3],table);continue;}
  if(line.startsWith('[')){table=null;continue;}
  const value=table&&/^(source_type|source)\s*=\s*(?:'([^']*)'|("(?:[^"\\]|\\.)*"))\s*(?:#.*)?$/.exec(line);
  if(value)try{table[value[1]]=value[2]??JSON.parse(value[3]);}catch{}
 }
 return markets;
}
/** A Git address as digests. A remote address that names no GitHub repository is a known different source; only an
 * address on this computer is no source at all. The host is never taken from behind `?`, `#` or a backslash. */
function codexKeys(url,path){
 if(typeof url!=='string')return {};
 const address=url.trim(),short=/^([\w-][\w.-]*\/[\w.-]+?)(?:\.git)?$/.exec(address);
 const remote=/^(?:https?|ssh|git):\/\/(?:[^@/?#\\]*@)?([^@:/?#\\]+)(?::\d+)?\/(.*)$/i.exec(address)??/^[\w.-]+@([^@:/?#\\]+):\/?(.*)$/.exec(address);
 const repo=short?.[1]??(remote&&/^(?:www\.|ssh\.)?github\.com$/i.test(remote[1])?/^([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(remote[2])?.[1]:undefined);
 const codexRepoKey=claudeKey(repo,null);
 if(codexRepoKey){const codexSourceKey=claudeKey(repo,path);return codexSourceKey?{codexRepoKey,codexSourceKey}:{};}
 return /^(?!file:)[a-z][a-z\d+.-]*:\/\/|^[^@/\\]+@[^:/\\]+:/i.test(address)?{codexRepoKey:createHash('sha256').update(JSON.stringify([address])).digest('hex')}:{};
}
async function codexSources(home,config){
 const markets=codexMarkets(config),manifests=new Map();
 const read=async market=>{
  const own=codexOwn.get(market),meta=markets.get(market),local=meta?.source_type==='local';
  if(!own&&!meta)return;
  const root=own?join(home,'.tmp/plugins'):local?meta.source:join(home,'.tmp/marketplaces',market);
  if(typeof root!=='string'||!root)return;
  for(const file of own?[own]:codexManifests){
   const manifest=await readJSON(join(root,file),null);
   if(manifest!==null)return manifest.name===market&&Array.isArray(manifest.plugins)?{plugins:manifest.plugins,url:own?'https://github.com/openai/plugins':local?undefined:meta.source}:undefined;
  }
 };
 return async(market,name)=>{
  try{
   if(!manifests.has(market))manifests.set(market,await read(market).catch(()=>undefined));
   const manifest=manifests.get(market),entries=manifest?.plugins.filter(entry=>entry?.name===name);
   if(entries?.length!==1)return {};
   const source=entries[0].source,own=typeof source==='string'?source:source?.source==='local'?source.path:undefined;
   if(own!==undefined)return typeof own==='string'&&/^\.(?:\/|$)/.test(own)?codexKeys(manifest.url,own==='.'?null:folder(own)):{};
   if(source?.source==='url'||source?.source==='git-subdir'&&source.path)return codexKeys(source.url,folder(source.path));
  }catch{}
  return {};
 };
}
