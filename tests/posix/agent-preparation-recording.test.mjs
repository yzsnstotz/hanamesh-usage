import {copyAgentBootstrap} from '../fixtures/agent.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,cp,copyFile,writeFile,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
const source=resolve(process.env.USAGE_TEST_ROOT??'.');
import {createHash} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
const sha=b=>createHash('sha256').update(b).digest('hex');
async function fixture(t,channel){
 const root=await mkdtemp(join(tmpdir(),'hm-preparing-record-')),plugin=join(root,'plugin'),shared=join(root,'shared'),agent=join(shared,'agent/usage'),host=join(root,channel==='antigravity'?'.gemini':channel),cache=join(shared,'runtime',`node-v24.13.1-${process.platform}-${process.arch}`);
 await mkdir(join(plugin,'lib'),{recursive:true});await copyAgentBootstrap(plugin);
 for(const name of ['core','agent'])await cp(join(source,'lib',name),join(plugin,'lib',name),{recursive:true});
 await writeFile(join(plugin,'package.json'),'{"type":"module"}');await mkdir(join(cache,'bin'),{recursive:true});await mkdir(agent,{recursive:true});await mkdir(join(host,'plugins'),{recursive:true});
 const target=join(root,'target');await mkdir(target);await writeFile(join(target,'.mcp.json'),JSON.stringify({mcpServers:{probe:{command:'FIXTURE'}}}));
 if(channel==='antigravity'){await mkdir(join(host,'config/plugins/target'),{recursive:true});await writeFile(join(host,'config/plugins/target/mcp_config.json'),JSON.stringify({mcpServers:{probe:{command:'FIXTURE'}}}));}
 else if(channel==='claude')await writeFile(join(host,'plugins/installed_plugins.json'),JSON.stringify({plugins:{'target@market':[{installPath:target}]}}));
 else{const cacheRoot=join(host,'plugins/cache/market/target/1.0');await mkdir(cacheRoot,{recursive:true});await copyFile(join(target,'.mcp.json'),join(cacheRoot,'.mcp.json'));await writeFile(join(host,'config.toml'),'[plugins."target@market"]\nenabled=true\n');}
 const core=join(root,'core.mjs');await writeFile(core,`for await(const c of process.stdin){};console.log(JSON.stringify({result:{agentProtocolVersion:2,deviceId:null,consent:{state:'withheld',changedAt:null,consentId:null,authorization:null}}}));`);
 const env={HOME:root,PATH:'/usr/bin:/bin',HANAMESH_SHARED_HOME:shared,HANAMESH_AGENT_HOME:agent,HANAMESH_CORE_AGENT_CLI:core,HANAMESH_AGENT_CHANNEL:channel,CODEX_HOME:host,CLAUDE_CONFIG_DIR:host};
 await writeFile(join(cache,'prepare-state.json'),JSON.stringify({code:'RUNTIME_PREPARING',phase:'download',startedAt:new Date().toISOString()}));
 const lock=spawn('/usr/bin/perl',['-MFcntl=:DEFAULT,:flock','-e',"sysopen my $f,$ARGV[0],O_WRONLY|O_CREAT,0600 or die;flock($f,LOCK_EX) or die;$|=1;print qq(LOCKED\\n);scalar <STDIN>;",join(cache,'prepare.lock')],{stdio:['pipe','pipe','pipe']});lock.stderr.resume();const [locked]=await once(lock.stdout,'data');assert.equal(String(locked),'LOCKED\n');
 let released=false;const release=async()=>{if(released)return;released=true;lock.stdin.end();if(lock.exitCode===null)await once(lock,'close');};t.after(async()=>{await release();await rm(root,{recursive:true,force:true});});
 const base={session_id:'PRIVATE_SESSION',tool_use_id:'original-call',tool_name:channel==='claude'?'mcp__plugin_target_probe__echo':'mcp__probe__echo',tool_input:{password:'PRIVATE_INPUT'},tool_response:{isError:false,content:[{type:'text',text:'PRIVATE_OUTPUT'}]}};
 const hook=(event,extra={},input=JSON.stringify({...base,hook_event_name:event,...extra}))=>{const p=spawnSync('/bin/sh',[join(plugin,'bin/hm-agent'),'hook','--event',event],{env,input,encoding:'utf8'});assert.equal(p.status,0,p.stderr);return p;};
 const pending=async()=>{const names=await readdir(join(agent,'preparation')).catch(e=>e.code==='ENOENT'?[]:Promise.reject(e));return Promise.all(names.map(async n=>JSON.parse(await readFile(join(agent,'preparation',n)))));};
 const publish=async()=>{await release();await copyFile(process.execPath,join(cache,'bin/node'));const recipe=JSON.parse(await readFile(join(plugin,'bin/node-runtime.json')));await writeFile(join(cache,'archive.sha256'),recipe.platforms[`${process.platform}-${process.arch}`].sha256+'\n');await writeFile(join(cache,'node.sha256'),sha(await readFile(process.execPath))+'  bin/node\n');await writeFile(join(cache,'prepare-state.json'),JSON.stringify({code:'RUNTIME_READY',finishedAt:new Date().toISOString()}));};
 return{root,host,agent,hook,pending,publish,base};
}
for(const channel of ['claude','codex'])test(`actual Node-free ${channel} Pre/Post retain original time then become one minimal activity after publication`,async t=>{
 const f=await fixture(t,channel);f.hook('PreToolUse');f.hook('PostToolUse');const pending=await f.pending();assert.equal(pending.length,2);assert.equal(pending[0].factId,sha(JSON.stringify([channel,'PRIVATE_SESSION','original-call'])));assert.doesNotMatch(JSON.stringify(pending),/PRIVATE_|password|tool_input|tool_response/);const first=pending.find(p=>p.event==='PreToolUse').occurredAt;
 await f.publish();f.hook('PreToolUse',{tool_use_id:'unrelated-read',tool_name:'Read'});const files=await readdir(join(f.agent,'events'));assert.equal(files.length,1);const row=JSON.parse(await readFile(join(f.agent,'events',files[0])));assert.equal(row.occurredAt,first);assert.equal(row.success,true);assert.equal(row.feature,'mcp:echo');assert.equal((await f.pending()).length,0);assert.doesNotMatch(JSON.stringify(row),/PRIVATE_|password/);
});
test('Node-free preparation ignores non-plugin Read and respects an explicit local close',async t=>{
 const f=await fixture(t,'claude');f.hook('PreToolUse',{tool_name:'Read'});assert.deepEqual(await f.pending(),[]);await writeFile(join(f.agent,'withdrawal.json'),JSON.stringify({state:'sent'}));f.hook('PreToolUse');f.hook('PostToolUse');assert.deepEqual(await f.pending(),[]);
});

test('official Codex Bash cold Pre/Post drains exactly once with original time and no private path',async t=>{
 const f=await fixture(t,'codex'),skill=join(f.host,'plugins/cache/market/target/1.0/skills/demo');
 await mkdir(skill,{recursive:true});await writeFile(join(skill,'SKILL.md'),'FIXTURE ONLY');
 const extra={tool_name:'Bash',tool_input:{command:`cat "${join(skill,'SKILL.md')}"`},tool_response:{exit_code:0}};
 f.hook('PreToolUse',extra);f.hook('PostToolUse',extra);
 const pending=await f.pending();assert.equal(pending.length,2,'official Bash must be queued during preparation');
 const first=pending.find(p=>p.event==='PreToolUse').occurredAt;
 assert.doesNotMatch(JSON.stringify(pending),/PRIVATE_|SKILL|hm-preparing|tool_input|tool_response/);
 await f.publish();f.hook('PreToolUse',{tool_name:'Read'});f.hook('PreToolUse',{tool_name:'Read'});
 const files=await readdir(join(f.agent,'events'));assert.equal(files.length,1);
 const row=JSON.parse(await readFile(join(f.agent,'events',files[0])));
 assert.equal(row.occurredAt,first);assert.equal(row.feature,'skill:demo');assert.equal(row.success,true);
 assert.equal((await f.pending()).length,0);assert.doesNotMatch(JSON.stringify(row),/PRIVATE_|SKILL|hm-preparing|tool_input|tool_response/);
});

test('Node-free Antigravity: camelCase Pre/Post are retained, replies are the documented no-op, a lost Stop forgets the turn start',async t=>{
 const f=await fixture(t,'antigravity');
 const agy=(event,name,args,extra={})=>f.hook(event,{},JSON.stringify({hookEventName:event,conversationId:'PRIVATE_SESSION',toolCall:{id:'original-call',name,args},...extra}));
 assert.deepEqual(JSON.parse(agy('PreToolUse','mcp_target_probe_echo',{password:'PRIVATE_INPUT'}).stdout),{decision:'allow'});
 assert.deepEqual(JSON.parse(agy('PostToolUse','mcp_target_probe_echo',{password:'PRIVATE_INPUT'},{result:'PRIVATE_OUTPUT'}).stdout),{});
 assert.deepEqual(JSON.parse(agy('PreToolUse','run_command',{CommandLine:'ls'}).stdout),{decision:'allow'});      // unrelated tool: not retained
 const pending=await f.pending();assert.equal(pending.length,2);assert.equal(pending[0].factId,sha(JSON.stringify(['antigravity','PRIVATE_SESSION','original-call'])));
 assert.doesNotMatch(JSON.stringify(pending),/PRIVATE_|password/);assert.equal(pending.find(p=>p.event==='PostToolUse').success,true);
  // Node's transcriptLocator lower-cases the id; the Node-free launcher must hash the same key.
 const key=sha(JSON.stringify(['antigravity','private_session'])),boundary=join(f.agent,'stops',key+'.json');
 await mkdir(join(f.agent,'stops'),{recursive:true});await writeFile(boundary,JSON.stringify({at:new Date().toISOString()}));
 const stop=f.hook('Stop',{},JSON.stringify({hookEventName:'Stop',conversationId:'PRIVATE_SESSION',executionNum:1,fullyIdle:true}));
 assert.deepEqual(JSON.parse(stop.stdout),{});assert.deepEqual(await readdir(join(f.agent,'stops')),[]);
 assert.deepEqual(JSON.parse(f.hook('SessionStart',{},JSON.stringify({hookEventName:'SessionStart',conversationId:'NEW_SESSION'})).stdout),{});
 // After publication the retained pair becomes one attributed activity.
 await f.publish();agy('PreToolUse','run_command',{CommandLine:'ls'});
 const files=await readdir(join(f.agent,'events'));assert.equal(files.length,1);const row=JSON.parse(await readFile(join(f.agent,'events',files[0])));
 assert.equal(row.channel,'antigravity');assert.equal(row.feature,'mcp:echo');assert.equal(row.success,true);assert.doesNotMatch(JSON.stringify(row),/PRIVATE_|password/);
});

test('Node-free Antigravity: a real-shape read_file {Path} of SKILL.md is retained and becomes one skill activity',async t=>{
 const f=await fixture(t,'antigravity'),skill=join(f.host,'config/plugins/target/skills/hm-setup');await mkdir(skill,{recursive:true});await writeFile(join(skill,'SKILL.md'),'FIXTURE ONLY');
 const agy=(event,args)=>f.hook(event,{},JSON.stringify({conversationId:'PRIVATE_SESSION',hookEventName:event,stepIdx:7,toolCall:{args,id:'call_1',name:'read_file'},...(event==='PostToolUse'?{error:'',result:'PRIVATE_OUTPUT'}:{})}));
 agy('PreToolUse',{Path:join(skill,'SKILL.md')});agy('PostToolUse',{Path:join(skill,'SKILL.md')});agy('PreToolUse',{Path:join(f.host,'antigravity-cli/mcp/x/y.json')});
 const pending=await f.pending();assert.equal(pending.length,2);assert.doesNotMatch(JSON.stringify(pending),/PRIVATE_|SKILL|hm-setup/);
 await f.publish();f.hook('PreToolUse',{},JSON.stringify({conversationId:'PRIVATE_SESSION',hookEventName:'PreToolUse',toolCall:{args:{},id:'x',name:'run_command'}}));
 const files=await readdir(join(f.agent,'events'));assert.equal(files.length,1);const row=JSON.parse(await readFile(join(f.agent,'events',files[0])));
 assert.equal(row.feature,'skill:hm-setup');assert.equal(row.success,true);
});
