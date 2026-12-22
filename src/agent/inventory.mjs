import {readFile,readdir,lstat} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {readJSON} from './store.mjs';
import {remotePlugins} from './codex-remote.mjs';
import {githubOwnerKey} from './catalog.mjs';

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
    for(const [id,rows] of Object.entries(installed.plugins)) {
      if(settings.enabledPlugins?.[id]===false)continue;
      for(const row of rows) if(typeof row.installPath==='string')result.push(await describe(id,row.installPath));
    }
  } else if(channel==='codex') {
    let config;try{config=await readFile(join(hostHome,'config.toml'),'utf8');}catch(error){if(error.code==='ENOENT')config='';else throw error;}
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
      for(const version of versions.filter(item=>item.isDirectory()))result.push(await describe(table,join(root,version.name)));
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
