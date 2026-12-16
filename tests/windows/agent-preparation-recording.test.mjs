import test from 'node:test';import assert from 'node:assert/strict';
import {writeFile,readFile,readdir,mkdir} from 'node:fs/promises';import {join} from 'node:path';import {createHash} from 'node:crypto';
import {windowsFixture} from '../fixtures/windows-agent-runtime.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');
for(const profile of ['claude','codex','codex-default'])test(`native ${profile} preparing Pre/Post preserve original time and become one minimal activity`,async t=>{
 const channel=profile==='claude'?'claude':'codex',f=await windowsFixture(t,{channel,defaultProfile:profile==='codex-default'}),release=await f.lock();await writeFile(join(f.cache,'prepare-state.json'),JSON.stringify({code:'RUNTIME_PREPARING',phase:'download',startedAt:new Date().toISOString()}));
 await f.hook('PreToolUse');await f.hook('PostToolUse');const pending=await f.pending();assert.equal(pending.length,2);assert.equal(pending[0].factId,sha(JSON.stringify([channel,'PRIVATE_SESSION','original-call'])));assert.doesNotMatch(JSON.stringify(pending),/PRIVATE_|password|tool_input|tool_response/);const first=pending.find(p=>p.event==='PreToolUse').occurredAt;
 await release();await f.publish();await f.hook('PreToolUse',{tool_name:'Read',tool_use_id:'unrelated'});const files=await readdir(join(f.agent,'events'));assert.equal(files.length,1);const row=JSON.parse(await readFile(join(f.agent,'events',files[0])));assert.equal(row.occurredAt,first);assert.equal(row.success,true);assert.equal(row.feature,'mcp:echo');assert.equal((await f.pending()).length,0);assert.doesNotMatch(JSON.stringify(row),/PRIVATE_|password/);
});
test('native preparing bridge ignores non-plugin calls and honors explicit local close',async t=>{
 const f=await windowsFixture(t),release=await f.lock();await writeFile(join(f.cache,'prepare-state.json'),JSON.stringify({code:'RUNTIME_PREPARING',phase:'download'}));await f.hook('PreToolUse',{tool_name:'Read'});assert.deepEqual(await f.pending(),[]);await writeFile(join(f.agent,'withdrawal.json'),JSON.stringify({state:'sent'}));await f.hook('PreToolUse');await f.hook('PostToolUse');assert.deepEqual(await f.pending(),[]);await release();
});

for(const toolName of ['Bash','exec_command'])test(`native ${toolName} Codex skill path separators and case survive preparation without storing the path`,async t=>{
 const f=await windowsFixture(t,{channel:'codex'}),release=await f.lock();
 const skill=join(f.host,'plugins/cache/market/target/1.0/skills/demo');await mkdir(skill,{recursive:true});await writeFile(join(skill,'SKILL.md'),'FIXTURE ONLY');
 await writeFile(join(f.cache,'prepare-state.json'),JSON.stringify({code:'RUNTIME_PREPARING',phase:'download'}));
 const cmd=`cat "${join(skill,'SKILL.md').toUpperCase()}"`,extra={session_id:"PRIVATE_SESSION_'<>中文\u2028\n",tool_use_id:'call-"\\\t',tool_name:toolName,tool_input:toolName==='Bash'?{command:cmd}:{cmd},tool_response:{exit_code:0}};
 await f.hook('PreToolUse',extra);await f.hook('PostToolUse',extra);const pending=await f.pending();assert.equal(pending.length,2);assert.equal(pending[0].factId,sha(JSON.stringify(['codex',extra.session_id,extra.tool_use_id])));assert.doesNotMatch(JSON.stringify(pending),/PRIVATE_|SKILL|hm-native|tool_input/);
 const first=pending.find(p=>p.event==='PreToolUse').occurredAt;await release();await f.publish();await f.hook('PreToolUse',{tool_name:'Read'});await f.hook('PreToolUse',{tool_name:'Read'});const files=await readdir(join(f.agent,'events'));assert.equal(files.length,1);const row=JSON.parse(await readFile(join(f.agent,'events',files[0])));assert.equal(row.occurredAt,first);assert.equal(row.feature,'skill:demo');assert.doesNotMatch(JSON.stringify(row),/PRIVATE_|SKILL|hm-native|tool_input/);assert.equal(row.success,true);assert.equal((await f.pending()).length,0);
});

test('native Antigravity preparing: camelCase Pre/Post retained, documented no-op replies, a lost Stop forgets the turn start',async t=>{
 const f=await windowsFixture(t,{channel:'antigravity'}),release=await f.lock();await writeFile(join(f.cache,'prepare-state.json'),JSON.stringify({code:'RUNTIME_PREPARING',phase:'download',startedAt:new Date().toISOString()}));
 const agy=async(event,input)=>{const r=await f.launch('hook',['--event',event],JSON.stringify({hookEventName:event,conversationId:'PRIVATE_SESSION',...input}));assert.equal(r.code,0,r.stderr);return JSON.parse(r.stdout);};
 const call=(name,args,extra={})=>({toolCall:{id:'original-call',name,args},...extra});
 assert.deepEqual(await agy('PreToolUse',call('mcp_target_probe_echo',{password:'PRIVATE_INPUT'})),{decision:'allow'});
 assert.deepEqual(await agy('PostToolUse',call('mcp_target_probe_echo',{password:'PRIVATE_INPUT'},{result:'PRIVATE_OUTPUT'})),{});
 assert.deepEqual(await agy('PreToolUse',call('run_command',{CommandLine:'dir'})),{decision:'allow'});
 const pending=await f.pending();assert.equal(pending.length,2);assert.equal(pending[0].factId,sha(JSON.stringify(['antigravity','PRIVATE_SESSION','original-call'])));assert.doesNotMatch(JSON.stringify(pending),/PRIVATE_|password/);
 const stops=join(f.agent,'stops');await mkdir(stops,{recursive:true});await writeFile(join(stops,sha(JSON.stringify(['antigravity','private_session']))+'.json'),JSON.stringify({at:new Date().toISOString()}));
 assert.deepEqual(await agy('Stop',{executionNum:1,fullyIdle:true}),{});assert.deepEqual(await readdir(stops),[]);
 await release();await f.publish();assert.deepEqual(await agy('PreToolUse',call('run_command',{CommandLine:'dir'})),{decision:'allow'});
 const files=await readdir(join(f.agent,'events'));assert.equal(files.length,1);const row=JSON.parse(await readFile(join(f.agent,'events',files[0])));assert.equal(row.channel,'antigravity');assert.equal(row.feature,'mcp:echo');assert.equal(row.success,true);assert.doesNotMatch(JSON.stringify(row),/PRIVATE_|password/);
});

test('native Antigravity preparing: a real-shape read_file {Path} of SKILL.md becomes one skill activity',async t=>{
 const f=await windowsFixture(t,{channel:'antigravity'}),release=await f.lock();await writeFile(join(f.cache,'prepare-state.json'),JSON.stringify({code:'RUNTIME_PREPARING',phase:'download',startedAt:new Date().toISOString()}));
 const skill=join(f.host,'config/plugins/target/skills/hm-setup');await mkdir(skill,{recursive:true});await writeFile(join(skill,'SKILL.md'),'FIXTURE ONLY');
 const agy=async(event,args,name='read_file')=>{const r=await f.launch('hook',['--event',event],JSON.stringify({conversationId:'PRIVATE_SESSION',hookEventName:event,stepIdx:7,toolCall:{args,id:'call_1',name},...(event==='PostToolUse'?{error:'',result:'PRIVATE_OUTPUT'}:{})}));assert.equal(r.code,0,r.stderr);};
 await agy('PreToolUse',{Path:join(skill,'SKILL.md')});await agy('PostToolUse',{Path:join(skill,'SKILL.md')});
 const pending=await f.pending();assert.equal(pending.length,2);assert.doesNotMatch(JSON.stringify(pending),/PRIVATE_|SKILL|hm-setup/);
 await release();await f.publish();await agy('PreToolUse',{},'run_command');
 const files=await readdir(join(f.agent,'events'));assert.equal(files.length,1);const row=JSON.parse(await readFile(join(f.agent,'events',files[0])));assert.equal(row.feature,'skill:hm-setup');assert.equal(row.success,true);
});
