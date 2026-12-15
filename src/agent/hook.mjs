import {runtime,hostContext,locations} from './runtime.mjs';
import {drainPreparation} from './preparation.mjs';
import {projectHook,hookCallIdentity,hookOutcome,antigravityReadPath} from './project.mjs';
import {installedPlugins} from './inventory.mjs';
import {agentLock} from './sender-lock.mjs';
import {mkdir} from 'node:fs/promises';
import {writeSync} from 'node:fs';
import {firstConsentNotice} from './notice.mjs';
import {localRecordingEnabled} from './onboarding.mjs';
import {join} from 'node:path';
import {atomicJSON,AgentStore} from './store.mjs';
import {transcriptLocator} from './transcript.mjs';
import {rememberSession} from './skill-log.mjs';
import {antigravityHookPayload,antigravityHookReply} from './antigravity.mjs';
const event=process.argv[process.argv.indexOf('--event')+1];
let r=null,boundary=null;
try{
 // Antigravity reads every hook's stdout: PreToolUse must carry a decision, so the reply is written (synchronously)
 // before any work that can fail, including runtime start.
 const antigravity=hostContext().channel==='antigravity';
 if(antigravity)writeSync(1,antigravityHookReply(event)+'\n');
 const chunks=[];for await(const chunk of process.stdin)chunks.push(Buffer.from(chunk));
 const raw=JSON.parse(Buffer.concat(chunks).toString('utf8'));
 const payload=antigravity?antigravityHookPayload(raw):raw;
 // Until this boundary is recorded, the conversation's next turn has an unknown start (see finally); set before any work that can fail.
 if(antigravity&&['SessionStart','Stop'].includes(event))boundary=transcriptLocator(payload,'antigravity')?.sessionKey??null;
 r=await runtime();
 await drainPreparation(r);
 if(payload.hook_event_name!==event)throw Error('AGENT_HOOK_EVENT_MISMATCH');
 const stop=event==='Stop'&&['claude','antigravity'].includes(r.host.channel);
 const tool=payload.tool_name,command=payload.tool_input?.cmd??payload.tool_input?.command;
 const agyTool=antigravity&&typeof tool==='string'&&(tool.startsWith('mcp_')||tool==='call_mcp_tool'||/SKILL\.md$/.test(antigravityReadPath(tool,payload.tool_input)??''));
 if(event!=='SessionStart'&&!stop&&!agyTool&&!(typeof tool==='string'&&tool.startsWith('mcp__'))&&tool!=='Skill'&&!(r.host.channel==='codex'&&['Bash','exec_command','functions.exec_command'].includes(tool)&&typeof command==='string'&&/SKILL\.md['"]?\s*$/.test(command)))process.exit(0);
 const state=await r.call({operation:'state'});
 if(!await localRecordingEnabled(r,state))process.exitCode=0;
 else{
  // Antigravity: owner decided no first-binding notice; SessionStart only marks where the first turn starts.
  if(event==='SessionStart'&&!antigravity){await rememberSession(r,payload,r.host.channel);await firstConsentNotice(r,undefined,{payload});}
  else if(event==='SessionStart'||stop){
   const locator=transcriptLocator(payload,r.host.channel);
   if(locator){
    if(antigravity)await mkdir(r.agentHome,{recursive:true,mode:0o700});
    const release=await agentLock(r.agentHome,'collection',r.config.requestTimeoutMs);
    if(!release)throw Error('AGENT_COLLECTION_BUSY');
    try{if(await localRecordingEnabled(r)){const at=new Date().toISOString();if(!antigravity)await r.store.observeClaudeStop(locator.sessionKey,at);else if(event==='Stop')await r.store.observeAntigravityStop(locator.sessionKey,at);else await r.store.startAntigravityTurn(locator.sessionKey,at);boundary=null;}}
    finally{await release();}
   }
  }else{
   const {channel,home}=r.host;if(!home)throw Error('AGENT_HOST_HOME_REQUIRED');
   const diagnostics=[];
   const installed=await installedPlugins(channel,home,{diagnostics,remote:{env:r.env,timeoutMs:r.config.requestTimeoutMs}});
   const row=projectHook(payload,channel,installed);
   const identity=hookCallIdentity(payload,channel);
   if(row){await mkdir(r.agentHome,{recursive:true,mode:0o700});const release=await agentLock(r.agentHome,'collection',r.config.requestTimeoutMs);if(!release)throw Error('AGENT_COLLECTION_BUSY');
    try{if(await localRecordingEnabled(r)){
     if(channel==='codex')await atomicJSON(join(r.agentHome,'remote-inventory-diagnostics.json'),{diagnostics});
     const locator=transcriptLocator(payload,channel),transcript=antigravity&&locator?{...locator,startedAfter:await r.store.antigravityBoundary(locator.sessionKey)}:locator;
     if(identity)await r.store.observe(identity,row,true,{outcome:hookOutcome(payload,channel),transcript});
    }}finally{await release();}}
  }
 }
}catch(error){
 process.stderr.write(`HanaMesh: ${/^[A-Z][A-Z0-9_]{0,79}$/.test(error.message)?error.message:'AGENT_HOOK_FAILED'}；请在插件hm-setup或hanamesh_status查看状态。\n`);process.exitCode=1;}
finally{
 // A SessionStart/Stop that was not recorded (closed, busy, failed) must not let the next turn include this one.
 if(boundary)await (r?.store??new AgentStore(locations().agentHome)).forgetAntigravityBoundary(boundary).catch(()=>{process.exitCode=1;});
}
