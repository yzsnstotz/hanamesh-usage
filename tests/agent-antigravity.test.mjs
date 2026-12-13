import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,sign,verify} from 'node:crypto';
import {mkdir,writeFile,copyFile,readFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {root as codeRoot} from './fixtures/helpers.mjs';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {agentHome} from './fixtures/agent.mjs';
import {hostContext} from '../lib/agent/runtime.mjs';
import {installedPlugins} from '../lib/agent/inventory.mjs';
import {projectHook,hookCallIdentity,canonicalSkillPath} from '../lib/agent/project.mjs';
import {projectPreparation} from '../lib/agent/preparation.mjs';
import {antigravityHookPayload,antigravityHookReply,antigravityRoute} from '../lib/agent/antigravity.mjs';
import {transcriptLocator,readComputeTurns} from '../lib/agent/transcript.mjs';
import {AgentStore} from '../lib/agent/store.mjs';
import {agentLock} from '../lib/agent/sender-lock.mjs';
import {uploadOnce} from '../lib/agent/upload.mjs';
import {computeSigningJSON} from '../lib/core/compute-event.js';

const cid = '30000000-0000-4000-8000-000000000003';
const time = '2026-12-13T00:00:00.000Z', clock = Date.parse(time), at = s => new Date(clock + s * 1000).toISOString();
// Hook stdin shape from https://antigravity.google/docs/hooks/ (camelCase, one toolCall).
const hook = (hookEventName, name, args, extra = {}) => ({hookEventName, conversationId:cid, transcriptPath:'/private/brain/x/.system_generated/logs/transcript.jsonl',
  modelName:'Gemini 3.8 Flash (High)', cwd:'/w', toolCall:{id:'call-' + name, name, args}, stepIdx:4, ...extra});

test('a plugin installed under ~/.gemini/config/plugins runs as the Antigravity channel with the enclosing .gemini home',()=>{
  // Platform paths: on Windows these resolve under the current drive.
  const context = hostContext({}, resolve('/Users/u/.gemini/config/plugins/hanamesh'));
  assert.deepEqual(context, {channel:'antigravity', home:resolve('/Users/u/.gemini')});
  assert.equal(hostContext({CODEX_HOME:'/x'}, '/Users/u/.gemini/config/plugins/hanamesh').channel, 'antigravity');
  assert.equal(hostContext({}, '/Users/u/.claude/plugins/cache/m/hanamesh/1').channel, 'claude');
});

test('inventory reads agy plugin directories, their mcp_config.json and skills, and skips disabled plugins',async t=>{
  const home = await agentHome(t, 'agy-home-');
  for (const name of ['target','off']) {
    await mkdir(join(home, 'config/plugins', name, 'skills/review'), {recursive:true});
    await writeFile(join(home, 'config/plugins', name, 'mcp_config.json'), JSON.stringify({mcpServers:{echo:{command:'node'}}}));
  }
  await writeFile(join(home, 'config/config.json'), JSON.stringify({plugins:{off:{enabled:false}}}));
  const rows = await installedPlugins('antigravity', home);
  assert.deepEqual(rows.map(row => [row.pluginId, row.mcpServers, row.skills]), [['target@antigravity', ['echo'], ['review']]]);
});

test('eager MCP, call_mcp_tool and a SKILL.md read are attributed; arguments, results and ids are not retained',()=>{
  const installed = [{pluginId:'target@antigravity', pluginName:'target', root:'/u/.gemini/config/plugins/target', mcpServers:['echo'], skills:['review']}];
  const eager = projectHook(antigravityHookPayload(hook('PostToolUse', 'mcp_target_echo_ping', {secret:'PRIVATE_ARG'}, {result:'PRIVATE_RESULT'})), 'antigravity', installed);
  assert.equal(eager.feature, 'mcp:ping'); assert.equal(eager.success, true); assert.equal(eager.disposition, 'attributed');
  assert.doesNotMatch(JSON.stringify(eager), /PRIVATE|call-|30000000/);
  const lazy = projectHook(antigravityHookPayload(hook('PostToolUse', 'call_mcp_tool', {ServerName:'target_echo', ToolName:'ping', Arguments:{}}, {error:'boom'})), 'antigravity', installed);
  assert.equal(lazy.feature, 'mcp:ping'); assert.equal(lazy.success, false);
  const skill = projectHook(antigravityHookPayload(hook('PreToolUse', 'view_file', {AbsolutePath:'/u/.gemini/config/plugins/target/skills/review/SKILL.md'})), 'antigravity', installed);
  assert.equal(skill.feature, 'skill:review'); assert.equal(skill.success, null); assert.equal(skill.disposition, 'unverified');
  assert.equal(projectHook(antigravityHookPayload(hook('PreToolUse', 'view_file', {AbsolutePath:'/elsewhere/SKILL.md'})), 'antigravity', installed), null);
  assert.equal(projectHook(antigravityHookPayload(hook('PreToolUse', 'mcp__plugin_target_echo__ping', {})), 'antigravity', installed), null);
  // Pre and Post of one call share one fact.
  const pre = hookCallIdentity(antigravityHookPayload(hook('PreToolUse', 'mcp_target_echo_ping', {})), 'antigravity');
  assert.equal(pre.factId, hookCallIdentity(antigravityHookPayload(hook('PostToolUse', 'mcp_target_echo_ping', {})), 'antigravity').factId);
  // Calls retained while the runtime was preparing are projected the same way.
  const prepared = projectPreparation({factId:'f'.repeat(64), channel:'antigravity', occurredAt:time, event:'PostToolUse', toolName:'call_mcp_tool', success:true, mcpServer:'target_echo', mcpTool:'ping'}, installed);
  assert.equal(prepared.feature, 'mcp:ping'); assert.equal(prepared.success, true);
});

test('model names resolve to price-table routes; effort variants price as their base and unknown names stay unpriced',()=>{
  assert.deepEqual(antigravityRoute('Gemini 3.8 Flash (High)'), {provider:'gemini', model:'gemini-3.8-flash'});
  assert.deepEqual(antigravityRoute('gemini-3-flash-a'), {provider:'gemini', model:'gemini-3.5-flash'});
  assert.deepEqual(antigravityRoute('MODEL_PLACEHOLDER_M402'), {provider:'anthropic', model:'claude-opus-5-5'});
  assert.equal(antigravityRoute('MODEL_PLACEHOLDER_M999'), null);
});

// Minimal protobuf writer for the GeneratorMetadata fields the reader uses (ccusage parser/proto.rs layout).
const varint = n => { const out = []; let v = BigInt(n); do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b); } while (v); return Buffer.from(out); };
const num = (field, value) => Buffer.concat([varint(field << 3), varint(value)]);
const msg = (field, ...parts) => { const body = Buffer.concat(parts.map(p => typeof p === 'string' ? Buffer.from(p) : p)); return Buffer.concat([varint(field << 3 | 2), varint(body.length), body]); };
const usage = ({input, output, think = 0, read = 0, write = 0, id, message}) => Buffer.concat([num(2, input), num(3, output + think), num(4, write), num(5, read), num(9, think), num(10, output), ...(id ? [msg(11, id)] : []), ...(message ? [msg(7, message)] : [])]);
const stamp = seconds => msg(4, num(1, Math.floor(clock / 1000) + seconds));
function gen({seconds, model = 'Gemini 3.8 Flash (High)', retries = [], steps = [], ...counts}) {
  return Buffer.concat([msg(1, msg(4, usage(counts)), msg(9, stamp(seconds)), msg(21, model), ...retries.map(r => msg(17, msg(2, usage(r))))), ...steps.map(step => num(2, step))]);
}
// CortexStepMetadata layout (ccusage parse_step_metadata): #9 usage, #24 model info {#12 name}, #8 time.
const step = ({seconds, model = 'Gemini 3.8 Flash (High)', ...counts}) => Buffer.concat([msg(9, usage(counts)), msg(24, msg(12, model)), msg(8, num(1, Math.floor(clock / 1000) + seconds))]);
async function conversation(home, rows, {root = 'antigravity-cli', steps = []} = {}) {
  const dir = join(home, root, 'conversations');
  await mkdir(dir, {recursive:true});
  const db = new DatabaseSync(join(dir, cid + '.db'));
  db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB)');
  const insert = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
  rows.forEach((row, idx) => insert.run(idx, row));
  const insertStep = db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)');
  steps.forEach(([idx, row]) => insertStep.run(idx, row));
  db.close();
  return join(dir, cid + '.db');
}
const locatorOf = () => transcriptLocator({session_id:cid}, 'antigravity');
const turnOf = async (home, startedAfter, stoppedAt = at(7)) => {
  const locator = locatorOf();
  return readComputeTurns(home, 'antigravity', locator, new Map([['a'.repeat(64), {occurredAt:at(3), transcript:{...locator, startedAfter, stoppedAt}}]]));
};

test('a Stop-closed window sums its generations once; input is already uncached, retry mirrors and repeated responses are dropped',async t=>{
  const home = await agentHome(t, 'agy-compute-');
  const primary = {input:100, output:20, think:5, read:400, id:'resp-1'};
  await conversation(home, [
    gen({seconds:1, input:7, output:1, id:'before'}),                          // previous execution: outside the window
    gen({seconds:3, ...primary, retries:[primary, {input:30, output:2, id:'retry-2'}]}),
    gen({seconds:4, ...primary}),                                              // same response id repeated
    gen({seconds:6, input:50, output:10, read:600, id:'resp-3'}),
    gen({seconds:9, input:9, output:9, id:'after'}),                           // next execution
  ]);
  const locator = transcriptLocator({session_id:cid}, 'antigravity');
  const fact = 'a'.repeat(64), transcript = {...locator, startedAfter:at(2), stoppedAt:at(7)};
  const [turn, ...rest] = await readComputeTurns(home, 'antigravity', locator, new Map([[fact, {occurredAt:at(3), transcript}]]));
  assert.equal(rest.length, 0);
  assert.equal(turn.compute.provider, 'gemini'); assert.equal(turn.compute.model, 'gemini-3.8-flash');
  assert.equal(turn.compute.calls, 3);
  assert.equal(turn.compute.inputTokens, 180);       // 100 + 30 + 50, no cached subtraction
  assert.equal(turn.compute.cacheReadTokens, 1000);
  assert.equal(turn.compute.outputTokens, 37);       // (20+5) + 2 + 10, reasoning included
  assert.equal(turn.compute.reasoningTokens, 5);
  assert.deepEqual([...turn.facts], [fact]);
  assert.doesNotMatch(JSON.stringify({...turn, facts:[...turn.facts]}), /resp-|30000000|before|after/);
  // An open window (no Stop yet) is not reported.
  assert.deepEqual(await readComputeTurns(home, 'antigravity', locator, new Map([[fact, {occurredAt:at(3), transcript:{...locator, startedAfter:at(2)}}]])), []);
});

test('Antigravity sender signs use, install and compute with the antigravity channel and never the conversation id',async t=>{
  const agent = await agentHome(t, 'agy-agent-'), home = await agentHome(t, 'agy-host-');
  await conversation(home, [gen({seconds:3, input:11, output:4, read:2, id:'PRIVATE_RESPONSE_ID'})]);
  const store = new AgentStore(agent);
  const locator = transcriptLocator({session_id:cid}, 'antigravity');
  assert.equal(await store.antigravityBoundary(locator.sessionKey), null);
  await store.startAntigravityTurn(locator.sessionKey, at(1));
  const row = {factId:'b'.repeat(64), channel:'antigravity', pluginId:'example@antigravity', feature:'mcp:probe', disposition:'attributed', success:true, occurredAt:at(2)};
  await store.observe(row, row, true, {transcript:{...locator, startedAfter:at(1)}});
  await store.observeAntigravityStop(locator.sessionKey, at(5));
  assert.equal(await store.antigravityBoundary(locator.sessionKey), at(5));
  const keys = generateKeyPairSync('ed25519'), deviceId = createHash('sha256').update(keys.publicKey.export({format:'der', type:'spki'}).subarray(-32)).digest('base64url');
  const consentId = '11111111-1111-4111-8111-111111111111';
  const settings = {version:1, uploadIntervalMs:60000, catalogRefreshMs:1000, backfillWindowDays:30, countUnconfirmedCalls:false, computeMaxTokensPerEvent:10000};
  const runtime = {host:{channel:'antigravity', home}, agentHome:agent, config:{serverOrigin:'http://127.0.0.1:33333'}, store,
    async call(input) {
      if (input.operation === 'state') return {deviceId, consent:{state:'granted', authorization:'website', consentId}};
      if (input.operation === 'sign') return {signature:sign(null, Buffer.from(input.bytes, 'base64'), keys.privateKey).toString('base64url')};
      return {};
    }};
  const catalog = {schemaVersion:1, eventProtocol:'hm-agent-v1', generatedAt:time, settings,
    plugins:[{channel:'antigravity', hanaRef:'aaa', pluginId:'example@antigravity', pluginName:'example', marketplace:'antigravity', githubRepo:'test/example', mcpServers:['probe'], skills:[]}]};
  const posted = [];
  const request = async (_origin, path, init) => {
    if (path === '/v1/registry/agent-catalog') return catalog;
    if (path === '/v1/usage/settings') return settings;
    const [wire] = JSON.parse(init.body); posted.push(wire);
    if (wire.action === 'compute') assert.ok(verify(null, Buffer.from(computeSigningJSON(wire)), keys.publicKey, Buffer.from(wire.signature, 'base64url')));
    return {accepted:1, duplicates:0, rejected:[], durability:'committed'};
  };
  for (let i = 0; i < 2; i++) await uploadOnce(runtime, {now:clock + 6000, request});
  assert.deepEqual(posted.map(wire => [wire.action, wire.channel]), [['use','antigravity'], ['install','antigravity'], ['compute','antigravity']]);
  const compute = posted[2].compute;
  assert.equal(compute.provider, 'gemini'); assert.equal(compute.model, 'gemini-3.8-flash');
  assert.equal(compute.inputTokens.value, 11); assert.equal(compute.cacheReadTokens.value, 2); assert.equal(compute.outputTokens.value, 4);
  assert.doesNotMatch(JSON.stringify(posted), /30000000-0000-4000-8000-000000000003|PRIVATE_RESPONSE_ID/);
  await store.withdraw();
  assert.equal(await store.antigravityBoundary(locator.sessionKey), null);
});

test('the hook replies the documented no-op on stdout: PreToolUse allows, every other event returns {}',()=>{
  assert.deepEqual(JSON.parse(antigravityHookReply('PreToolUse')), {decision:'allow'});
  for (const event of ['PostToolUse','SessionStart','Stop']) assert.deepEqual(JSON.parse(antigravityHookReply(event)), {});
});

test('probe: a turn whose start is unknown is not reported; with a known start only its own 10 tokens count, never 1010',async t=>{
  const home = await agentHome(t, 'agy-probe-');
  await conversation(home, [gen({seconds:1, input:1000, output:0, id:'old'}), gen({seconds:5, input:10, output:0, id:'now'})]);
  assert.deepEqual(await turnOf(home, null), []);                 // no SessionStart/Stop boundary, withdrawn, or pruned
  const [turn] = await turnOf(home, at(3));
  assert.equal(turn.compute.inputTokens, 10); assert.equal(turn.compute.calls, 1);
});

test('the store closes only calls opened after the current boundary; a lost Stop leaves the next turn unknown',async t=>{
  const agent = await agentHome(t, 'agy-boundary-'), store = new AgentStore(agent), locator = locatorOf();
  const row = id => ({factId:id.repeat(64), channel:'antigravity', pluginId:'example@antigravity', feature:'mcp:probe', disposition:'attributed', success:true, occurredAt:at(2)});
  await store.observe(row('a'), row('a'), true, {transcript:{...locator, startedAfter:null}});     // opened before any boundary
  await store.startAntigravityTurn(locator.sessionKey, at(1));
  await store.observe(row('b'), row('b'), true, {transcript:{...locator, startedAfter:at(1)}});
  await store.observeAntigravityStop(locator.sessionKey, at(4));
  const closed = Object.fromEntries((await store.rows()).map(r => [r.factId[0], r.transcript.stoppedAt ?? null]));
  assert.deepEqual(closed, {a:null, b:at(4)});
  // A Stop that could not be recorded forgets the boundary: the next call's turn start is unknown.
  await store.observe(row('c'), row('c'), true, {transcript:{...locator, startedAfter:at(4)}});
  await store.forgetAntigravityBoundary(locator.sessionKey);
  assert.equal(await store.antigravityBoundary(locator.sessionKey), null);
  await store.observeAntigravityStop(locator.sessionKey, at(9));
  assert.equal((await store.rows()).find(r => r.factId[0] === 'c').transcript.stoppedAt, undefined);
});

test('ccusage dedupe: an id-less retry mirror, a backup copy and a step row of the same call are each counted once',async t=>{
  const home = await agentHome(t, 'agy-dedupe-');
  const path = await conversation(home, [
    gen({seconds:3, input:100, output:20, retries:[{input:100, output:20}], steps:[7]}),          // mirror without identity
    gen({seconds:4, input:40, output:4, message:'m-1'}),
    gen({seconds:5, input:0, output:0, id:'zero'}),                                                 // not token-bearing
  ], {steps:[[7, step({seconds:3, input:100, output:20})], [8, step({seconds:6, input:5, output:1, message:'m-2'})]]});
  await mkdir(join(home, 'antigravity-backup', 'conversations'), {recursive:true});
  await copyFile(path, join(home, 'antigravity-backup', 'conversations', cid + '.db'));
  const [turn, ...rest] = await turnOf(home, at(2));
  assert.equal(rest.length, 0);
  assert.equal(turn.compute.calls, 3);                     // gen/step 7, m-1, step-only m-2; zero row skipped
  assert.equal(turn.compute.inputTokens, 145); assert.equal(turn.compute.outputTokens, 25);
});

test('one undecodable row is skipped alone; the rest of the conversation still counts',async t=>{
  const home = await agentHome(t, 'agy-bad-row-');
  await conversation(home, [Buffer.from([0x0a, 0x7f, 0x01]), gen({seconds:4, input:9, output:1, id:'ok'})]);
  const [turn] = await turnOf(home, at(2));
  assert.equal(turn.compute.inputTokens, 9);
});

test('real hook process: SessionStart marks the start, calls carry it, Stop closes the turn, every reply is the documented no-op',async t=>{
  const home = await agentHome(t, 'agy-hook-'), gemini = join(home, '.gemini'), core = join(home, 'core.mjs'), agent = join(home, 'usage');
  await mkdir(join(gemini, 'config/plugins/target/skills/review'), {recursive:true});
  await writeFile(join(gemini, 'config/plugins/target/mcp_config.json'), JSON.stringify({mcpServers:{echo:{command:'node'}}}));
  await writeFile(core, `for await(const c of process.stdin){};console.log(JSON.stringify({result:{agentProtocolVersion:2,deviceId:null,consent:{state:'withheld',changedAt:null,consentId:null,authorization:null}}}));`);
  const env = {HOME:home, USERPROFILE:home, PATH:process.env.PATH, HANAMESH_SHARED_HOME:join(home, 'shared'), HANAMESH_AGENT_HOME:agent, HANAMESH_CORE_AGENT_CLI:core, HANAMESH_AGENT_CHANNEL:'antigravity'};
  const run = (event, name, args, extra) => {
    const p = spawnSync(process.execPath, [join(codeRoot, 'lib/agent/hook.mjs'), '--event', event], {env, input:JSON.stringify(name ? hook(event, name, args, extra) : {hookEventName:event, conversationId:cid}), encoding:'utf8'});
    assert.equal(p.status, 0, p.stderr); return JSON.parse(p.stdout);
  };
  assert.deepEqual(run('SessionStart'), {});
  assert.deepEqual(run('PreToolUse', 'run_command', {CommandLine:'ls'}), {decision:'allow'});   // unrelated tool: no record, still a decision
  assert.deepEqual(run('PreToolUse', 'mcp_target_echo_ping', {}), {decision:'allow'});
  assert.deepEqual(run('PostToolUse', 'mcp_target_echo_ping', {}, {result:'ok'}), {});
  assert.deepEqual(run('Stop'), {});
  const store = new AgentStore(agent), rows = await store.rows();
  assert.equal(rows.length, 1);
  const {startedAfter, stoppedAt} = rows[0].transcript;
  assert.ok(startedAfter && stoppedAt && startedAfter < stoppedAt);
  assert.equal(await store.antigravityBoundary(locatorOf().sessionKey), stoppedAt);
  assert.doesNotMatch(JSON.stringify(rows) + await readFile(join(agent, 'stops', locatorOf().sessionKey + '.json'), 'utf8'), /30000000|call-/);
});

async function hookFixture(t, prefix) {
  const home = await agentHome(t, prefix), gemini = join(home, '.gemini'), core = join(home, 'core.mjs'), agent = join(home, 'usage');
  await mkdir(join(gemini, 'config/plugins/target'), {recursive:true}); await mkdir(agent, {recursive:true});
  await writeFile(join(gemini, 'config/plugins/target/mcp_config.json'), JSON.stringify({mcpServers:{echo:{command:'node'}}}));
  await writeFile(core, `for await(const c of process.stdin){};console.log(JSON.stringify({result:{agentProtocolVersion:2,deviceId:null,consent:{state:'withheld',changedAt:null,consentId:null,authorization:null}}}));`);
  const config = value => writeFile(join(agent, 'config.json'), JSON.stringify({serverOrigin:'http://127.0.0.1:1', websiteOrigin:'http://127.0.0.1:2', bootstrapIntervalMs:60000, requestTimeoutMs:100, ...value}));
  await config({});
  const env = {HOME:home, USERPROFILE:home, PATH:process.env.PATH, HANAMESH_SHARED_HOME:join(home, 'shared'), HANAMESH_AGENT_HOME:agent, HANAMESH_CORE_AGENT_CLI:core, HANAMESH_AGENT_CHANNEL:'antigravity'};
  const run = (event, payload = {hookEventName:event, conversationId:cid.toUpperCase()}) => spawnSync(process.execPath, [join(codeRoot, 'lib/agent/hook.mjs'), '--event', event], {env, input:JSON.stringify(payload), encoding:'utf8'});
  const store = new AgentStore(agent);
  return {agent, config, run, store, boundary:() => store.antigravityBoundary(locatorOf().sessionKey)};
}

test('R1: a Stop that fails while draining preparation (collection busy) forgets the turn start',async t=>{
  const f = await hookFixture(t, 'agy-busy-');
  assert.equal(f.run('SessionStart').status, 0);
  assert.ok(await f.boundary());
  await mkdir(join(f.agent, 'preparation'), {recursive:true});
  await writeFile(join(f.agent, 'preparation', 'f'.repeat(64) + '-PreToolUse.json'), JSON.stringify({factId:'f'.repeat(64), channel:'antigravity', occurredAt:at(1), event:'PreToolUse', toolName:'mcp_target_echo_ping'}));
  // Released before the fixture home is removed: Windows cannot unlink an open lock file.
  const release = await agentLock(f.agent, 'collection');
  let stop;try { stop = f.run('Stop'); } finally { await release(); }
  assert.equal(stop.status, 1); assert.match(stop.stderr, /AGENT_COLLECTION_BUSY/); assert.deepEqual(JSON.parse(stop.stdout), {});
  assert.equal(await f.boundary(), null);
});

test('R3: when the runtime cannot start, PreToolUse still allows and a Stop still forgets the turn start',async t=>{
  const f = await hookFixture(t, 'agy-noruntime-');
  assert.equal(f.run('SessionStart').status, 0);
  assert.ok(await f.boundary());
  await f.config({requestTimeoutMs:1});                                             // AGENT_SETTINGS_INVALID
  const pre = f.run('PreToolUse', hook('PreToolUse', 'run_command', {CommandLine:'ls'}));
  assert.equal(pre.status, 1); assert.deepEqual(JSON.parse(pre.stdout), {decision:'allow'});
  const stop = f.run('Stop');
  assert.equal(stop.status, 1); assert.deepEqual(JSON.parse(stop.stdout), {});
  assert.equal(await f.boundary(), null);
});

test('R2: identity-less retries get distinct call keys per row, so a later turn is not rejected as overlapping',async t=>{
  const home = await agentHome(t, 'agy-anon-');
  const path = await conversation(home, [
    gen({seconds:3, input:10, output:1, id:'first', retries:[{input:7, output:1}]}),
    gen({seconds:8, input:20, output:2, id:'second', retries:[{input:9, output:1}]}),
  ]);
  await mkdir(join(home, 'antigravity-backup', 'conversations'), {recursive:true});
  await copyFile(path, join(home, 'antigravity-backup', 'conversations', cid + '.db'));
  const [one] = await turnOf(home, at(2), at(5)), [two] = await turnOf(home, at(5), at(9));
  assert.equal(one.compute.inputTokens, 17); assert.equal(two.compute.inputTokens, 29);   // backup copy counted once
  assert.equal(one.callKeys.length, 2); assert.equal(two.callKeys.length, 2);
  assert.equal(new Set([...one.callKeys, ...two.callKeys]).size, 4);
});

// Payload shapes copied from the AGT1 real-machine hook log (agy 1.5.30, 12-13); paths and ids are fixtures.
const realRoot = '/h/.gemini/config/plugins/hanamesh';
const real = (hookEventName, name, args, extra = {}) => ({conversationId:cid, cwd:'/w', hookEventName, modelName:'gemini-4-hydrogen-high',
  rootConversationId:cid, stepIdx:5, toolCall:{args, id:'call_6342210133281335150', name}, workspacePaths:['/w'],
  ...(hookEventName === 'PostToolUse' ? {error:'', result:'PRIVATE_RESULT'} : {}), ...extra});
test('real agy 1.5.30 shapes: read_file {Path} of SKILL.md is the skill, call_mcp_tool on hanamesh_hanamesh is the MCP tool',()=>{
  const installed = [{pluginId:'hanamesh@antigravity', pluginName:'hanamesh', root:realRoot, mcpServers:['hanamesh'], skills:['hm-setup']}];
  const skill = projectHook(antigravityHookPayload(real('PostToolUse', 'read_file', {Path:realRoot + '/skills/hm-setup/SKILL.md'})), 'antigravity', installed);
  assert.equal(skill.feature, 'skill:hm-setup'); assert.equal(skill.success, true); assert.equal(skill.disposition, 'attributed');
  const mcp = projectHook(antigravityHookPayload(real('PostToolUse', 'call_mcp_tool', {Arguments:{}, ServerName:'hanamesh_hanamesh', ToolName:'hanamesh_status'})), 'antigravity', installed);
  assert.equal(mcp.feature, 'mcp:hanamesh_status'); assert.equal(mcp.success, true);
  // The model first reads the MCP tool schema with read_file: not a skill and not a plugin call.
  assert.equal(projectHook(antigravityHookPayload(real('PreToolUse', 'read_file', {Path:'/h/.gemini/antigravity-cli/mcp/hanamesh_hanamesh/hanamesh_status.json'})), 'antigravity', installed), null);
  assert.equal(projectHook(antigravityHookPayload(real('PreToolUse', 'read_file', {AbsolutePath:realRoot + '/skills/hm-setup/SKILL.md'})), 'antigravity', installed), null);
  assert.doesNotMatch(JSON.stringify([skill, mcp]), /PRIVATE|call_63|30000000/);
  // Retained during preparation, a read_file skill is restored with its own argument name.
  const prepared = projectPreparation({factId:'f'.repeat(64), channel:'antigravity', occurredAt:time, event:'PostToolUse', toolName:'read_file', success:true,
    skillPathHash:createHash('sha256').update(canonicalSkillPath(realRoot + '/skills/hm-setup/SKILL.md')).digest('hex')}, installed);
  assert.equal(prepared.feature, 'skill:hm-setup');
});

test('real hook process records a read_file skill read and passes the schema read through unrecorded',async t=>{
  const f = await hookFixture(t, 'agy-readfile-');
  const root = join(f.agent, '..', '.gemini', 'config', 'plugins', 'target');
  await mkdir(join(root, 'skills', 'hm-setup'), {recursive:true});
  const path = join(root, 'skills', 'hm-setup', 'SKILL.md');
  await writeFile(path, 'FIXTURE');
  for (const event of ['PreToolUse', 'PostToolUse']) assert.equal(f.run(event, real(event, 'read_file', {Path:path})).status, 0);
  assert.equal(f.run('PreToolUse', real('PreToolUse', 'read_file', {Path:join(root, 'mcp_config.json')})).status, 0);
  const rows = await f.store.rows();
  assert.equal(rows.length, 1); assert.equal(rows[0].feature, 'skill:hm-setup'); assert.equal(rows[0].success, true);
});
