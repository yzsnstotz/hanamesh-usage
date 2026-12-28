import {DEFAULT_AGENT_ORIGINS} from './profile.mjs';
import {spawn} from 'node:child_process';
import {realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {join,resolve,sep} from 'node:path';
import {mkdir} from 'node:fs/promises';
import {readJSON,atomicJSON,AgentStore} from './store.mjs';

export function hostContext(env=process.env,pluginRoot=fileURLToPath(new URL('../../',import.meta.url))) {
  const canonical=path=>{try{return realpathSync.native(path);}catch{return resolve(path);}};
  const root=canonical(pluginRoot);
  const inside=home=>home&&root.startsWith(canonical(home)+sep);
  const posix=root.split(sep).join('/'),antigravity=posix.lastIndexOf('/.gemini/config/plugins/');
  let channel=env.HANAMESH_AGENT_CHANNEL;
  if(!channel)channel=antigravity>=0?'antigravity':inside(env.CLAUDE_CONFIG_DIR)||posix.includes('/.claude/plugins/cache/')?'claude':inside(env.CODEX_HOME||join(homedir(),'.codex'))||posix.includes('/.codex/plugins/cache/')?'codex':'claude';
  // Antigravity App, CLI and IDE share ~/.gemini/config/plugins/<name>; the host home is the enclosing .gemini directory.
  if(channel==='antigravity')return {channel,home:antigravity>=0?root.slice(0,antigravity+'/.gemini'.length):join(homedir(),'.gemini')};
  return {channel,home:channel==='codex'?(env.CODEX_HOME ?? join(homedir(),'.codex')):(env.CLAUDE_CONFIG_DIR ?? join(homedir(),'.claude'))};
}

export function locations(env=process.env) {
  const sharedHome=resolve(env.HANAMESH_SHARED_HOME ?? join(homedir(),'.hanamesh-shared'));
  return {sharedHome,agentHome:resolve(env.HANAMESH_AGENT_HOME ?? join(sharedHome,'agent/usage')),
    coreCLI:env.HANAMESH_CORE_AGENT_CLI ?? fileURLToPath(new URL('../../runtime/core/lib/agent-cli.js',import.meta.url))};
}
export async function runtime(env=process.env) {
  if(Number(process.versions.node.split('.')[0])!==24||!process.versions.sqlite)throw new Error('AGENT_NODE24_SQLITE_REQUIRED');
  const paths=locations(env);
  const saved=await readJSON(join(paths.agentHome,'config.json'),null);
  if(saved!==null&&(!saved||!Object.hasOwn(saved,'serverOrigin')||!Object.hasOwn(saved,'websiteOrigin')))throw Error('AGENT_CONFIGURATION_REQUIRED');
  const defaults=DEFAULT_AGENT_ORIGINS;
  const config={bootstrapIntervalMs:60000,requestTimeoutMs:10000,...(saved??defaults)};
  if(!config.serverOrigin||!config.websiteOrigin)throw Error('AGENT_CONFIGURATION_REQUIRED');
  const local=v=>['127.0.0.1','localhost','[::1]'].includes(new URL(v).hostname);
  if(local(config.serverOrigin)!==local(config.websiteOrigin)||(config.serverOrigin===defaults.serverOrigin)!==(config.websiteOrigin===defaults.websiteOrigin))throw Error('AGENT_CONFIGURATION_PAIR_REQUIRED');
  if(!Number.isSafeInteger(config.bootstrapIntervalMs)||config.bootstrapIntervalMs<1||config.bootstrapIntervalMs>2147483647||!Number.isSafeInteger(config.requestTimeoutMs)||config.requestTimeoutMs<10||config.requestTimeoutMs>60000)throw new Error('AGENT_SETTINGS_INVALID');
  for(const key of ['serverOrigin','websiteOrigin'])if(config[key]!==null){const url=new URL(config[key]);if((url.protocol!=='https:' && !(url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname)))||url.origin!==config[key])throw new Error('AGENT_ORIGIN_INVALID');}
  const call= input=>new Promise((resolveResult,reject)=>{
    const child=spawn(process.execPath,[paths.coreCLI],{stdio:['pipe','pipe','pipe'],env:{PATH:env.PATH,HOME:env.HOME ?? homedir(),TMPDIR:env.TMPDIR,SystemRoot:env.SystemRoot,USERPROFILE:env.USERPROFILE,TEMP:env.TEMP,TMP:env.TMP}});
    let stdout='';child.stdout.setEncoding('utf8').on('data',chunk=>{stdout+=chunk;});
    child.stderr.on('data',chunk=>process.stderr.write(chunk));child.on('error',()=>reject(new Error('CORE_AGENT_UNAVAILABLE')));
    child.on('close',()=>{try{const value=JSON.parse(stdout);if(value.error)reject(new Error(value.error.code));else resolveResult(value.result);}catch{reject(new Error('CORE_AGENT_RESPONSE_INVALID'));}});
    child.stdin.on('error',()=>{});child.stdin.end(JSON.stringify({config:{...config,timeoutMs:config.requestTimeoutMs,sharedHome:paths.sharedHome},input}));
  });
  const preparationPath=join(paths.sharedHome,'runtime',`node-v24.13.1-${process.platform==='win32'?'win':process.platform}-${process.arch}`,'prepare-state.json');
  const runtimePreparation=async()=>{
    for(let attempt=0;;attempt++){
      try{const value=await readJSON(preparationPath,null);if(process.platform!=='win32'||value!==null||attempt===19)return value;}
      catch(error){if(process.platform!=='win32'||attempt===19||!['EBUSY','EACCES','ENOENT'].includes(error.code))throw error;}
      await new Promise(resolve=>setTimeout(resolve,5));
    }
  };
  return {...paths,config,call,env,runtimePreparation,host:hostContext(env),store:new AgentStore(paths.agentHome,{timeoutMs:config.requestTimeoutMs}),
    async configure(value){await mkdir(paths.agentHome,{recursive:true,mode:0o700});await atomicJSON(join(paths.agentHome,'config.json'),value);},
  };
}
export async function requestJSON(origin,path,init={},timeoutMs=10000) {
  const response=await fetch(new URL(path,origin),{...init,redirect:'error',credentials:'omit',signal:AbortSignal.timeout(timeoutMs)});
  const failure=(code,facts={})=>{
    const after=response.headers.get('retry-after'),seconds=/^\d{1,9}$/.test(after??'')?Number(after)*1000:Date.parse(after??'')-Date.now();
    return Object.assign(new Error(code),{status:response.status,readable:false,retryAfterMs:Number.isFinite(seconds)?seconds:null,...facts});
  };
  let body;try{body=await response.json();}catch{throw failure(response.ok?'AGENT_RESPONSE_INVALID':`AGENT_HTTP_${response.status}_UNREADABLE`);}
  if(!response.ok){
    const readable=/^[A-Z][A-Z0-9_]{0,79}$/.test(body?.error?.code);
    throw failure(readable?body.error.code:`AGENT_HTTP_${response.status}`,{readable,durability:body?.error?.durability});
  }
  return body;
}
