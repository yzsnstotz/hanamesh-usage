import {readdir, realpath, rm, stat, mkdir} from 'node:fs/promises';
import {isAbsolute, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {computeKey} from '../core/compute.js';
import {hostContext} from './runtime.mjs';
import {installedPlugins} from './inventory.mjs';
import {atomicJSON, readJSON} from './store.mjs';
import {journalLines, sessionLocator, skillFactId, transcriptFile, unreadableJournal} from './transcript.mjs';

const sessionDir = r => join(r.agentHome, 'skill-sessions');
export async function rememberSession(r, payload, channel) {
  const locator = sessionLocator(payload, channel);
  if (!locator) return;
  await mkdir(sessionDir(r), {recursive:true, mode:0o700});
  const path = join(sessionDir(r), locator.sessionKey + '.json');
  if (!await readJSON(path, null)) await atomicJSON(path, {channel, locator, at:new Date().toISOString(), seen:null, unreadable:false});
}

/** Maps a path in the journal to an installed plugin's SKILL.md. Links and copies elsewhere do not match. */
async function skillPaths(installed) {
  const paths = new Map();
  for (const plugin of installed) {
    let root;
    try { root = await realpath(plugin.root); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const skill of plugin.skills) {
      const file = join(root, 'skills', skill, 'SKILL.md');
      try { if (await realpath(file) !== file) continue; } catch (error) { if (['ENOENT','ENOTDIR','ELOOP'].includes(error.code)) continue; throw error; }
      const value = {plugin, feature:`skill:${skill}`};
      for (const path of new Set([file, resolve(plugin.root, 'skills', skill, 'SKILL.md')])) paths.set(path, paths.has(path) ? null : value);
    }
  }
  return paths;
}

/** Codex writes a selected skill's text into the conversation itself and labels its source; pasted text is labelled `user`. */
function namedSkillPath(data) {
  const meta = data.internal_chat_message_metadata_passthrough;
  const index = meta?.content_item_kinds?.indexOf('skills.selected_skill_instructions') ?? -1;
  if (index < 0 || meta.content_item_metadata?.[index]?.provenance?.type !== 'skills') return null;
  return /^<skill>\n<name>[^\n]*<\/name>\n<path>([^\n]+)<\/path>\n/.exec(data.content?.[index]?.text ?? '')?.[1] ?? null;
}

// The user's own shell commands carry another source (Codex app-server protocol, CommandExecutionSource).
const modelSources = new Set(['agent', 'unified_exec_startup']);
/** The file one successful, single read command opened. undefined: the record has a shape this version does not know. */
function readSkillPath(item) {
  if (typeof item.status !== 'string' || typeof item.source !== 'string' || !Array.isArray(item.parsed_cmd) || typeof item.cwd !== 'string') return undefined;
  if (!modelSources.has(item.source) || item.status !== 'completed' || item.exit_code !== 0 || item.parsed_cmd.length !== 1) return null;
  const [{type, path}] = item.parsed_cmd;
  if (type !== 'read') return null;
  if (typeof path !== 'string') return undefined;
  return isAbsolute(path) ? path : resolve(item.cwd.startsWith('file:') ? fileURLToPath(item.cwd) : item.cwd, path);
}

export async function codexSkills(lines, {sessionKey, since, paths}) {
  const used = [];
  const calls = new Set();
  let turn = null, commands = false, records = false, unreadable = false;
  const add = path => {
    const found = path && paths.get(resolve(path));
    if (found && !turn.skills.has(found)) turn.skills.set(found, false);
  };
  for await (const entry of lines) {
    const data = entry?.payload;
    if (!data) continue;
    if (entry.type === 'session_meta') {
      if (typeof data.id !== 'string' || computeKey('codex', data.id.toLowerCase()) !== sessionKey) return {used:[], unreadable:false};
    } else if (entry.type === 'turn_context' && typeof data.turn_id === 'string') {
      const key = computeKey('codex', sessionKey, data.turn_id);
      if (turn?.key !== key) turn = {key, id:data.turn_id, current:Date.parse(entry.timestamp) >= Date.parse(since), failed:false, skills:new Map()};
    } else if (!turn?.current) continue;
    else if (entry.type === 'response_item') {
      const call = ['function_call','custom_tool_call'].includes(data.type);
      if (data.type === 'function_call' && data.name === 'exec_command') calls.add(data.call_id);
      // A refused command never started; older Codex versions write no command record for it.
      if (data.type === 'function_call_output' && calls.has(data.call_id) && !String(data.output).startsWith('exec_command failed')) commands = true;
      if (call || (data.type === 'message' && data.role === 'assistant' && data.content?.some(block => block?.type === 'output_text' && block.text)))
        for (const skill of turn.skills.keys()) turn.skills.set(skill, true);
      if (data.type === 'message' && data.role === 'user') add(namedSkillPath(data));
    } else if (entry.type === 'event_msg' && data.type === 'item_completed' && data.turn_id === turn.id && data.item?.type === 'CommandExecution') {
      records = true;
      const path = readSkillPath(data.item);
      if (path === undefined) unreadable = true; else add(path);
    } else if (entry.type === 'event_msg' && data.type === 'error') turn.failed = true;
    else if (entry.type === 'event_msg' && ['task_complete','turn_complete','turn_aborted'].includes(data.type) && data.turn_id === turn.id) {
      if (data.type !== 'turn_aborted' && !turn.failed) for (const [{plugin, feature}, produced] of turn.skills)
        if (produced) used.push({plugin, feature, turnKey:turn.key, occurredAt:new Date(entry.timestamp).toISOString()});
      turn = null;
    }
  }
  return {used, unreadable:unreadable || (commands && !records)};
}

const commandName = /^<command-name>\/([^<\n]+)<\/command-name>$/m;
/** Claude Code runs a typed /plugin:skill without a Skill call, and marks the replies it produced (attributionSkill). */
export async function claudeSkills(lines, {sessionKey, since, installed}) {
  const used = [], owners = new Map();
  for (const plugin of installed) for (const skill of plugin.skills) {
    const name = `${plugin.pluginName}:${skill}`;
    owners.set(name, owners.has(name) ? null : {plugin, feature:`skill:${skill}`});
  }
  let unreadable = false, turn = null;
  const close = () => {
    if (turn?.doneAt && turn.marked) used.push({...turn.owner, name:turn.name, turnKey:turn.key, occurredAt:turn.doneAt});
    else if (turn?.doneAt && turn.expanded) unreadable = true; // The skill text went in but the reply carries no mark.
    turn = null;
  };
  for await (const entry of lines) {
    if (entry?.isSidechain || typeof entry?.sessionId !== 'string' || computeKey('claude', entry.sessionId.toLowerCase()) !== sessionKey) continue;
    const {type, message} = entry, blocks = Array.isArray(message?.content) ? message.content : [];
    if (type === 'user' && entry.isMeta !== true && !Object.hasOwn(entry, 'toolUseResult') && !blocks.some(block => block?.type === 'tool_result')) {
      close();
      const name = typeof message?.content === 'string' ? commandName.exec(message.content)?.[1] : null, owner = name && owners.get(name);
      if (owner && typeof entry.uuid === 'string' && Date.parse(entry.timestamp) >= Date.parse(since))
        turn = {owner, name, key:computeKey('claude', sessionKey, entry.uuid), expanded:false, marked:false, doneAt:null};
    } else if (turn && type === 'user' && entry.isMeta === true) turn.expanded = true;
    if (!turn || type !== 'assistant' || !message) continue;
    // The Skill call has its own hook record; the typed command and that call are one use.
    if (blocks.some(block => block?.type === 'tool_use' && block.name === 'Skill' && block.input?.skill === turn.name)) { turn = null; continue; }
    if (entry.isApiErrorMessage) { turn = null; continue; }
    if (entry.attributionSkill === turn.name && entry.attributionPlugin === turn.owner.plugin.pluginName) turn.marked = true;
    turn.doneAt = message.stop_reason === 'end_turn' && Number.isFinite(Date.parse(entry.timestamp)) ? new Date(entry.timestamp).toISOString() : null;
  }
  close();
  return {used, unreadable};
}

/** Runs only after the website consent, before the pending uploads are chosen. Keeps plugin, feature, time and turn keys; no journal text. */
export async function collectSkillUse(r, agreedAt) {
  let names;
  try { names = await readdir(sessionDir(r)); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const inventories = new Map();
  for (const name of names.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).sort()) {
    const file = join(sessionDir(r), name), session = await readJSON(file, null);
    if (!session) continue;
    // Turns before the consent, or before this version first saw the session, are never counted.
    const {channel, locator} = session, since = session.at > agreedAt ? session.at : agreedAt, home = channel === r.host.channel ? r.host.home : hostContext({...r.env, HANAMESH_AGENT_CHANNEL:channel}).home;
    let found, seen;
    try {
      const path = await transcriptFile(home, channel, locator);
      if (!path) continue;
      const {size, mtimeMs} = await stat(path);
      seen = `${size}:${mtimeMs}`;
      if (seen === session.seen) continue;
      if (!inventories.has(channel)) {
        const installed = await installedPlugins(channel, home, {remote:{env:r.env, timeoutMs:r.config.requestTimeoutMs}});
        inventories.set(channel, {installed, paths:await skillPaths(installed)});
      }
      const input = {sessionKey:locator.sessionKey, since, ...inventories.get(channel)};
      found = await (channel === 'claude' ? claudeSkills : codexSkills)(journalLines(path), input);
    } catch (error) {
      if (!unreadableJournal(error)) throw error;
      found = {used:[], unreadable:!['ENOENT','ENOTDIR'].includes(error?.code)};
    }
    for (const {plugin, feature, name:owner, turnKey, occurredAt} of found.used) {
      const same = (await r.store.rows()).some(row => row.channel === channel && row.transcript?.turnKey === turnKey && row.success === true
        && row.feature === feature && (plugin.remote ? row.remote?.remotePluginId === plugin.remote.remotePluginId : row.pluginId === plugin.pluginId));
      if (same) continue; // The tool hook already confirmed this turn's use.
      const factId = skillFactId(channel, turnKey, owner ?? plugin.remote?.remotePluginId ?? plugin.pluginId, feature);
      const row = {factId, channel, occurredAt, disposition:'attributed', pluginId:plugin.pluginId, feature, success:true, ...(plugin.remote ? {remote:plugin.remote} : {})};
      await r.store.observe({factId, channel, occurredAt}, row, true, {transcript:{...locator, turnKey, ...(channel === 'claude' ? {stoppedAt:occurredAt} : {})}});
    }
    await atomicJSON(file, {...session, seen:seen ?? null, unreadable:found.unreadable});
  }
}

export async function skillLogStatus(r) {
  let names;
  try { names = await readdir(sessionDir(r)); } catch (error) { if (error.code !== 'ENOENT') throw error; names = []; }
  const rows = await Promise.all(names.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => readJSON(join(sessionDir(r), name), null)));
  const unreadableSessions = rows.filter(row => row?.unreadable).length;
  return {unreadableSessions, message:unreadableSessions ? `有 ${unreadableSessions} 个会话的日志格式认不出，其中的技能使用没有计入。` : null};
}

export async function pruneSessions(r, cutoff) {
  let names;
  try { names = await readdir(sessionDir(r)); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  for (const name of names) if (!(Date.parse((await readJSON(join(sessionDir(r), name), null))?.at) >= cutoff)) await rm(join(sessionDir(r), name), {force:true});
}
