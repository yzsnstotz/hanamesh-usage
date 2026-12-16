import {constants} from 'node:fs';
import {open, readdir, realpath} from 'node:fs/promises';
import {basename, isAbsolute, join, relative, sep} from 'node:path';
import {computeKey, computeRouteId, knownSum, sumComputeUsage, tokenCount} from '../core/compute.js';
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

/** The documented no-op reply: PreToolUse requires `decision`, and "allow" delegates to the next hook or the
 * default policy; PostToolUse returns {} to leave the tool output unchanged (https://antigravity.google/docs/hooks/). */
export const antigravityHookReply = event => JSON.stringify(event === 'PreToolUse' ? {decision:'allow'} : {});

/** Local conversation stores of the App, CLI, IDE and ACP surfaces (ccusage adapters/antigravity/src/paths.rs). */
const conversationRoots = ['antigravity', 'antigravity-cli', 'antigravity-ide', 'antigravity-backup', 'antigravity-acp'];
const conversationFile = /^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.db$/i;
const maxDatabaseBytes = 512 * 1024 * 1024;

/** The raw conversation id is never stored; databases are found by keyed name, like a Codex rollout. A conversation
 * can exist in several roots (e.g. antigravity-backup); all are read and de-duplicated by identity, as ccusage does. */
async function conversationDatabases(home, sessionKey) {
  const base = await realpath(home), found = [];
  for (const name of conversationRoots) {
    const root = join(base, name, 'conversations');
    let items;
    try { items = await readdir(root, {withFileTypes:true}); } catch (error) { if (['ENOENT','ENOTDIR'].includes(error.code)) continue; throw error; }
    for (const item of items) {
      const id = item.isFile() && conversationFile.exec(item.name)?.[1].toLowerCase();
      if (!id || computeKey('antigravity', id) !== sessionKey) continue;
      const canonical = await realpath(join(root, item.name)), within = relative(base, canonical);
      if (isAbsolute(within) || within.startsWith('..' + sep) || basename(canonical) !== item.name) continue;
      const handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try { const entry = await handle.stat(); if (entry.isFile() && entry.size && entry.size <= maxDatabaseBytes) found.push(canonical); }
      finally { await handle.close(); }
    }
  }
  return found;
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
  // Identity keys follow ccusage ModelUsage::identity_keys: response #11, provider message #12, message #7.
  const identities = [[11,'response'],[12,'provider'],[7,'message']].map(([n, kind]) => { const v = lastText(f, n); return v && `${kind}:${v}`; }).filter(Boolean);
  return {
    modelId:lastVarint(f, 1), inputTokens:lastVarint(f, 2) ?? 0, outputTokens:Math.max(lastVarint(f, 3) ?? 0, visible + reasoning),
    cacheWriteTokens:lastVarint(f, 4) ?? 0, cacheReadTokens:lastVarint(f, 5) ?? 0, reasoningTokens:reasoning, identities,
  };
}
const counts = ['inputTokens','outputTokens','cacheWriteTokens','cacheReadTokens','reasoningTokens'];
const tokenBearing = usage => counts.some(key => usage[key] > 0);
// ccusage is_mirror_of: same counts and the retry's identities are a subset of the primary's (an empty set included).
const mirrors = (retry, primary) => retry.modelId === primary.modelId && counts.every(key => retry[key] === primary[key])
  && retry.identities.every(id => primary.identities.includes(id));
function withoutMirror(primary, retries) {
  const index = primary ? retries.findIndex(row => mirrors(row, primary)) : -1;
  if (index >= 0) retries.splice(index, 1);
  return [primary, ...retries].filter(Boolean);
}

function timestamp(bytes) {
  const f = fields(bytes), seconds = lastVarint(f, 1);
  return seconds > 0 ? seconds * 1000 + Math.floor(Math.min(lastVarint(f, 2) ?? 0, 999999999) / 1e6) : null;
}
function stepIndices(root) {
  const out = [];
  for (const item of root) if (item.number === 2) {
    if (item.value !== undefined) out.push(Number(item.value));
    else out.push(...packedVarints(item.bytes));
  }
  return out;
}
function packedVarints(bytes) {
  const out = []; let at = 0;
  while (at < bytes.length) { let value = 0, shift = 0, byte; do { if (at >= bytes.length) return out; byte = bytes[at++]; value += (byte & 0x7f) * 2 ** shift; shift += 7; } while (byte & 0x80); out.push(value); }
  return out;
}

/** GeneratorMetadata (gen_metadata.data): #1 ChatModel { #4 usage, #17 retries {#2 usage}, #9 generation {#4 time},
 * #19/#21 model, #3 enum }, root #2 step indices (ccusage parse_generator_metadata). */
function generation(bytes) {
  const root = fields(bytes), chat = firstBytes(root, 1);
  if (!chat) throw Error('AGENT_PROTO_INVALID');
  const f = fields(chat), primary = firstBytes(f, 4) ? modelUsage(firstBytes(f, 4)) : null;
  const retries = allBytes(f, 17).map(row => firstBytes(fields(row), 2)).filter(Boolean).map(modelUsage);
  const info = firstBytes(f, 9), time = info && firstBytes(fields(info), 4);
  return {model:lastText(f, 19) ?? lastText(f, 21) ?? antigravityEnumModel(lastVarint(f, 3)), time:time ? timestamp(time) : null,
    steps:stepIndices(root), usages:withoutMirror(primary, retries)};
}
/** CortexStepMetadata (steps.metadata): #9 usage, #28 retries {#2 usage}, #24 model info {#12/#8 name, #1 enum},
 * #8 or #1 time (ccusage parse_step_metadata). */
function stepMetadata(bytes) {
  const f = fields(bytes), primary = firstBytes(f, 9) ? modelUsage(firstBytes(f, 9)) : null;
  const retries = allBytes(f, 28).map(row => firstBytes(fields(row), 2)).filter(Boolean).map(modelUsage);
  const info = firstBytes(f, 24), model = info ? fields(info) : [];
  const time = firstBytes(f, 8) ?? firstBytes(f, 1);
  return {model:lastText(model, 12) ?? lastText(model, 8) ?? antigravityEnumModel(lastVarint(model, 1)), time:time ? timestamp(time) : null,
    usages:withoutMirror(primary, retries)};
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

function rowsOf(db, table, column) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) return [];
  return db.prepare(`SELECT idx, ${column} AS data FROM ${table} WHERE ${column} IS NOT NULL ORDER BY idx ASC`).iterate();
}

/** Usage events of every database of the conversation, merged by any shared identity (ccusage deduplicate_events). */
async function conversationUsage(home, sessionKey) {
  const {DatabaseSync} = await sqlite();
  const events = [];
  for (const path of await conversationDatabases(home, sessionKey)) {
    let db;
    try { db = new DatabaseSync(path, {readOnly:true}); } catch (error) { if (error?.code === 'ERR_SQLITE_ERROR') continue; throw error; }
    try {
      // ccusage parse_sqlite_file: steps are read only beside gen_metadata; an undecodable row is skipped alone.
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gen_metadata'").get()) continue;
      const decode = (table, column, parse) => { const out = []; for (const row of rowsOf(db, table, column)) { try { out.push({idx:row.idx, value:parse(row.data)}); } catch {} } return out; };
      const generations = decode('gen_metadata', 'data', generation), steps = decode('steps', 'metadata', stepMetadata);
      const stepRows = steps.map(({idx, value}) => ({value, fallback:[`step:${idx}`], model:value.model}));
      let current = null;
      const generationRows = generations.map(({idx, value}) => {
        current = value.model ?? antigravityEnumModel(value.usages[0]?.modelId) ?? current;
        return {value, fallback:value.steps.length ? value.steps.map(index => `step:${index}`) : [`gen:${idx}`], model:current};
      });
      const lastModel = generations.findLast(({value}) => value.model)?.value.model ?? null;
      // Undated usage takes the earliest time known for any of its identities (ccusage identity_timestamps).
      const known = new Map();
      for (const {value, fallback} of [...stepRows, ...generationRows]) if (value.time !== null)
        for (const id of [...fallback, ...value.usages.flatMap(usage => usage.identities)]) known.set(id, Math.min(known.get(id) ?? Infinity, value.time));
      const push = (rows, stepTable) => { for (const {value, fallback, model} of rows) value.usages.forEach((usage, index) => {
        if (!tokenBearing(usage)) return; // ccusage is_token_bearing
        const own = index === 0 ? fallback : []; // retries carry only their own identities (ccusage)
        const identities = usage.identities.length ? usage.identities : own;
        const time = value.time ?? [...identities, ...own].map(id => known.get(id)).find(time => time !== undefined) ?? null;
        if (time === null) return;
        // An identity-less retry is never merged; its call key is its row's fallback identity and retry position.
        const anonymous = identities.length ? null : `${fallback.join(',')}#r${index}`;
        events.push({usage, time, model:antigravityRoute(antigravityEnumModel(usage.modelId)) ?? antigravityRoute(stepTable ? model ?? lastModel : model), identities, anonymous});
      }); };
      push(stepRows, true); push(generationRows, false);
    } catch (error) {
      if (error?.code !== 'ERR_SQLITE_ERROR') throw error;
    } finally { db.close(); }
  }
  const merged = [], byIdentity = new Map(), byAnonymous = new Map();
  // Copies of one request keep one copy's counts as a whole, the one with the smaller prompt (orchestration 12-13):
  // a per-field maximum (ccusage merge_usage_event) can mix two copies and exceed either of them.
  const prompt = usage => usage.inputTokens + usage.cacheReadTokens;
  const adopt = (target, usage) => { if (prompt(usage) < prompt(target.usage)) target.usage = {...usage}; };
  for (const event of events) {
    // The same identity-less retry read from a backup copy of the conversation has the same row key: one call, not two.
    if (event.anonymous) {
      const same = byAnonymous.get(event.anonymous);
      if (same) { adopt(same, event.usage); continue; }
      const target = {usage:{...event.usage}, time:event.time, model:event.model, identities:new Set(), anonymous:event.anonymous};
      byAnonymous.set(event.anonymous, target); merged.push(target); continue;
    }
    const targets = [...new Set(event.identities.map(id => byIdentity.get(id)).filter(target => target !== undefined))];
    let target = targets[0];
    if (!target) { target = {usage:{...event.usage}, time:event.time, model:event.model, identities:new Set(), anonymous:null}; merged.push(target); }
    for (const other of [...targets.slice(1), event]) {
      adopt(target, other.usage);
      if (other.time !== null && (target.time === null || other.time < target.time)) target.time = other.time;
      target.model ??= other.model;
      for (const id of other.identities) target.identities.add(id);
      if (other !== event) merged.splice(merged.indexOf(other), 1);
    }
    for (const id of target.identities) byIdentity.set(id, target);
  }
  return merged;
}

/** A turn is one agent execution: the plugin calls after a known boundary (SessionStart or the previous Stop),
 * closed by the next Stop hook. A turn whose start is unknown is not reported, so earlier history is never added. */
export async function readAntigravityTurns(home, locator, wanted) {
  const groups = new Map();
  for (const [factId, row] of wanted) {
    const {startedAfter = null, stoppedAt = null} = row.transcript ?? {};
    if (!startedAfter || !stoppedAt || row.transcript.sessionKey !== locator.sessionKey) continue;
    const key = computeKey('antigravity', locator.sessionKey, startedAfter, stoppedAt);
    if (!groups.has(key)) groups.set(key, {turnKey:key, startedAfter, stoppedAt, facts:new Set()});
    groups.get(key).facts.add(factId);
  }
  if (!groups.size) return [];
  const events = await conversationUsage(home, locator.sessionKey);
  const turns = [];
  for (const turn of groups.values()) {
    const from = Date.parse(turn.startedAfter), to = Date.parse(turn.stoppedAt);
    const inside = events.filter(event => event.time !== null && event.time > from && event.time <= to);
    if (!inside.length) continue;
    const usages = inside.map(({usage, model}) => model && {...model, inputTokens:tokenCount(usage.inputTokens), outputTokens:tokenCount(usage.outputTokens),
      reasoningTokens:tokenCount(usage.reasoningTokens), cacheReadTokens:tokenCount(usage.cacheReadTokens),
      cacheWriteTokens:tokenCount(usage.cacheWriteTokens), cacheWrite5mTokens:null, cacheWrite1hTokens:null,
      // Antigravity #2 excludes cached input and #5 is the cached part (ccusage parser/proto.rs); Gemini's prompt length is
      // promptTokenCount, which "includes cachedContentTokenCount" (https://ai.google.dev/api/generate-content#UsageMetadata).
      promptTokens:knownSum(usage.inputTokens, usage.cacheReadTokens)});
    // An unpriced or mixed-model turn is not reported (Claude/Codex rule: never merge tariffs).
    const compute = usages.every(Boolean) ? sumComputeUsage(usages) : null;
    const callKeys = inside.map(event => computeKey('antigravity', locator.sessionKey, [...event.identities].sort()[0] ?? event.anonymous));
    if (compute) turns.push({turnKey:turn.turnKey, occurredAt:new Date(to).toISOString(), facts:turn.facts, callKeys, compute});
  }
  return turns;
}
