import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {agentHome} from './fixtures/agent.mjs';
import {sumComputeUsage,splitComputeUsage,knownSum,computeKey} from '../lib/core/compute.js';
import {computeEventForTurn,computeSigningJSON,validUsageCompute} from '../lib/core/compute-event.js';
import {computeForTerminal} from '../lib/core/project.js';
import {transcriptLocator,readComputeTurns} from '../lib/agent/transcript.mjs';

// C-USAGE 0.38 compute.promptTokens; orchestration 12-13: the smallest single-request prompt among the counted requests
// (each request's length in its provider's native definition), never divided or summed, omitted when any is unmeasured.
const line = 200000;
const call = (input, read, write, extra = {}) => ({provider:'anthropic', model:'claude-fixture', calls:1, inputTokens:input, outputTokens:10,
  reasoningTokens:null, cacheReadTokens:read, cacheWriteTokens:write, cacheWrite5mTokens:null, cacheWrite1hTokens:null,
  promptTokens:knownSum(input, read, write), ...extra});
const use = {deviceId:'If4x36FUomFia_hUBG_SJxt77UtqvkWqWId-9H-XIbk', hanaRef:'aaa', eventId:'11111111-2222-4333-8444-555555555555',
  nonce:'g11111111-1111-4111-8111-111111111111.n0', channel:'claude', feature:'mcp:probe', success:true};
const event = usage => computeEventForTurn(use, 'turn', '2026-12-13T00:00:00.000Z', usage);

test('one request over the line: the event carries the smaller prompt, so no long-context tier applies',()=>{
  const total = sumComputeUsage([call(5000, 250000, 1000), call(3000, 4000, 0)]);
  assert.equal(total.promptTokens, 7000);
  assert.ok(total.promptTokens < line);
  assert.deepEqual(event(total).compute.promptTokens, {state:'reported', value:7000});
});

test('every request over the line: the event carries the smallest of them, which is over the line',()=>{
  const total = sumComputeUsage([call(1000, 240000, 5000), call(2000, 210000, 0)]);
  assert.equal(total.promptTokens, 212000);
  assert.ok(event(total).compute.promptTokens.value > line);
});

test('a request without per-request cache counts: promptTokens is omitted and the signed bytes are the 0.37 bytes',()=>{
  const total = sumComputeUsage([call(1000, 240000, 5000), call(2000, 210000, null)]);
  assert.equal(total.promptTokens, null);
  const compute = event(total).compute;
  assert.equal(Object.hasOwn(compute, 'promptTokens'), false);
  const signed = computeSigningJSON(event(total));
  assert.doesNotMatch(signed, /promptTokens/);
  // Same bytes as the same event built without any prompt measurement.
  assert.equal(signed, computeSigningJSON(event({...total, promptTokens:undefined})));
  assert.equal(knownSum(1, null, 0), null); assert.equal(knownSum(1, undefined), null); assert.equal(knownSum(1, 2), 3);
});

test('splitting a turn across plugins neither divides nor sums promptTokens; it is signed right after reasoningTokens',()=>{
  const total = sumComputeUsage([call(1000, 240000, 5000)]);
  const shares = splitComputeUsage(total, ['b', 'a', 'c']);
  assert.deepEqual(shares.map(share => share.compute.promptTokens), [246000, 246000, 246000]);
  assert.equal(shares.reduce((sum, share) => sum + share.compute.inputTokens, 0), 1000);
  const signed = JSON.parse(computeSigningJSON(event(shares[0].compute)));
  assert.deepEqual(Object.keys(signed.compute).slice(-2), ['reasoningTokens', 'promptTokens']);
  assert.equal(validUsageCompute(event(shares[0].compute).compute), true);
  const base = event(shares[0].compute).compute;
  assert.equal(validUsageCompute({...base, promptTokens:{state:'unavailable', value:null}}), true);
  for (const invalid of [{state:'reported', value:-1}, 7, {state:'reported', value:1, extra:true}]) assert.equal(validUsageCompute({...base, promptTokens:invalid}), false);
});

const sid = '10000000-0000-4000-8000-000000000001', clock = Date.parse('2026-12-03T00:00:00.000Z'), at = s => new Date(clock + s * 1000).toISOString();
const journal = rows => rows.map(row => JSON.stringify(row) + '\n').join('');

test('Claude: each message/request pair is one request; prompt = input + cache read + cache creation',async t=>{
  const home = await agentHome(t, 'prompt-claude-'), project = join(home, 'projects', 'p');
  await mkdir(project, {recursive:true});
  const path = join(project, sid + '.jsonl'), locator = transcriptLocator({session_id:sid, transcript_path:path}, 'claude');
  const line = ({type = 'assistant', uuid, seconds, blocks, requestId, counts}) => ({type, uuid, requestId, sessionId:sid, timestamp:at(seconds),
    message:{id:uuid, model:'claude-fixture', content:blocks, usage:counts}});
  await writeFile(path, journal([
    line({type:'user', uuid:'prompt', seconds:0, blocks:'x'}),
    line({uuid:'a', seconds:1, requestId:'r1', counts:{input_tokens:10, output_tokens:1, cache_read_input_tokens:205000, cache_creation_input_tokens:20}, blocks:[{type:'tool_use', id:'tool'}]}),
    {type:'user', uuid:'res', sessionId:sid, timestamp:at(2), sourceToolAssistantUUID:'a', message:{content:[{type:'tool_result'}]}},
    line({uuid:'b', seconds:3, requestId:'r2', counts:{input_tokens:5, output_tokens:1, cache_read_input_tokens:1000, cache_creation_input_tokens:7}, blocks:[{type:'text', text:'x'}]}),
  ]));
  const [turn] = await readComputeTurns(home, 'claude', locator, new Map([[computeKey('claude', sid, 'tool'), {occurredAt:at(1)}]]), at(5));
  assert.equal(turn.compute.promptTokens, 1012);            // cache_creation counts in Claude's prompt length
});

const codexTurn = async (t, extra, counts = [[230000, 200000], [240000, 220000]]) => {
  const home = await agentHome(t, 'prompt-codex-'), dir = join(home, 'sessions', '2026', '12', '03'), tid = '20000000-0000-4000-8000-000000000002';
  await mkdir(dir, {recursive:true});
  const tokens = (input, cached, total) => ({input_tokens:input, cached_input_tokens:cached, output_tokens:1, total_tokens:total, ...extra});
  const entry = (type, payload, seconds) => ({type, payload, timestamp:at(seconds)});
  await writeFile(join(dir, 'rollout-2026-12-03T00-00-00-' + sid + '.jsonl'), journal([
    entry('session_meta', {id:sid, model_provider:'openai'}, 0), entry('turn_context', {turn_id:tid, model:'gpt-fixture'}, 1),
    ...counts.map(([input, cached], i) => entry('event_msg', {type:'token_count', info:{last_token_usage:tokens(input, cached, input + 1),
      total_token_usage:{total_tokens:counts.slice(0, i + 1).reduce((sum, [n]) => sum + n + 1, 0)}}}, 2 + i / 10)),
    entry('event_msg', {type:'task_complete', turn_id:tid}, 4),
  ]));
  const locator = transcriptLocator({session_id:sid, turn_id:tid}, 'codex');
  return (await readComputeTurns(home, 'codex', locator, new Set([locator.turnKey])))[0];
};
test('Codex: the prompt is input_tokens, which already includes cached tokens; a missing cache write is not "unmeasured"',async t=>{
  for (const extra of [{}, {cache_write_input_tokens:0}]) {
    const {compute} = await codexTurn(t, extra);
    assert.equal(compute.promptTokens, 230000);             // not 230000 + 200000 cached
    assert.equal(compute.inputTokens + compute.cacheReadTokens, 470000);
  }
});

test('Codex: a reported cache write is part of input_tokens and leaves the plain input once',async t=>{
  const parts = ({compute:c}) => [c.inputTokens, c.cacheReadTokens, c.cacheWriteTokens];
  const one = await codexTurn(t, {cache_write_input_tokens:300}, [[1000, 600]]);
  assert.deepEqual(parts(one), [100, 600, 300]);            // three disjoint parts add up to input_tokens
  assert.equal(one.compute.promptTokens, 1000); assert.equal(one.compute.totalTokens, 1001);
  assert.deepEqual(parts(await codexTurn(t, {cache_write_input_tokens:0}, [[1000, 600]])), [400, 600, 0]);
  assert.deepEqual(parts(await codexTurn(t, {}, [[1000, 600]])), [400, 600, null]);   // unreported stays unreported
  assert.deepEqual(parts(await codexTurn(t, {cache_write_input_tokens:400}, [[1000, 600]])), [0, 600, 400]);
  assert.equal(await codexTurn(t, {cache_write_input_tokens:401}, [[1000, 600]]), undefined);
  const many = await codexTurn(t, {cache_write_input_tokens:300}, [[1000, 600], [2000, 1500]]);
  assert.deepEqual(parts(many), [300, 2100, 600]);
  const shares = splitComputeUsage(many.compute, ['a', 'b', 'c']).map(share => parts(share));
  assert.equal(shares.flat().reduce((sum, n) => sum + n, 0), 3000);
});

test('Antigravity: each generation is one request; prompt = uncached input + cached input',async t=>{
  const home = await agentHome(t, 'prompt-agy-'), cid = '30000000-0000-4000-8000-000000000003', base = Math.floor(Date.parse('2026-12-13T00:00:00.000Z') / 1000);
  const varint = n => { const out = []; let v = BigInt(n); do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b); } while (v); return Buffer.from(out); };
  const num = (f, v) => Buffer.concat([varint(f << 3), varint(v)]);
  const msg = (f, ...parts) => { const body = Buffer.concat(parts.map(p => typeof p === 'string' ? Buffer.from(p) : p)); return Buffer.concat([varint(f << 3 | 2), varint(body.length), body]); };
  const gen = (s, input, read, id, write = 0) => msg(1, msg(4, num(2, input), num(3, 1), num(4, write), num(5, read), num(10, 1), msg(11, id)), msg(9, msg(4, num(1, base + s))), msg(21, 'Gemini 3.8 Flash'));
  const dir = join(home, 'antigravity-cli', 'conversations');
  await mkdir(dir, {recursive:true});
  const db = new DatabaseSync(join(dir, cid + '.db'));
  db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
  [gen(3, 100, 250000, 'one'), gen(4, 50, 210000, 'two', 900)].forEach((row, idx) => db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(idx, row));
  db.close();
  const locator = transcriptLocator({session_id:cid}, 'antigravity'), stamp = s => new Date((base + s) * 1000).toISOString();
  const [turn] = await readComputeTurns(home, 'antigravity', locator, new Map([['a'.repeat(64), {occurredAt:stamp(3), transcript:{...locator, startedAfter:stamp(2), stoppedAt:stamp(6)}}]]));
  assert.equal(turn.compute.promptTokens, 210050);          // #4 cache write is not part of the Antigravity prompt
  assert.equal(turn.compute.cacheWriteTokens, 900);
});

test('DSH: each assistant/message is one call; an unreported cache field makes the prompt unmeasured',()=>{
  const record = {provider:{state:'reported', value:'deepseek'}, model:{state:'reported', value:'deepseek-chat'}, execution:{turn:1}};
  const session = messages => ({inheritedEventCount:0, events:[{type:'turn/start', seq:0, data:{turn:1}},
    ...messages.map((usage, i) => ({type:'assistant/message', seq:i + 1, data:{turn:1, usage}}))]});
  const end = {type:'turn/end', seq:9, data:{turn:1}};
  const known = computeForTerminal(session([{inputTokens:10, outputTokens:1, cacheReadTokens:300000, cacheWriteTokens:0}, {inputTokens:4, outputTokens:1, cacheReadTokens:6, cacheWriteTokens:0}]), end, record);
  assert.equal(known.promptTokens, 10);
  assert.equal(computeForTerminal(session([{inputTokens:10, outputTokens:1}]), end, record).promptTokens, null);
});

test('DSH: Google omits a zero cached count, so seven Gemini models count an unreported read as zero per call',()=>{
  const run = (provider, model, messages) => computeForTerminal({inheritedEventCount:0, events:[{type:'turn/start', seq:0, data:{turn:1}},
    ...messages.map((usage, i) => ({type:'assistant/message', seq:i + 1, data:{turn:1, usage}}))]}, {type:'turn/end', seq:9, data:{turn:1}},
    {provider:{state:'reported', value:provider}, model:{state:'reported', value:model}, execution:{turn:1}});
  const miss = {inputTokens:20000, outputTokens:5}, hit = {inputTokens:100, outputTokens:5, cacheReadTokens:27000};
  for (const model of ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3-flash-preview', 'gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash']) {
    const mixed = run('google', model, [miss, hit, hit]);
    assert.equal(mixed.cacheReadTokens, 54000); assert.equal(mixed.inputTokens, 20200);
    assert.equal(mixed.cacheWriteTokens, null);             // only the read count is known to be omitted at zero
    assert.equal(run('google', model, [miss, miss]).cacheReadTokens, 0);
  }
  for (const [provider, model] of [['deepseek', 'deepseek-chat'], ['openai', 'gpt-6.3-astra'], ['google', 'gemini-3.1-pro-preview'], ['openrouter', 'gemini-3.6-flash']]) {
    assert.equal(run(provider, model, [miss, hit]).cacheReadTokens, null);
  }
  assert.equal(run('google', 'gemini-3.6-flash', [{...miss, cacheReadTokens:-1}]).cacheReadTokens, null);   // reported but invalid
  assert.equal(run('google', 'gemini-3.6-flash', [{outputTokens:5}]), null);                                // input is still required
});

test('Antigravity copies of one request keep one copy whole (smaller prompt), never a mix of per-field maxima',async t=>{
  const home = await agentHome(t, 'prompt-agy-copies-'), cid = '30000000-0000-4000-8000-000000000003', base = Math.floor(Date.parse('2026-12-13T00:00:00.000Z') / 1000);
  const varint = n => { const out = []; let v = BigInt(n); do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b); } while (v); return Buffer.from(out); };
  const num = (f, v) => Buffer.concat([varint(f << 3), varint(v)]);
  const msg = (f, ...parts) => { const body = Buffer.concat(parts.map(p => typeof p === 'string' ? Buffer.from(p) : p)); return Buffer.concat([varint(f << 3 | 2), varint(body.length), body]); };
  const gen = (input, read, output) => msg(1, msg(4, num(2, input), num(3, output), num(5, read), num(10, output), msg(11, 'same')), msg(9, msg(4, num(1, base + 3))), msg(21, 'Gemini 3.8 Flash'));
  const write = async (root, row) => {
    const dir = join(home, root, 'conversations'); await mkdir(dir, {recursive:true});
    const db = new DatabaseSync(join(dir, cid + '.db')); db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, row); db.close();
  };
  // Interleaved copies: one has more uncached input, the other more cached input. Per-field max would give 300 + 900.
  await write('antigravity-cli', gen(300, 100, 5));
  await write('antigravity-backup', gen(100, 900, 7));
  const locator = transcriptLocator({session_id:cid}, 'antigravity'), stamp = s => new Date((base + s) * 1000).toISOString();
  const [turn] = await readComputeTurns(home, 'antigravity', locator, new Map([['a'.repeat(64), {occurredAt:stamp(3), transcript:{...locator, startedAfter:stamp(2), stoppedAt:stamp(6)}}]]));
  assert.deepEqual([turn.compute.calls, turn.compute.inputTokens, turn.compute.cacheReadTokens, turn.compute.outputTokens, turn.compute.promptTokens], [1, 300, 100, 5, 400]);
});
