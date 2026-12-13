import {constants} from 'node:fs';
import {open, readdir, realpath} from 'node:fs/promises';
import {basename, isAbsolute, join, relative, sep} from 'node:path';
import {computeKey, computeRouteId, sumComputeUsage, tokenCount} from '../core/compute.js';
import {sqlite} from './sqlite.mjs';

/** Antigravity hook stdin (https://antigravity.google/docs/hooks/): camelCase fields, one toolCall per tool event.
 * Projected onto the agent's native-hook field names; arguments stay in memory and are never persisted. */
export function antigravityHookPayload(payload) {
  const call = payload?.toolCall;
  const tool = call && typeof call === 'object' ? call : null;
  const failed = payload?.error != null && payload.error !== '';
  return {
    hook_event_name:payload?.hookEventName,
    session_id:payload?.conversationId,
    ...(tool ? {tool_call_id:tool.id, tool_name:tool.name, tool_input:tool.args && typeof tool.args === 'object' ? tool.args : {}} : {}),
    ...(payload?.hookEventName === 'PostToolUse' ? {tool_response:{failed, completed:failed || payload.result !== undefined}} : {}),
  };
}

/** Local conversation stores of the App, CLI, IDE and ACP surfaces (ccusage adapters/antigravity/src/paths.rs). */
const conversationRoots = ['antigravity', 'antigravity-cli', 'antigravity-ide', 'antigravity-backup', 'antigravity-acp'];
const conversationFile = /^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.db$/i;
const maxDatabaseBytes = 512 * 1024 * 1024;

/** The raw conversation id is never stored; the database is found by its keyed name, like a Codex rollout. */
async function conversationDatabase(home, sessionKey) {
  const base = await realpath(home), matches = [];
  for (const name of conversationRoots) {
    const root = join(base, name, 'conversations');
    let items;
    try { items = await readdir(root, {withFileTypes:true}); } catch (error) { if (['ENOENT','ENOTDIR'].includes(error.code)) continue; throw error; }
    for (const item of items) {
      const id = item.isFile() && conversationFile.exec(item.name)?.[1].toLowerCase();
      if (id && computeKey('antigravity', id) === sessionKey) matches.push(join(root, item.name));
    }
  }
  if (matches.length !== 1) return null;
  const canonical = await realpath(matches[0]), within = relative(base, canonical);
  if (isAbsolute(within) || within.startsWith('..' + sep) || basename(canonical) !== basename(matches[0])) return null;
  const handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try { const entry = await handle.stat(); if (!entry.isFile() || !entry.size || entry.size > maxDatabaseBytes) return null; }
  finally { await handle.close(); }
  return canonical;
}

// Unlabeled protobuf; field numbers follow ccusage adapters/antigravity/src/parser/proto.rs (MIT, ad7c3f7).
function fields(bytes) {
  const out = [];
  let at = 0;
  const varint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (at >= bytes.length) throw Error('AGENT_PROTO_TRUNCATED');
      const byte = bytes[at++];
      value |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) return value;
    }
    throw Error('AGENT_PROTO_INVALID');
  };
  while (at < bytes.length) {
    const tag = varint(), number = Number(tag >> 3n), wire = Number(tag & 7n);
    if (!number) throw Error('AGENT_PROTO_INVALID');
    if (wire === 0) out.push({number, value:varint()});
    else if (wire === 2) {
      const length = Number(varint());
      if (at + length > bytes.length) throw Error('AGENT_PROTO_TRUNCATED');
      out.push({number, bytes:bytes.subarray(at, at + length)}); at += length;
    } else if (wire === 1 || wire === 5) { at += wire === 1 ? 8 : 4; if (at > bytes.length) throw Error('AGENT_PROTO_TRUNCATED'); }
    else throw Error('AGENT_PROTO_INVALID');
  }
  return out;
}
const lastVarint = (list, number) => { const row = list.findLast(item => item.number === number && item.value !== undefined); return row && row.value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(row.value) : null; };
const firstBytes = (list, number) => list.find(item => item.number === number && item.bytes)?.bytes ?? null;
const allBytes = (list, number) => list.filter(item => item.number === number && item.bytes).map(item => item.bytes);
const lastText = (list, number) => { const row = list.findLast(item => item.number === number && item.bytes); const text = row ? Buffer.from(row.bytes).toString('utf8').trim() : ''; return text || null; };

function modelUsage(bytes) {
  const f = fields(bytes);
  const reasoning = lastVarint(f, 9) ?? 0, visible = lastVarint(f, 10) ?? 0;
  return {
    modelId:lastVarint(f, 1), inputTokens:lastVarint(f, 2) ?? 0, outputTokens:Math.max(lastVarint(f, 3) ?? 0, visible + reasoning),
    cacheWriteTokens:lastVarint(f, 4) ?? 0, cacheReadTokens:lastVarint(f, 5) ?? 0, reasoningTokens:reasoning,
    responseId:lastText(f, 11) ?? lastText(f, 12) ?? lastText(f, 7),
  };
}
const sameCounts = (a, b) => ['modelId','inputTokens','outputTokens','cacheWriteTokens','cacheReadTokens','reasoningTokens'].every(key => a[key] === b[key]);

function timestamp(bytes) {
  const f = fields(bytes), seconds = lastVarint(f, 1);
  return seconds > 0 ? seconds * 1000 + Math.floor(Math.min(lastVarint(f, 2) ?? 0, 999999999) / 1e6) : null;
}

/** GeneratorMetadata: #1 ChatModel { #4 usage, #17 retries {#2 usage}, #9 generation {#4 time}, #19/#21 model }. */
function generation(bytes) {
  const chat = firstBytes(fields(bytes), 1);
  if (!chat) throw Error('AGENT_PROTO_INVALID');
  const f = fields(chat), primary = firstBytes(f, 4) ? modelUsage(firstBytes(f, 4)) : null;
  const retries = allBytes(f, 17).map(row => firstBytes(fields(row), 2)).filter(Boolean).map(modelUsage);
  // Antigravity repeats the primary attempt once in its retry list (ccusage #2027).
  const mirror = primary ? retries.findIndex(row => sameCounts(row, primary) && row.responseId === primary.responseId) : -1;
  if (mirror >= 0) retries.splice(mirror, 1);
  const info = firstBytes(f, 9), time = info && firstBytes(fields(info), 4);
  return {model:lastText(f, 19) ?? lastText(f, 21) ?? antigravityEnumModel(lastVarint(f, 3)), time:time ? timestamp(time) : null, usages:[primary, ...retries].filter(Boolean)};
}

// Display names, internal ids and placeholders map to LiteLLM base ids (ccusage parser/model.rs, MIT, ad7c3f7).
// Effort suffixes price as their base model. Unknown names are not priced rather than guessed.
const aliases = new Map(Object.entries({
  'gemini-pro-default':'gemini-3.1-pro-preview', 'gemini-pro-agent':'gemini-3.1-pro-preview',
  'gemini-3.1-pro-high':'gemini-3.1-pro-preview', 'gemini-3.1-pro-low':'gemini-3.1-pro-preview', 'gemini-3.1-pro':'gemini-3.1-pro-preview',
  'gemini-3-flash-agent':'gemini-3.5-flash', 'gemini-3-flash-agent-a':'gemini-3.5-flash', 'gemini-3-flash-agent-b':'gemini-3.5-flash',
  'gemini-3-flash-a':'gemini-3.5-flash', 'gemini-3-flash-b':'gemini-3.5-flash', 'gemini-3-flash-c':'gemini-3-flash-preview', 'gemini-3-flash':'gemini-3-flash-preview',
  model_placeholder_m318:'gemini-3.8-flash', model_placeholder_m319:'gemini-3.8-flash', model_placeholder_m320:'gemini-3.8-flash',
  model_placeholder_m298:'gemini-3.7-flash', model_placeholder_m299:'gemini-3.7-flash', model_placeholder_m300:'gemini-3.7-flash',
  model_placeholder_m71:'gemini-3.6-flash', model_placeholder_m72:'gemini-3.6-flash', model_placeholder_m73:'gemini-3.6-flash',
  model_placeholder_m417:'gemini-4-argon', model_placeholder_m418:'gemini-4-argon', model_placeholder_m419:'gemini-4-argon',
  model_placeholder_m50:'gemini-3.1-flash-lite', model_placeholder_m36:'gemini-3.1-pro-preview', model_placeholder_m37:'gemini-3.1-pro-preview',
  model_placeholder_m16:'gemini-3.1-pro-preview', model_placeholder_m18:'gemini-3-flash-preview', model_placeholder_m84:'gemini-3-flash-preview',
  model_placeholder_m47:'gemini-3-flash-preview', model_placeholder_m132:'gemini-3.5-flash', model_placeholder_m133:'gemini-3.5-flash',
  model_placeholder_m187:'gemini-3.5-flash', model_placeholder_m20:'gemini-3.5-flash',
  model_placeholder_m402:'claude-opus-5-5', model_placeholder_m26:'claude-opus-4-6', model_placeholder_m35:'claude-sonnet-4-6',
}));
// Numeric model enums (ccusage model_name_from_id): >=1000 are placeholders, a few legacy ids are named.
const enums = new Map([[246,'gemini-2.5-pro'],[312,'gemini-2.5-flash'],[313,'gemini-2.5-flash'],[329,'gemini-2.5-flash'],[330,'gemini-2.5-flash-lite']]);
export const antigravityEnumModel = id => Number.isSafeInteger(id) && id > 0 ? (id >= 1000 ? `model_placeholder_m${id - 1000}` : enums.get(id) ?? null) : null;
const efforts = /-(?:high|medium|low|extra-low|tiered|thinking)$/;
export function antigravityRoute(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let model = raw.trim().toLowerCase().replace(/\s*\(([a-z -]+)\)$/, '-$1').replace(/\s+/g, '-');
  model = aliases.get(model) ?? model;
  while (efforts.test(model)) model = model.replace(efforts, '');
  model = aliases.get(model) ?? model;
  const provider = model.startsWith('gemini-') ? 'gemini' : model.startsWith('claude-') ? 'anthropic' : null;
  return provider && computeRouteId(model, 128) ? {provider, model} : null;
}

/** A turn is one agent execution: the plugin calls after the previous Stop, closed by the next Stop hook.
 * Every model generation of the conversation inside that window is the turn's compute. */
export async function readAntigravityTurns(home, locator, wanted) {
  const path = await conversationDatabase(home, locator.sessionKey);
  if (!path) return [];
  const {DatabaseSync} = await sqlite();
  const db = new DatabaseSync(path, {readOnly:true});
  let rows;
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gen_metadata'").get();
    if (!table) return [];
    rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
  } finally { db.close(); }
  const calls = new Map();
  let current = null;
  for (const row of rows) {
    const value = generation(row.data);
    if (value.model) current = value.model;
    if (value.time === null) continue;
    value.usages.forEach((usage, index) => {
      const key = usage.responseId ? computeKey('antigravity', locator.sessionKey, usage.responseId) : computeKey('antigravity', locator.sessionKey, row.idx, index);
      const previous = calls.get(key);
      if (!previous || usage.inputTokens + usage.outputTokens > previous.usage.inputTokens + previous.usage.outputTokens) calls.set(key, {usage, time:value.time, model:value.model ?? current});
    });
  }
  const groups = new Map();
  for (const [factId, row] of wanted) {
    const {startedAfter = null, stoppedAt = null} = row.transcript ?? {};
    if (!stoppedAt || row.transcript.sessionKey !== locator.sessionKey) continue;
    const key = computeKey('antigravity', locator.sessionKey, startedAfter ?? '', stoppedAt);
    if (!groups.has(key)) groups.set(key, {turnKey:key, startedAfter, stoppedAt, facts:new Set()});
    groups.get(key).facts.add(factId);
  }
  const turns = [];
  for (const turn of groups.values()) {
    const from = turn.startedAfter ? Date.parse(turn.startedAfter) : -Infinity, to = Date.parse(turn.stoppedAt);
    const inside = [...calls].filter(([, call]) => call.time > from && call.time <= to);
    if (!inside.length) continue;
    const usages = inside.map(([, call]) => {
      const route = antigravityRoute(antigravityEnumModel(call.usage.modelId)) ?? antigravityRoute(call.model);
      return route && {...route, inputTokens:tokenCount(call.usage.inputTokens), outputTokens:tokenCount(call.usage.outputTokens),
        reasoningTokens:tokenCount(call.usage.reasoningTokens), cacheReadTokens:tokenCount(call.usage.cacheReadTokens),
        cacheWriteTokens:tokenCount(call.usage.cacheWriteTokens), cacheWrite5mTokens:null, cacheWrite1hTokens:null};
    });
    // An unpriced or mixed-model turn is not reported (Claude/Codex rule: never merge tariffs).
    const compute = usages.every(Boolean) ? sumComputeUsage(usages) : null;
    if (compute) turns.push({turnKey:turn.turnKey, occurredAt:new Date(to).toISOString(), facts:turn.facts, callKeys:inside.map(([key]) => key), compute});
  }
  return turns;
}
