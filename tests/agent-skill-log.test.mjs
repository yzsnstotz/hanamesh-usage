import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {appendFile,chmod,cp,mkdir,readFile,readdir,realpath,stat,symlink,truncate,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {agentHome} from './fixtures/agent.mjs';
import {claudeKey} from '../lib/agent/catalog.mjs';
import {AgentStore} from '../lib/agent/store.mjs';
import {uploadOnce} from '../lib/agent/upload.mjs';
import {pruneSessions,rememberSession,skillLogStatus} from '../lib/agent/skill-log.mjs';
import {projectHook,hookCallIdentity,hookOutcome} from '../lib/agent/project.mjs';
import {transcriptLocator} from '../lib/agent/transcript.mjs';
import {computeKey} from '../lib/core/compute.js';

// Record shapes come from real sessions: Codex 0.167.0 and 0.177.4, Claude Code 2.1.325 and 2.1.348.
const sid='10000000-0000-4000-8000-000000000001',consentId='11111111-1111-4111-8111-111111111111';
const agreed='2026-12-16T00:00:00.000Z',now=Date.parse('2026-12-16T12:00:00.000Z');
const clock=n=>new Date(Date.parse('2026-12-16T01:00:00.000Z')+n*1000).toISOString();
const turnId=n=>`20000000-0000-4000-8000-00000000000${n}`;

async function fixture(t,channel='codex'){
  const home=await realpath(await agentHome(t,'hm-skill-log-')),root=join(home,'agent'),host=join(home,'host');
  const plugins=[];
  for(const [name,skill] of [['alpha','fruit'],['beta','veg']]){
    const dir=channel==='codex'?join(host,'plugins/cache/m',name,'1.0.0'):join(host,'plugins/cache/m',name);
    await mkdir(join(dir,'skills',skill),{recursive:true});await writeFile(join(dir,'skills',skill,'SKILL.md'),'BODY_SECRET');
    plugins.push({name,skill,dir,file:join(dir,'skills',skill,'SKILL.md')});
  }
  if(channel==='codex')await writeFile(join(host,'config.toml'),'[plugins."alpha@m"]\nenabled = true\n[plugins."beta@m"]\nenabled = true\n');
  else {
    const market=join(host,'plugins/marketplaces/m/.claude-plugin');await mkdir(market,{recursive:true});
    await writeFile(join(market,'marketplace.json'),JSON.stringify({name:'m',plugins:plugins.map(p=>({name:p.name,source:{source:'github',repo:'o/'+p.name}}))}));
    await writeFile(join(host,'plugins/installed_plugins.json'),JSON.stringify({plugins:Object.fromEntries(plugins.map(p=>[p.name+'@m',[{installPath:p.dir}]]))}));
  }
  const folder=channel==='codex'?join(host,'sessions/2026/12/16'):join(host,'projects/w');await mkdir(folder,{recursive:true});
  const journal=join(folder,channel==='codex'?`rollout-2026-12-16T10-00-00-${sid}.jsonl`:sid+'.jsonl');
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const deviceId=createHash('sha256').update(publicKey.export({format:'der',type:'spki'}).subarray(-32)).digest('base64url');
  const posted=[],state={state:'granted',authorization:'website',consentId,changedAt:agreed};
  const env={};
  const config={serverOrigin:'http://127.0.0.1:1',websiteOrigin:'http://127.0.0.1:2',requestTimeoutMs:1000};
  const fresh=()=>({agentHome:root,env,host:{channel,home:host},config,store:new AgentStore(root),
    async call(input){
      if(input.operation==='state')return {consent:state,deviceId};
      if(input.operation==='sign')return {signature:sign(null,Buffer.from(input.bytes,'base64'),privateKey).toString('base64')};
      return input.operation==='signRequest'?{headers:{}}:{};
    }});
  const catalog={schemaVersion:1,eventProtocol:'hm-agent-v1',generatedAt:agreed,settings:{uploadIntervalMs:60000,catalogRefreshMs:300000,backfillWindowDays:30,countUnconfirmedCalls:false},
    plugins:plugins.map(p=>({hanaRef:'h-'+p.name,githubRepo:'o/'+p.name,...(channel==='claude'?{repoSubdirectory:null}:{}),channel,pluginName:p.name,marketplace:'m',pluginId:p.name+'@m',mcpServers:[],skills:[p.skill]}))};
  const request=async(_origin,path,init)=>{
    if(path==='/v1/registry/agent-catalog')return catalog;
    if(path==='/v1/usage/settings')return {computeMaxTokensPerEvent:1000000};
    const rows=JSON.parse(init.body);posted.push(...rows);return {accepted:rows.length,duplicates:0,rejected:[],durability:'committed'};
  };
  const r=fresh();
  const start=async(at=agreed)=>{
    await rememberSession(r,{hook_event_name:'SessionStart',session_id:sid,transcript_path:journal},channel);
    const dir=join(root,'skill-sessions'),[name]=await readdir(dir),row=JSON.parse(await readFile(join(dir,name),'utf8'));await writeFile(join(dir,name),JSON.stringify({...row,at}));
  };
  const uses=()=>posted.filter(row=>row.action==='use').map(row=>row.hanaRef+' '+row.feature);
  return {home,root,host,journal,plugins,alpha:plugins[0].file,beta:plugins[1].file,posted,state,catalog,r,start,uses,
    write:rows=>writeFile(journal,rows.map(row=>JSON.stringify(row)+'\n').join('')),append:rows=>appendFile(journal,rows.map(row=>JSON.stringify(row)+'\n').join('')),
    upload:()=>uploadOnce(fresh(),{now,request})};
}

const meta={timestamp:clock(0),type:'session_meta',payload:{id:sid,model_provider:'openai'}};
const item=(n,at,payload)=>({timestamp:clock(at),type:'event_msg',payload:{type:'item_completed',turn_id:turnId(n),item:payload}});
const open=(n,at)=>[{timestamp:clock(at),type:'turn_context',payload:{turn_id:turnId(n),model:'gpt-fixture'}}];
const call=(at,id)=>({timestamp:clock(at),type:'response_item',payload:{type:'function_call',name:'exec_command',call_id:id,arguments:'ARGS_SECRET'}});
const output=(at,id,text='Output:')=>({timestamp:clock(at),type:'response_item',payload:{type:'function_call_output',call_id:id,output:text}});
const command=(n,at,id,path,patch={})=>item(n,at,{type:'CommandExecution',id,command:['/bin/zsh','-lc','COMMAND_SECRET'],cwd:'file:///work',parsed_cmd:[{type:'read',cmd:'COMMAND_SECRET',name:'SKILL.md',path}],source:'unified_exec_startup',status:'completed',aggregated_output:'BODY_SECRET',exit_code:0,...patch});
const answer=at=>({timestamp:clock(at),type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'ANSWER_SECRET'}]}});
const tokens=(at,total)=>({timestamp:clock(at),type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{total_tokens:total},last_token_usage:{input_tokens:10,cached_input_tokens:0,output_tokens:2,total_tokens:12}}}});
const end=(n,at,type='task_complete')=>({timestamp:clock(at),type:'event_msg',payload:{type,turn_id:turnId(n)}});
const named=(at,path,kind='skills.selected_skill_instructions',source='skills')=>({timestamp:clock(at),type:'response_item',payload:{type:'message',role:'user',
  content:[{type:'input_text',text:`<skill>\n<name>alpha:fruit</name>\n<path>${path}</path>\nBODY_SECRET`}],internal_chat_message_metadata_passthrough:{content_item_kinds:[kind],content_item_metadata:[{provenance:{type:source}}]}}});
const read=(n,at,path,patch)=>[...open(n,at),call(at+1,'c'+n),command(n,at+2,'c'+n,path,patch),output(at+3,'c'+n),answer(at+4),tokens(at+4,at+12),end(n,at+5)];

test('Codex counts a skill the model read, once per turn, and attributes the turn tokens to it',async t=>{
  const f=await fixture(t);await f.start();await f.write([meta,...read(1,1,f.alpha),...read(2,20,f.alpha)]);
  await f.upload();assert.deepEqual(f.uses(),['h-alpha skill:fruit','h-alpha skill:fruit']);
  assert.equal(f.posted.filter(row=>row.action==='compute').length,2);
  await f.upload();await f.append([{timestamp:clock(90),type:'event_msg',payload:{type:'other'}}]);await f.upload();
  assert.equal(f.uses().length,2,'restarting, resending or rereading a journal adds nothing');
});
test('Codex counts a skill the user named; naming it and reading it in parts stay one use; two skills stay two',async t=>{
  const f=await fixture(t);await f.start();
  await f.write([meta,...open(1,1),named(2,f.alpha),call(3,'c1'),command(1,4,'c1',f.alpha),output(5,'c1'),call(6,'c2'),command(1,7,'c2',f.alpha),output(8,'c2'),
    call(9,'c3'),command(1,10,'c3',f.beta),output(11,'c3'),answer(12),end(1,13)]);
  await f.upload();assert.deepEqual(f.uses().sort(),['h-alpha skill:fruit','h-beta skill:veg']);
});
test('a Codex skill found in the journal is credited by its marketplace repository, not by the shared name',async t=>{
  for(const [repo,expected] of [['o/alpha',['h-alpha skill:fruit']],['x/other',[]]]){
    const f=await fixture(t),market=join(f.host,'.tmp/marketplaces/m/.agents/plugins');
    await f.start();
    await mkdir(market,{recursive:true});
    await writeFile(join(market,'marketplace.json'),JSON.stringify({name:'m',plugins:[{name:'alpha',source:{source:'local',path:'./alpha'}}]}));
    await appendFile(join(f.host,'config.toml'),`[marketplaces.m]\nsource_type = "git"\nsource = "https://github.com/${repo}.git"\n`);
    await f.write([meta,...open(1,1),command(1,2,'c1',f.alpha),call(2,'c1'),output(3,'c1'),tokens(4,12),answer(5),end(1,6)]);
    await f.upload();
    assert.deepEqual(f.uses(),expected,repo);
    assert.equal((await f.r.store.rows())[0].codexRepoKey,claudeKey(repo,null),repo);
  }
});

test('a journal still being written counts only after the turn finishes',async t=>{
  const f=await fixture(t),rows=read(1,1,f.alpha);await f.start();await f.write([meta,...rows.slice(0,-1)]);
  await f.upload();assert.deepEqual(f.uses(),[]);
  await f.append(rows.slice(-1));await f.upload();assert.deepEqual(f.uses(),['h-alpha skill:fruit']);
});
test('Codex does not count failed, refused, user-typed, combined, interrupted, failed-turn or answerless reads',async t=>{
  const cases={
    missing:a=>read(1,1,a,{status:'failed',exit_code:1}),declined:a=>read(1,1,a,{status:'declined',source:'agent',exit_code:undefined}),
    twoCommands:a=>read(1,1,a,{parsed_cmd:[{type:'read',path:a},{type:'read',path:'/x'}]}),
    typed:a=>read(1,1,a,{source:'user_shell'}),combined:a=>read(1,1,a,{parsed_cmd:[{type:'unknown',cmd:'pwd && cat'}]}),
    interrupted:a=>[...read(1,1,a).slice(0,-1),end(1,6,'turn_aborted')],
    failedTurn:a=>[...read(1,1,a).slice(0,-1),{timestamp:clock(6),type:'event_msg',payload:{type:'error',message:'x'}},end(1,7)],
    answerless:a=>[...open(1,1),call(2,'c1'),command(1,3,'c1',a),output(4,'c1'),end(1,5)],
    pasted:a=>[...open(1,1),named(2,a,'user.text','user'),answer(3),end(1,4)],
    mislabelled:a=>[...open(1,1),named(2,a,'skills.selected_skill_instructions','user'),answer(3),end(1,4)],
  };
  for(const [name,rows] of Object.entries(cases)){
    const f=await fixture(t);await f.start();await f.write([meta,...rows(f.alpha)]);await f.upload();
    assert.deepEqual(f.uses(),[],name);assert.equal((await skillLogStatus(f.r)).unreadableSessions,0,name);
  }
});
test('only an installed, enabled plugin file counts: not a source copy, link, or same-named file',async t=>{
  const f=await fixture(t);await f.start();const copy=join(f.home,'source/skills/fruit');await mkdir(copy,{recursive:true});await cp(f.alpha,join(copy,'SKILL.md'));await symlink(f.alpha,join(f.home,'link.md'));
  let rows=[meta],n=1;for(const path of [join(copy,'SKILL.md'),join(f.home,'link.md'),'skills/fruit/SKILL.md'])rows.push(...read(n,n++*10,path));
  await f.write(rows);await f.upload();assert.deepEqual(f.uses(),[]);
  const off=await fixture(t);await off.start();await writeFile(join(off.host,'config.toml'),'[plugins."alpha@m"]\nenabled = false\n');await off.write([meta,...read(1,1,off.alpha)]);await off.upload();assert.deepEqual(off.uses(),[]);
  const unlisted=await fixture(t);unlisted.catalog.plugins=[];await unlisted.start();await unlisted.write([meta,...read(1,1,unlisted.alpha)]);await unlisted.upload();assert.deepEqual(unlisted.posted,[]);
});
test('Codex opens the first turn just before the SessionStart hook; that turn counts, finished earlier turns do not',async t=>{
  const first=await fixture(t);await first.start(clock(1.2));await first.write([meta,...read(1,1,first.alpha)]);await first.upload();assert.equal(first.uses().length,1);
  const resumed=await fixture(t);await resumed.start(clock(20.2));await resumed.write([meta,...read(1,1,resumed.alpha),...read(2,20,resumed.alpha)]);await resumed.upload();assert.equal(resumed.uses().length,1);
});
test('a Codex hook that already confirmed the read stays one use; an unconfirmed old Codex skill record is never sent',async t=>{
  for(const success of [true,null]){
    const f=await fixture(t);f.catalog.settings.countUnconfirmedCalls=true;await f.start();await f.write([meta,...read(1,1,f.alpha)]);
    const factId='b'.repeat(64),occurredAt=clock(2),turnKey=computeKey('codex',computeKey('codex',sid),turnId(1));
    await f.r.store.observe({factId,channel:'codex',occurredAt},{factId,channel:'codex',occurredAt,disposition:success?'attributed':'unverified',pluginId:'alpha@m',feature:'skill:fruit',success},true,{transcript:{sessionKey:computeKey('codex',sid),turnKey,path:f.journal}});
    await f.upload();assert.deepEqual(f.uses(),['h-alpha skill:fruit']);
  }
});
test('a problem in the skill check never stops other uploads, and is shown locally',async t=>{
  const broken={
    'plugin files are missing':async f=>{await writeFile(join(f.host,'config.toml'),'[plugins."alpha@m"]\nenabled = true\n[plugins."gone@m"]\nenabled = true\n');},
    'remembered session is damaged':async f=>{const dir=join(f.root,'skill-sessions');for(const name of await readdir(dir))await writeFile(join(dir,name),'');},
  };
  for(const [name,damage] of Object.entries(broken)){
    const f=await fixture(t);f.catalog.plugins[0].mcpServers=['tools'];await f.start();await f.write([meta,...read(1,1,f.alpha)]);
    const at=clock(30);await f.r.store.observe({factId:'a'.repeat(64),channel:'codex',occurredAt:at},{factId:'a'.repeat(64),channel:'codex',occurredAt:at,disposition:'attributed',pluginId:'alpha@m',feature:'mcp:tools.run',success:true},true);
    await damage(f);await f.upload();assert.deepEqual(f.uses(),['h-alpha mcp:tools.run'],name);
    const status=await skillLogStatus(f.r);assert.equal(status.failedSessions,name.startsWith('plugin')?1:0,name);
  }
  const f=await fixture(t);await f.start();await writeFile(join(f.host,'config.toml'),'[plugins."alpha@m"]\nenabled = true\n[plugins."gone@m"]\nenabled = true\n');await f.write([meta,...read(1,1,f.alpha)]);await f.upload();
  await writeFile(join(f.host,'config.toml'),'[plugins."alpha@m"]\nenabled = true\n');await f.upload();assert.deepEqual(f.uses(),['h-alpha skill:fruit'],'retried once the list is readable');assert.equal((await skillLogStatus(f.r)).message,null);
});
test('an unchanged journal is not looked at again, and a marker that cannot be opened is kept',async t=>{
  const f=await fixture(t);await f.start();await f.write([meta,...read(1,1,f.alpha)]);await f.upload();assert.equal(f.uses().length,1);
  await writeFile(join(f.host,'config.toml'),'[plugins."gone@m"]\nenabled = true\n');await f.upload();assert.equal((await skillLogStatus(f.r)).failedSessions,0,'the plugin list is not read again');
  if(process.platform==='win32'||process.getuid()===0)return;
  const dir=join(f.root,'skill-sessions'),[name]=await readdir(dir);await chmod(join(dir,name),0);
  await pruneSessions(f.r,0);await f.upload();assert.deepEqual(await readdir(dir),[name]);
});
test('turns before the consent or before this version saw the session are never counted',async t=>{
  const late=await fixture(t);late.state.changedAt=clock(15);await late.start();await late.write([meta,...read(1,1,late.alpha),...read(2,20,late.alpha)]);await late.upload();assert.equal(late.uses().length,1);
  const seen=await fixture(t);await seen.start(clock(15));await seen.write([meta,...read(1,1,seen.alpha),...read(2,20,seen.alpha)]);await seen.upload();assert.equal(seen.uses().length,1);
  const none=await fixture(t);await none.start();none.state.authorization=null;await none.write([meta,...read(1,1,none.alpha)]);await none.upload();
  assert.deepEqual(none.posted,[]);assert.deepEqual(await none.r.store.rows(),[],'without website consent the journal is not read');
});
test('a journal shape this version does not know counts nothing and is reported locally',async t=>{
  for(const patch of [{parsed_cmd:undefined},{source:undefined},{status:3}]){
    const f=await fixture(t);await f.start();await f.write([meta,...read(1,1,f.alpha,patch)]);await f.upload();
    assert.deepEqual(f.uses(),[]);const status=await skillLogStatus(f.r);assert.equal(status.unreadableSessions,1);assert.match(status.message,/读不出来/);
  }
  const old=await fixture(t);await old.start(clock(15));await old.write([meta,...read(1,1,old.alpha,{source:undefined})]);await old.upload();assert.equal((await skillLogStatus(old.r)).message,null,'an old turn is not reported');
  const large=await fixture(t);await large.start();await large.write([meta]);await truncate(large.journal,128*1024*1024+1);await large.upload();assert.equal((await skillLogStatus(large.r)).unreadableSessions,1,'too large');
  const gone=await fixture(t);await gone.start();await gone.write([meta,...read(1,1,gone.alpha).filter(row=>row.payload.type!=='item_completed')]);await gone.upload();
  assert.deepEqual(gone.uses(),[]);assert.equal((await skillLogStatus(gone.r)).unreadableSessions,1);
});
test('no conversation, command, file text or local path is uploaded; none of the text is stored',async t=>{
  for(const channel of ['codex','claude']){
    const f=await fixture(t,channel);await f.start();
    await f.write(channel==='codex'?[meta,...open(1,1),named(2,f.alpha),...read(1,1,f.alpha).slice(1)]:slash(1,1));await f.upload();assert.equal(f.uses().length,1);
    assert.deepEqual(Object.keys(f.posted.find(row=>row.action==='use')),['deviceId','hanaRef','action','occurredAt','eventId','nonce','channel','feature','success','signature']);
    const wire=JSON.stringify(f.posted);assert.ok(!wire.includes(f.home)&&!wire.includes('SKILL.md')&&!wire.includes('_SECRET'));
    for(const name of await readdir(f.root,{recursive:true})){const path=join(f.root,name);if((await stat(path)).isFile())assert.doesNotMatch(await readFile(path,'utf8'),/_SECRET|SKILL\.md/,name);}
    await f.r.store.withdraw();assert.ok(!(await readdir(f.root)).includes('skill-sessions'),'withdrawal removes remembered sessions');
  }
});

const claude=(at,type,message,extra={})=>({type,sessionId:sid,timestamp:clock(at),uuid:`u${at}`,message,...extra});
const typed=(at,text)=>claude(at,'user',{role:'user',content:text});
const commandText=name=>`<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>ARGS_SECRET</command-args>`;
const reply=(at,patch={},extra={attributionSkill:'alpha:fruit',attributionPlugin:'alpha'})=>claude(at,'assistant',{id:'m'+at,model:'claude-fixture',role:'assistant',content:[{type:'text',text:'ANSWER_SECRET'}],stop_reason:'end_turn',usage:{input_tokens:10,output_tokens:2},...patch},{requestId:'r'+at,...extra});
const slash=(n,at)=>[typed(at,commandText('alpha:fruit')),claude(at+1,'user',{role:'user',content:[{type:'text',text:'BODY_SECRET'}]},{isMeta:true}),reply(at+2)];

test('Claude Code counts a typed /plugin:skill once per finished turn and attributes the turn tokens to it',async t=>{
  const f=await fixture(t,'claude');await f.start();await f.write([...slash(1,1),typed(10,'PROMPT_SECRET'),reply(11,{},{}),...slash(2,20)]);
  await f.upload();assert.deepEqual(f.uses(),['h-alpha skill:fruit','h-alpha skill:fruit']);assert.equal(f.posted.filter(row=>row.action==='compute').length,2);
  await f.upload();assert.equal(f.uses().length,2);
});
test('Claude Code does not count typed skills from before the consent or before this version saw the session',async t=>{
  const resumed=await fixture(t,'claude');await resumed.start(clock(15));await resumed.write([...slash(1,1),...slash(2,20)]);await resumed.upload();assert.equal(resumed.uses().length,1);
  const late=await fixture(t,'claude');late.state.changedAt=clock(15);await late.start();await late.write([...slash(1,1),...slash(2,20)]);await late.upload();assert.equal(late.uses().length,1);
});
test('Claude Code: a typed skill that also makes the Skill call stays one use, confirmed by the hook',async t=>{
  const f=await fixture(t,'claude');await f.start();
  const hook={hook_event_name:'PostToolUse',session_id:sid,transcript_path:f.journal,tool_use_id:'toolu_1',tool_name:'Skill',tool_input:{skill:'alpha:fruit'},tool_response:{success:true}};
  const installed=[{claudeSourceKey:claudeKey('o/alpha',null),pluginId:'alpha@m',pluginName:'alpha',marketplace:'m',root:'/x',mcpServers:[],skills:['fruit']}];
  await f.r.store.observe(hookCallIdentity(hook,'claude',Date.parse(clock(2))),projectHook(hook,'claude',installed,Date.parse(clock(2))),true,{outcome:hookOutcome(hook,'claude'),transcript:transcriptLocator(hook,'claude')});
  await f.write([typed(1,commandText('alpha:fruit')),reply(2,{stop_reason:'tool_use',content:[{type:'tool_use',id:'toolu_1',name:'Skill',input:{skill:'alpha:fruit'}}]}),
    claude(3,'user',{role:'user',content:[{type:'tool_result',tool_use_id:'toolu_1',content:'ok'}]},{toolUseResult:{}}),reply(4)]);
  await f.upload();assert.deepEqual(f.uses(),['h-alpha skill:fruit']);
});
test('Claude Code does not count unfinished, failed, unmarked or unknown typed skills',async t=>{
  for(const [name,rows,unreadable] of [
    ['interrupted',[typed(1,commandText('alpha:fruit')),reply(2,{stop_reason:null})],0],['api error',[typed(1,commandText('alpha:fruit')),reply(2,{model:'<synthetic>'},{isApiErrorMessage:true})],0],
    ['pasted text',[typed(1,commandText('alpha:fruit')),reply(2,{},{})],0],['API error after a partial answer',[...slash(1,1),reply(5,{model:'<synthetic>'},{isApiErrorMessage:true})],0],['subagent reply',[typed(1,commandText('alpha:fruit')),reply(2,{},{attributionSkill:'alpha:fruit',attributionPlugin:'alpha',isSidechain:true})],0],
    ['unknown format',[...slash(1,1).slice(0,2),reply(3,{},{})],1],['unknown skill',[typed(1,commandText('alpha:nope')),reply(2,{},{attributionSkill:'alpha:nope',attributionPlugin:'alpha'})],0],
  ]){
    const f=await fixture(t,'claude');await f.start();await f.write(rows);await f.upload();assert.deepEqual(f.uses(),[],name);assert.equal((await skillLogStatus(f.r)).unreadableSessions,unreadable,name);
  }
});

test('Codex store skills and compute follow the native ID, including a selected skill and a same-name local plugin',async t=>{
 const f=await fixture(t);
 const remotePluginId='plugin_fixture_alpha',market='openai-curated-remote';
 const bin=join(f.home,'bin'),dir=join(f.host,'plugins/cache',market,'alpha','2.0.0');
 await mkdir(bin);await cp(f.plugins[0].dir,dir,{recursive:true});
 const skill=join(dir,'skills/fruit/SKILL.md');
 const state={installed:[{name:'alpha',remote_plugin_id:remotePluginId,enabled:true,installed:true}]};
 const script=`console.log(${JSON.stringify(JSON.stringify(state))})`;
 if(process.platform==='win32'){
  const pkg=join(bin,'node_modules/@openai/codex');
  await mkdir(join(pkg,'bin'),{recursive:true});await writeFile(join(bin,'codex.cmd'),'@exit /b 99');
  await writeFile(join(pkg,'package.json'),JSON.stringify({name:'@openai/codex'}));await writeFile(join(pkg,'bin/codex.js'),script);
 }else{
  await writeFile(join(bin,'codex'),`#!${process.execPath}\n${script}\n`);await chmod(join(bin,'codex'),0o755);
 }
 Object.assign(f.r.env,{HOME:f.home,PATH:bin,SystemRoot:process.env.SystemRoot});
 f.r.config.requestTimeoutMs=30000; // The stand-in codex is a real process and can need over a second on a busy computer.
 const entry={channel:'codex',pluginId:'alpha@'+market,remotePluginId,hanaRef:'store-alpha',skills:['fruit']};
 f.catalog.plugins.push({...entry,remotePluginId:'different-id',hanaRef:'other'});
 await f.start();await f.write([meta,...read(1,1,skill),...open(2,20),named(21,skill),answer(22),tokens(23,42),end(2,24),...read(3,40,skill,{exit_code:1,status:'failed'})]);
 await f.upload();assert.deepEqual(f.posted,[],'a matching name is insufficient');
 for(const skills of [undefined,[],['Fruit'],['other']]){
  f.catalog.plugins.push({...entry,skills});
  await f.upload();assert.deepEqual(f.posted,[],'the native ID alone cannot authorize an unregistered skill');
  f.catalog.plugins.pop();
 }
 f.catalog.plugins.push(entry,{...entry,hanaRef:'ambiguous',skills:[]});
 await f.upload();assert.deepEqual(f.posted,[],'skill matching must not resolve conflicting owners');
 f.catalog.plugins.pop();await f.upload();
 assert.deepEqual(f.uses(),['store-alpha skill:fruit','store-alpha skill:fruit']);
 assert.equal(f.posted.filter(row=>row.action==='compute').length,2);
 for(const row of f.posted){assert.equal(row.remotePluginId,remotePluginId);assert.equal(row.hanaRef,'store-alpha');}
 assert.doesNotMatch(JSON.stringify(f.posted),/SKILL.md|BODY_SECRET|ANSWER_SECRET/);
 await f.upload();assert.equal(f.uses().length,2);
});
