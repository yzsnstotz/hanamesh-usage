import {constants} from 'node:fs';
import {open, realpath, readdir} from 'node:fs/promises';
import {basename, dirname, isAbsolute, join, relative, sep} from 'node:path';
import {computeKey, computeRouteId, computeTokenTotal, sumComputeUsage, tokenCount, knownSum} from '../core/compute.js';
import {readAntigravityTurns} from './antigravity.mjs';

/** One id per skill, turn and plugin, so a named skill and a later read of the same skill are one use. */
export const skillFactId = (channel, turnKey, owner, feature) => computeKey('skill', channel, turnKey, owner, feature);

const sessionPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const codexFilename = /^rollout-.+-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.jsonl$/i;
const maxLineBytes = 16 * 1024 * 1024;
const maxFileBytes = 128 * 1024 * 1024;

export function transcriptLocator(payload, channel) {
  if (typeof payload.session_id !== 'string' || !sessionPattern.test(payload.session_id)) return null;
  const path = payload.transcript_path;
  const session = payload.session_id.toLowerCase();
  const sessionKey = computeKey(channel, session);
  if (channel === 'antigravity') return { sessionKey, path:null };
  if (channel === 'claude') {
    return typeof path === 'string' && isAbsolute(path) && basename(path).toLowerCase() === session + '.jsonl'
      ? { sessionKey, path } : null;
  }
  if (typeof payload.turn_id !== 'string' || !sessionPattern.test(payload.turn_id)) return null;
  const turnKey = computeKey(channel, sessionKey, payload.turn_id);
  if (path == null || path === '') return { sessionKey, turnKey, path: null };
  return typeof path === 'string' && isAbsolute(path) && codexFilename.exec(basename(path))?.[1].toLowerCase() === session
    ? { sessionKey, turnKey, path } : null;
}

/** SessionStart names the journal before any turn exists. */
export function sessionLocator(payload, channel) {
  if (channel !== 'claude' && channel !== 'codex') return null;
  const {session_id:id, transcript_path:path} = payload;
  if (typeof id !== 'string' || !sessionPattern.test(id) || typeof path !== 'string' || !isAbsolute(path)) return null;
  const session = id.toLowerCase(), name = basename(path);
  return (channel === 'claude' ? name.slice(0, -6).toLowerCase() : codexFilename.exec(name)?.[1].toLowerCase()) === session
    ? {sessionKey:computeKey(channel, session), path} : null;
}

async function locateRollout(root, sessionKey, depth = 0) {
  const matches = [];
  for (const item of await readdir(root, {withFileTypes:true})) {
    if (depth < 3 && item.isDirectory() && /^\d{2,4}$/.test(item.name)) {
      matches.push(...await locateRollout(join(root, item.name), sessionKey, depth + 1));
    }
    const session = item.isFile() && codexFilename.exec(item.name)?.[1].toLowerCase();
    if (session && computeKey('codex', session) === sessionKey) matches.push(join(root, item.name));
  }
  return matches;
}

export async function transcriptFile(home, channel, locator) {
  const folder = channel === 'claude' ? 'projects' : 'sessions';
  const root = join(await realpath(home),folder);
  if (await realpath(root) !== root) return null;
  let path = locator.path;
  if (path === null && channel === 'codex') {
    const matches = await locateRollout(root, locator.sessionKey);
    if (matches.length !== 1) return null;
    [path] = matches;
  }
  if (typeof path !== 'string' || !isAbsolute(path)) return null;
  const name = basename(path);
  const session = channel === 'claude' ? name.slice(0, -6).toLowerCase() : codexFilename.exec(name)?.[1].toLowerCase();
  if (!session || !sessionPattern.test(session) || computeKey(channel, session) !== locator.sessionKey) return null;
  const canonical = await realpath(path);
  const within = relative(root, canonical);
  if (isAbsolute(within) || within.startsWith('..' + sep) || within === '..'
    || basename(canonical) !== name || (channel === 'claude' && dirname(within).includes(sep))) return null;
  return canonical;
}

/** A fixed-size snapshot; incomplete trailing lines can be read in the next sender round. */
export async function* journalLines(file) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const entry = await handle.stat();
    if (!entry.isFile() || !entry.size) return;
    if (entry.size > maxFileBytes) throw Error('AGENT_TRANSCRIPT_TOO_LARGE');
    let pending = Buffer.alloc(0);
    for await (const chunk of handle.createReadStream({end:entry.size - 1, autoClose:false})) {
      const bytes = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let start = 0;
      for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
        if (end - start > maxLineBytes) throw Error('AGENT_TRANSCRIPT_LINE_TOO_LONG');
        const line = bytes.toString('utf8', start, end);
        if (line.trim()) yield JSON.parse(line);
        start = end + 1;
      }
      pending = bytes.subarray(start);
      if (pending.length > maxLineBytes) throw Error('AGENT_TRANSCRIPT_LINE_TOO_LONG');
    }
  } finally {
    await handle.close();
  }
}

function claudeCall(message) {
  const usage = message.usage;
  if (!usage || !computeRouteId(message.model, 128)) return null;
  const cacheWriteTokens = tokenCount(usage.cache_creation_input_tokens);
  const minutes = tokenCount(usage.cache_creation?.ephemeral_5m_input_tokens);
  const hours = tokenCount(usage.cache_creation?.ephemeral_1h_input_tokens);
  const splitKnown = cacheWriteTokens !== null && minutes !== null && hours !== null && minutes + hours === cacheWriteTokens;
  return {
    provider:'anthropic', model:message.model, inputTokens:tokenCount(usage.input_tokens),
    outputTokens:tokenCount(usage.output_tokens), cacheWriteTokens, cacheReadTokens:tokenCount(usage.cache_read_input_tokens),
    cacheWrite5mTokens:splitKnown ? minutes : null, cacheWrite1hTokens:splitKnown ? hours : null, reasoningTokens:null,
    // Anthropic: "A request's prompt length counts all of its input tokens, including cache reads and cache writes"
    // = input_tokens + cache_read_input_tokens + cache_creation_input_tokens
    // (https://docs.claude.com/en/docs/build-with-claude/prompt-caching#tracking-cache-performance).
    promptTokens:knownSum(usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens),
  };
}

async function readClaude(lines, sessionKey, wanted, stoppedAt) {
  const turns = [], seen = new Set();
  let turn = null;
  function close() {
    if (!turn || !turn.calls.size) return;
    const callKeys = [...turn.calls.keys()];
    const repeated = callKeys.some(key => seen.has(key));
    for (const key of callKeys) seen.add(key);
    if (repeated || !turn.facts.size || !turn.answerAt) return;
    const compute = sumComputeUsage([...turn.calls.values()]);
    if (compute) turns.push({ turnKey:turn.key, occurredAt:turn.answerAt, facts:turn.facts, callKeys, compute });
  }
  for await (const entry of lines) {
    if (entry?.isSidechain || typeof entry?.sessionId !== 'string'
      || computeKey('claude', entry.sessionId.toLowerCase()) !== sessionKey) continue;
    const {type, message} = entry;
    const blocks = Array.isArray(message?.content) ? message.content : [];
    if (type === 'user' && entry.isMeta !== true && !Object.hasOwn(entry, 'toolUseResult')
      && !entry.sourceToolAssistantUUID && !blocks.some(block => block?.type === 'tool_result')) {
      close();
      turn = typeof entry.uuid === 'string' && entry.uuid.length > 0
        ? { key:computeKey('claude', sessionKey, entry.uuid), calls:new Map(), facts:new Set(), answerAt:null } : null;
    }
    if (!turn || type !== 'assistant' || !message) continue;
    let tool = false;
    for (const block of blocks) {
      if (block?.type !== 'tool_use') continue;
      tool = true;
      if (typeof block.id !== 'string') continue;
      const id = computeKey('claude', entry.sessionId, block.id);
      if (wanted.has(id)) turn.facts.add(id);
    }
    // The tool edge cancels the previous answer candidate. Only a subsequent
    // assistant record can finalize the plugin-bearing reply.
    if (typeof entry.attributionSkill === 'string') {
      const id = skillFactId('claude', turn.key, entry.attributionSkill, `skill:${entry.attributionSkill.split(':')[1]}`);
      if (wanted.has(id)) turn.facts.add(id);
    }
    if (tool) turn.answerAt = null;
    if (typeof message.id !== 'string' || !message.id || typeof entry.requestId !== 'string' || !entry.requestId) continue;
    const call = claudeCall(message);
    if (!call || call.inputTokens === null || call.outputTokens === null) continue;
    const key = computeKey(message.id, entry.requestId);
    const previous = turn.calls.get(key);
    const richer = previous && (computeTokenTotal(previous) ?? previous.inputTokens + previous.outputTokens)
      > (computeTokenTotal(call) ?? call.inputTokens + call.outputTokens);
    if (!richer) turn.calls.set(key, call);
    if (!tool && typeof entry.timestamp === 'string' && Number.isFinite(Date.parse(entry.timestamp))) {
      turn.answerAt = new Date(entry.timestamp).toISOString();
    }
  }
  if (turn?.answerAt && stoppedAt && turn.answerAt <= stoppedAt
    && [...turn.facts].every(id => wanted.get(id).occurredAt <= turn.answerAt)) close();
  return turns;
}

function codexCall(usage, provider, model) {
  const input = tokenCount(usage?.input_tokens);
  const cached = tokenCount(usage?.cached_input_tokens);
  const outputTokens = tokenCount(usage?.output_tokens);
  const reasoning = tokenCount(usage?.reasoning_output_tokens);
  const written = tokenCount(usage?.cache_write_input_tokens), plain = input - cached - (written ?? 0);
  if (input === null || cached === null || plain < 0 || outputTokens === null) return null;
  return {
    provider, model, inputTokens:plain, cacheReadTokens:cached, outputTokens,
    reasoningTokens:reasoning !== null && reasoning <= outputTokens ? reasoning : null,
    cacheWriteTokens:written, cacheWrite5mTokens:null, cacheWrite1hTokens:null,
    totalTokens:tokenCount(usage.total_tokens),
    // OpenAI: input_tokens already includes the cached and the cache-write tokens, so the prompt length is input_tokens itself
    // (https://platform.openai.com/docs/guides/prompt-caching#requirements).
    promptTokens:input,
  };
}

async function readCodex(lines, sessionKey, wanted) {
  const turns = [];
  let provider = null, turn = null, previousTotal = -1;
  for await (const entry of lines) {
    const data = entry?.payload;
    if (!data) continue;
    if (entry.type === 'session_meta') {
      if (typeof data.id !== 'string' || computeKey('codex', data.id.toLowerCase()) !== sessionKey) return [];
      provider = data.model_provider;
    } else if (entry.type === 'turn_context') {
      if (typeof data.turn_id !== 'string') continue;
      const key = computeKey('codex', sessionKey, data.turn_id);
      if (turn?.key === key) {
        if (turn.model !== data.model) turn.invalid = true;
      } else {
        turn = { key, model:data.model, calls:[], invalid:false };
      }
    } else if (entry.type === 'event_msg' && data.type === 'token_count') {
      const info = data.info;
      const total = tokenCount(info?.total_token_usage?.total_tokens);
      if (total === null || total === previousTotal) continue; // null: rate-limit-only; equal: repeated snapshot
      if (turn) {
        const call = codexCall(info.last_token_usage, provider, turn.model);
        if (call && total > previousTotal) turn.calls.push(call);
        else turn.invalid = true;
      }
      previousTotal = total;
    } else if (entry.type === 'event_msg' && ['task_complete','turn_complete','turn_aborted'].includes(data.type)) {
      if (!turn || typeof data.turn_id !== 'string' || turn.key !== computeKey('codex', sessionKey, data.turn_id)) continue;
      if (!turn.invalid && wanted.has(turn.key) && typeof entry.timestamp === 'string' && Number.isFinite(Date.parse(entry.timestamp))) {
        const compute = sumComputeUsage(turn.calls);
        if (compute) turns.push({ turnKey:turn.key, occurredAt:new Date(entry.timestamp).toISOString(), compute });
      }
      turn = null;
    }
  }
  return turns;
}

export const unreadableJournal = error => error instanceof SyntaxError
  || ['ENOENT','ENOTDIR','EACCES','EPERM','ELOOP','AGENT_TRANSCRIPT_LINE_TOO_LONG','AGENT_TRANSCRIPT_TOO_LARGE'].includes(error?.code ?? error?.message);

/** Reads the native journal only inside its channel's home, and returns an allowlisted projection. */
export async function readComputeTurns(home, channel, locator, wanted, stoppedAt) {
  try {
    if (channel === 'antigravity') return await readAntigravityTurns(home, locator, wanted);
    const path = await transcriptFile(home, channel, locator);
    if (!path) return [];
    const lines = journalLines(path);
    return await (channel === 'claude' ? readClaude(lines, locator.sessionKey, wanted, stoppedAt) : readCodex(lines, locator.sessionKey, wanted));
  } catch (error) {
    if (unreadableJournal(error)) return [];
    throw Error('AGENT_TRANSCRIPT_READ_FAILED');
  }
}
