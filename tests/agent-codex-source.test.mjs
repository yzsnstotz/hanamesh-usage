import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {mkdir,writeFile,rm} from 'node:fs/promises';
import {agentHome} from './fixtures/agent.mjs';
import {installedPlugins} from '../src/agent/inventory.mjs';
import {claudeKey,matchesCatalogIdentity} from '../src/agent/catalog.mjs';
import {projectHook} from '../src/agent/project.mjs';
import {AgentStore} from '../src/agent/store.mjs';

const remote={observe:async()=>({installed:[]})};
const settings={uploadIntervalMs:60000,catalogRefreshMs:300000,backfillWindowDays:30,countUnconfirmedCalls:false};
const now=Date.parse('2026-12-25T03:00:00.000Z');
const card=(githubRepo,hanaRef=githubRepo,extra={})=>({channel:'codex',pluginId:'tool@site',pluginName:'tool',marketplace:'site',githubRepo,hanaRef,mcpServers:[],skills:['run'],...extra});
const git=url=>`[marketplaces.site]\nlast_updated = "2026-12-01T00:00:00Z"\nsource_type = "git"\nsource = "${url}"\n`;
const local='./plugins/tool';

/** One Codex home as `codex plugin marketplace add` and `codex plugin add` leave it (codex-cli 0.178.0). */
async function codexHome(t) {
  const home=await agentHome(t,'hm-codex-source-');
  const install=async({config=git('https://github.com/a/tools.git'),source={source:'local',path:local},market='site',root=`.tmp/marketplaces/${market}`,file='.agents/plugins/marketplace.json',manifest}={})=>{
    await rm(join(home,root),{recursive:true,force:true});
    await mkdir(join(home,root,file,'..'),{recursive:true});
    await mkdir(join(home,`plugins/cache/${market}/tool/1.0.0/skills/run`),{recursive:true});
    await writeFile(join(home,'config.toml'),`${config}\n[plugins."tool@${market}"]\nenabled = true\n`);
    await writeFile(join(home,root,file),manifest??JSON.stringify({name:market,plugins:[{name:'tool',source}]}));
    const plugins=await installedPlugins('codex',home,{remote});
    assert.equal(plugins.length,1);
    return plugins[0];
  };
  const call=(plugin,id='call',event='PostToolUse')=>projectHook({hook_event_name:event,session_id:'s',tool_use_id:id,tool_name:'Bash',
    tool_input:{command:`cat ${plugin.root}/skills/run/SKILL.md`},tool_response:{exit_code:0}},'codex',[plugin],now);
  return {home,install,call,store:new AgentStore(join(home,'agent'))};
}
const credited=async(store,...plugins)=>(await store.eligible({settings,plugins},now+1)).map(row=>row.hanaRef);

test('two repositories with the same plugin and marketplace name are credited to their own cards',async t=>{
  for(const [url,expected] of [['https://github.com/a/tools.git',['a/tools']],['https://github.com/b/tools.git',['b/tools']],['https://github.com/c/unlisted.git',[]]]) {
    const {install,call,store}=await codexHome(t);
    await store.record(call(await install({config:git(url)})),true);
    assert.deepEqual(await credited(store,card('a/tools'),card('b/tools')),expected,url);
  }
});

test('a use from an unlisted repository never reaches the one listed card of that name',async t=>{
  const {install,call,store}=await codexHome(t);
  for(const [n,url] of ['https://github.com/b/tools.git','https://github.com/a/other.git','https://gitlab.com/a/tools.git','ssh://git@git.example.test/a/tools.git'].entries())
    await store.record(call(await install({config:git(url)}),'call'+n),true);
  assert.equal((await store.rows()).length,4);
  assert.deepEqual(await credited(store,card('a/tools')),[]);
});

test('less common GitHub addresses name their own repository',async t=>{
  for(const address of ['ssh://git@github.com:22/OWNER/tools.git','ssh://git@ssh.github.com:443/OWNER/tools.git','git@ssh.github.com:OWNER/tools.git',
    'https://github.com:443/OWNER/tools','http://github.com/OWNER/tools/','git://github.com/OWNER/tools','https://www.github.com/OWNER/tools','https://user:pw@github.com:443/OWNER/tools.git']) {
    const {install}=await codexHome(t);
    for(const owner of ['a','evil']) for(const source of [{source:'local',path:local},{source:'url',url:address.replace('OWNER',owner)}]) {
      const plugin=await install({config:git(address.replace('OWNER',owner)),source});
      assert.equal(plugin.codexRepoKey,claudeKey(owner+'/tools',null),address+' '+owner+' '+source.source);
    }
  }
});

test('an address that names no GitHub repository is another source, never the listed card of that name',async t=>{
  for(const address of ['https://evil.io#@github.com/a/tools','https://evil.io?@github.com/a/tools','https://evil.io\\\\@github.com/a/tools','https://evil.io/@github.com/a/tools',
    'ssh://git@evil.io#@github.com/a/tools','https://github.com@evil.io/a/tools','https://github.com.evil.io/a/tools','https://evilgithub.com/a/tools','git@evil.io:a/tools.git',
    'https://github.com/a','https://github.com/a/tools/tree/main','https://github.com/a/tools#x','https://github.com/../a/tools']) {
    const {install,call,store}=await codexHome(t),plugin=await install({config:git(address)});
    assert.match(plugin.codexRepoKey??'',/^[a-f0-9]{64}$/,address);
    await store.record(call(plugin),true);
    assert.deepEqual(await credited(store,card('a/tools')),[],address);
  }
});

test('the source is fixed when the call happens; replacing the marketplace changes later calls only',async t=>{
  const {install,call,store}=await codexHome(t);
  await store.record(call(await install()),true);
  const other=await install({config:git('https://github.com/b/tools.git')});
  await store.record(call(other,'later'),true);
  assert.deepEqual((await credited(store,card('a/tools'),card('b/tools'))).sort(),['a/tools','b/tools']);
  assert.equal(await store.record(call(other),true),'duplicate');
  assert.deepEqual((await credited(store,card('a/tools'))),['a/tools']);
  assert.doesNotMatch(JSON.stringify(await store.rows()),/github|a\/tools|b\/tools|plugins\/tool/);
});

test('the folder counts as soon as the catalog names one',async t=>{
  const {install,call}=await codexHome(t),row=call(await install());
  for(const [repoSubdirectory,expected] of [['plugins/tool',true],['plugins/Tool',false],['other/tool',false],[null,false],[undefined,true]])
    assert.equal(matchesCatalogIdentity(row,card('A/Tools','x',repoSubdirectory===undefined?{}:{repoSubdirectory})),expected,String(repoSubdirectory));
  const root=call(await install({source:'./'}));
  assert.equal(matchesCatalogIdentity(root,card('a/tools','x',{repoSubdirectory:null})),true);
  assert.equal(matchesCatalogIdentity(root,card('a/tools','x',{repoSubdirectory:'plugins/tool'})),false);
});

test('every source form Codex accepts names its repository and folder',async t=>{
  const {install}=await codexHome(t);
  const keys=async options=>{const p=await install(options);return [p.codexRepoKey,p.codexSourceKey];};
  const from=(repo,path)=>[claudeKey(repo,null),claudeKey(repo,path)];
  for(const url of ['https://github.com/A/Tools','https://github.com/a/tools.git','git@github.com:a/tools.git','ssh://git@github.com/a/tools.git','https://someone:x@github.com/a/tools.git'])
    assert.deepEqual(await keys({config:git(url)}),from('a/tools','plugins/tool'),url);
  assert.deepEqual(await keys({config:git('https://github.com/a/tools').replaceAll('"',"'").replaceAll('\n','\r\n')}),from('a/tools','plugins/tool'),'literal strings, Windows line ends');
  assert.deepEqual(await keys({config:git('https://github.com/a/tools').replace('[marketplaces.site]','[marketplaces."site"] # note')}),from('a/tools','plugins/tool'),'quoted table');
  assert.deepEqual(await keys({source:local}),from('a/tools','plugins/tool'),'bare path');
  assert.deepEqual(await keys({file:'.claude-plugin/marketplace.json'}),from('a/tools','plugins/tool'));
  // A plugin can live in another repository than its marketplace, also when that marketplace is a local folder.
  const elsewhere={source:'url',url:'https://github.com/c/own.git'},folder={source:'git-subdir',url:'c/own',path:'./codex/tool'};
  assert.deepEqual(await keys({source:elsewhere}),from('c/own',null));
  assert.deepEqual(await keys({source:folder}),from('c/own','codex/tool'));
});

test("Codex's own marketplaces are read from the copy Codex keeps",async t=>{
  const {install}=await codexHome(t);
  for(const [market,file] of [['openai-curated','.agents/plugins/marketplace.json'],['openai-api-curated','.agents/plugins/api_marketplace.json']]) {
    const plugin=await install({config:'',market,root:'.tmp/plugins',file});
    assert.equal(plugin.codexSourceKey,claudeKey('openai/plugins','plugins/tool'),market);
    assert.equal(plugin.codexRepoKey,claudeKey('openai/plugins',null),market);
    assert.equal((await install({config:'',market,root:'.tmp/plugins',file,source:{source:'url',url:'https://github.com/vendor/own.git'}})).codexRepoKey,claudeKey('vendor/own',null));
  }
});

test('an unreadable source and older records keep the name rule',async t=>{
  const {home,install,call,store}=await codexHome(t);
  const folder=`[marketplaces.site]\nsource_type = "local"\nsource = '${join(home,'mine')}'\n`;
  for(const [label,options] of Object.entries({
    folder:{config:folder,root:'mine'},npm:{source:{source:'npm',package:'tool'}},outside:{source:{source:'local',path:'../tool'}},
    damaged:{manifest:'{'},renamed:{manifest:JSON.stringify({name:'other',plugins:[{name:'tool',source:local}]})},
    twice:{manifest:JSON.stringify({name:'site',plugins:[{name:'tool',source:local},{name:'tool',source:'./b'}]})},unconfigured:{config:''},
    // A repository on this computer says nothing certain.
    nested:{source:{source:'url',url:'./vendor/tool'}},disk:{source:{source:'url',url:'C:/work/tool'}},file:{source:{source:'url',url:'file:///work/a/tools'}},
  })) {
    const plugin=await install(options);
    assert.deepEqual([plugin.codexRepoKey,plugin.codexSourceKey],[undefined,undefined],label);
    const row=call(plugin,label);assert.equal(Object.hasOwn(row,'codexRepoKey'),false,label);
    await store.record(row,true);
  }
  assert.equal((await credited(store,card('a/tools'))).length,10);
});

test('a result keeps the source of its call, and a source that disappears in between loses nothing',async t=>{
  const {install,call,store}=await codexHome(t);
  const plugin=await install(),{codexRepoKey,codexSourceKey,...bare}=plugin;
  const start=call(plugin,'one','PreToolUse');assert.equal(start.success,null);
  await store.record(start,true);
  assert.equal(await store.record(call(bare,'one'),true),'promoted');
  await store.record(call(plugin,'two','PreToolUse'),true);
  assert.equal(await store.record(call(await install({config:git('https://github.com/b/tools.git')}),'two'),true),'duplicate');
  const rows=await store.rows();
  assert.deepEqual(rows.map(row=>row.codexRepoKey),[codexRepoKey,codexRepoKey]);
  assert.deepEqual(rows.map(row=>row.success).sort(),[null,true]);
  await assert.rejects(store.record({...call(plugin,'bad'),codexRepoKey:'a/tools'},true),/AGENT_FACT_INVALID/);
});
