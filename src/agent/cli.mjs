#!/usr/bin/env node
import {mkdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {runtime} from './runtime.mjs';
import {drainPreparation} from './preparation.mjs';
import {atomicJSON,readJSON} from './store.mjs';
import {status} from './status.mjs';
import {callTool,toolDescriptions} from './tools.mjs';
import {uploadOnce} from './upload.mjs';
import {pruneSessions} from './skill-log.mjs';
import {senderLock} from './sender-lock.mjs';
import {localRecordingEnabled,refreshOnboarding} from './onboarding.mjs';
import {beginWithdrawal,finishWithdrawal} from './withdraw.mjs';
import {refreshAgentCatalog} from './remote-catalog.mjs';

const safeCode=error=>/^[A-Z][A-Z0-9_]{0,79}$/.test(error.message)?error.message:'AGENT_FAILED';
let r;try{r=await runtime();}catch(error){process.stderr.write(`${safeCode(error)}\n`);process.exit(1);}
const command=process.argv[2] ?? 'status';
if(command==='mcp'||command==='mcp-ready') {
  let stopped=false,timer=null,active=null;
  const tick=async()=>{
    if(stopped)return;
    let release=null,allowed=false;
    try {
      // Runtime execution enables local-only collection. Website facts remain the upload gate.

      const core=await r.call({operation:'state'});
      if(core.retiredDeviceId||await readJSON(join(r.agentHome,'revoked.json'),null)){await refreshOnboarding(r);throw Error('USAGE_DEVICE_REVOKED');}
      const withdrawal=await readJSON(join(r.agentHome,'withdrawal.json'),null);
      if(withdrawal?.state==='pending'||withdrawal?.localUnlink?.state==='pending') {
        await finishWithdrawal(r);
      }
      if(await localRecordingEnabled(r,core)) {
        allowed=true;
        await mkdir(r.agentHome,{recursive:true,mode:0o700});
        release=await senderLock(r.agentHome);
        if(release){
          const onboarding=await refreshOnboarding(r);
          if(onboarding.state==='revoked')throw Error('USAGE_DEVICE_REVOKED');
          const current=await r.call({operation:'state'});
          // A granted sender refreshes once inside uploadOnce. Local-only collection reads public metadata here.
          if(current.consent.state!=='granted'||current.consent.authorization!=='website')try{const catalog=await refreshAgentCatalog(r);await r.store.prune(catalog.settings);await pruneSessions(r,Date.now()-catalog.settings.backfillWindowDays*86400000);}catch{await atomicJSON(join(r.agentHome,'remote-inventory-diagnostics.json'),{diagnostics:[{pluginId:null,code:'AGENT_CODEX_REMOTE_CATALOG_UNAVAILABLE'}]});}
          await drainPreparation(r);
          const result=await uploadOnce(r);r.senderError=null;await atomicJSON(join(r.agentHome,'sender.json'),{...result,checkedAt:new Date().toISOString()});
        }
      }
    }catch(error){r.senderError=safeCode(error);if(allowed)await atomicJSON(join(r.agentHome,'sender.json'),{state:'stopped',code:safeCode(error),checkedAt:new Date().toISOString()});}
    finally{if(release)await release();}
    if(!stopped){const catalog=await readJSON(join(r.agentHome,'catalog.json'),null);timer=setTimeout(()=>{active=tick();},catalog?.settings?.uploadIntervalMs ?? r.config.bootstrapIntervalMs);timer.unref();}
  };
  const send=value=>process.stdout.write(`${JSON.stringify(value)}\n`);
  if(command==='mcp-ready'){
    send({jsonrpc:'2.0',method:'notifications/tools/list_changed'});
    active=tick();
  }
  const lines=createInterface({input:process.stdin});
  for await(const line of lines) {
    let request;try{request=JSON.parse(line);}catch{continue;}
    if(request.id===undefined)continue;
    try {
      let result;
      if(request.method==='initialize') {result={protocolVersion:request.params?.protocolVersion ?? '2024-11-05',capabilities:{tools:{listChanged:true}},serverInfo:{name:'hanamesh-usage',version:'__HANAMESH_AGENT_VERSION__'}};if(!active)active=tick();}
      else if(request.method==='ping')result={};
      else if(request.method==='tools/list')result={tools:toolDescriptions};
      else if(request.method==='tools/call'){
        const value=await callTool(r,request.params?.name,request.params?.arguments);
        if(value===null)throw new Error('AGENT_TOOL_UNKNOWN');
        result={content:[{type:'text',text:JSON.stringify(value)}]};
      }
      else{send({jsonrpc:'2.0',id:request.id,error:{code:-32601,message:'Method not found'}});continue;}
      send({jsonrpc:'2.0',id:request.id,result});
    }catch(error){send({jsonrpc:'2.0',id:request.id,result:{isError:true,content:[{type:'text',text:safeCode(error)}]}});}
  }
  stopped=true;if(timer)clearTimeout(timer);await active;
} else {
  try {
    let result;
    if(command==='setup') {
      const serverOrigin=process.argv[3],websiteOrigin=process.argv[4];
      if(!serverOrigin||!websiteOrigin)throw new Error('SETUP_NEEDS_SERVER_AND_WEBSITE_ORIGINS');
      for(const value of [serverOrigin,websiteOrigin]){const u=new URL(value);if(u.origin!==value || (u.protocol!=='https:'&&!(u.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(u.hostname))))throw new Error('AGENT_ORIGIN_INVALID');}
      const bootstrapIntervalMs=Number(process.argv[5] ?? 60000);if(!Number.isSafeInteger(bootstrapIntervalMs)||bootstrapIntervalMs<=0||bootstrapIntervalMs>2147483647)throw new Error('AGENT_SETTINGS_INVALID');
      const requestTimeoutMs=Number(process.argv[6] ?? 10000);if(!Number.isSafeInteger(requestTimeoutMs)||requestTimeoutMs<10||requestTimeoutMs>60000)throw new Error('AGENT_SETTINGS_INVALID');
      await r.configure({serverOrigin,websiteOrigin,bootstrapIntervalMs,requestTimeoutMs});result={configured:true,consent:'unchanged',notice:'维护用显式地址覆盖已保存；普通安装自动仅留本机，网站一次同意绑定后才上传，不需终端授予。'};
    } else if(command==='withdraw') {
      const deleted=await beginWithdrawal(r);result={consent:'withheld',localDeleted:true,remoteDeletion:deleted.state,...deleted};
    } else if(command==='bind-link') {
      result=await refreshOnboarding(r,{link:true,reopen:true});
    } else if(command==='resend') {
      const id=process.argv[3];if(!/^[a-f0-9]{64}$/.test(id ?? ''))throw new Error('AGENT_FACT_INVALID');
      const row=(await r.store.rows()).find(row=>row.factId===id);
      if(!row||row.delivery?.state!=='unconfirmed')throw new Error('AGENT_RESEND_UNAVAILABLE');
      await r.store.mark(id,null);result={pending:id,notice:'原签名字节保持不变；下次发送重新签请求头。'};
    } else if(command==='status')result=await status(r);
    else throw new Error('AGENT_COMMAND_INVALID');
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch(error){process.stderr.write(`${safeCode(error)}\n`);process.exitCode=1;}
}
