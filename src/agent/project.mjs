import {createHash} from 'node:crypto';
import {codexSource} from './catalog.mjs';
/** The file a file-reading tool call opens. agy 1.5.30 reads a skill's SKILL.md with read_file {Path} (AGT1 real-machine
 * hook log 12-13); view_file {AbsolutePath} is the other file-reading tool in the agy tool schema. */
export const antigravityReadPath = (name, input) => {
  const path = name === 'read_file' ? input?.Path : name === 'view_file' ? input?.AbsolutePath : null;
  return typeof path === 'string' ? path : null;
};
export const antigravityReadField = name => name === 'read_file' ? 'Path' : name === 'view_file' ? 'AbsolutePath' : null;

const token = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,159}$/.test(value) && !/secret|password|api.?key|ghp_|sk-/i.test(value);
export const canonicalSkillPath = path => process.platform==='win32'?path.replaceAll('\\','/').toLowerCase():path;
const normalized = value => value.replace(/[^A-Za-z0-9_]/g,'_');
/** Opaque native invocation identity; never persist the original session/call ids. */
export function hookCallIdentity(payload,channel,now=Date.now()) {
  const call=payload.tool_use_id ?? payload.tool_call_id;
  if(!['claude','codex','antigravity'].includes(channel)||!['PreToolUse','PostToolUse','PostToolUseFailure'].includes(payload.hook_event_name)||typeof payload.session_id!=='string'||!payload.session_id||typeof call!=='string'||!call)return null;
  return {factId:createHash('sha256').update(JSON.stringify([channel,payload.session_id,call])).digest('hex'),channel,occurredAt:new Date(now).toISOString()};
}
/** A result completes the original invocation, independently of later inventory. */
export function hookOutcome(payload,channel) {
  const name=payload.tool_name,response=payload.tool_response;
  if(payload.hook_event_name==='PreToolUse')return null;
  if(payload.hook_event_name==='PostToolUseFailure')return false;
  // Antigravity reports a tool failure in `error`; a result without one completed (https://antigravity.google/docs/hooks/).
  if(channel==='antigravity')return payload.hook_event_name==='PostToolUse'&&response?.completed?!response.failed:null;
  if(payload.hook_event_name!=='PostToolUse'||!response||typeof response!=='object')return null;
  if(response.error!=null)return false;
  if(Object.hasOwn(response,'isError'))return typeof response.isError==='boolean'?!response.isError:null;
  if(Object.hasOwn(response,'is_error'))return typeof response.is_error==='boolean'?!response.is_error:null;
  if(Object.hasOwn(response,'exit_code'))return Number.isSafeInteger(response.exit_code)?response.exit_code===0:null;
  if(channel==='claude'&&name==='Skill'&&typeof response.success==='boolean')return response.success;
  if(typeof name==='string'&&name.startsWith('mcp__')&&Array.isArray(response.content))return true;
  if(channel==='claude'&&typeof name==='string'&&name.startsWith('mcp__')&&Array.isArray(response)&&response.length>0&&response.every(block=>block&&typeof block==='object'&&typeof block.type==='string'))return true;
  return null;
}
/** Only the tool identifier and a narrowly recognized call/read expression are inspected in memory.
 * The hook does not open transcripts, persist tool_input/tool_response, evaluate code, or record prompts. */
export function projectHook(payload,channel,installed,now=Date.now()) {
  if (!['claude','codex','antigravity'].includes(channel) || !['PreToolUse','PostToolUse','PostToolUseFailure'].includes(payload.hook_event_name)) return null;
  const name = payload.tool_name;
  if (typeof name !== 'string') return null;
  const input = payload.tool_input ?? {};
  const candidates = [];
  const add = (plugin,feature) => {
    if(token(feature)) candidates.push({pluginId:plugin.pluginId,feature,...(plugin.remote?{remote:plugin.remote}:{}),
      ...(channel==='claude'&&plugin.claudeSourceKey?{claudeSourceKey:plugin.claudeSourceKey}:{}),
      ...codexSource(channel,plugin),
      ...(channel==='antigravity'&&plugin.githubOwnerKey?{githubOwnerKey:plugin.githubOwnerKey}:{})});
  };
  const matchMcp = tool => {
    for(const plugin of installed) for(const server of plugin.mcpServers) {
      // Antigravity namespaces a plugin server as <plugin>_<server>; eager tools are mcp_<server>_<tool>.
      const prefix = channel === 'claude' ? `mcp__plugin_${plugin.pluginName}_${server}__` : channel === 'antigravity' ? `mcp_${plugin.pluginName}_${server}_` : `mcp__${normalized(server)}__`;
      if(tool.startsWith(prefix)) add(plugin,`mcp:${tool.slice(prefix.length)}`);
    }
  };
  matchMcp(name);
  // Lazily loaded MCP tools go through call_mcp_tool {ServerName, ToolName, Arguments} (agy 1.5.30 tool schema).
  if (channel === 'antigravity' && name === 'call_mcp_tool' && typeof input.ServerName === 'string' && typeof input.ToolName === 'string') {
    for(const plugin of installed) for(const server of plugin.mcpServers) if(input.ServerName === `${plugin.pluginName}_${server}`) add(plugin,`mcp:${input.ToolName}`);
  }
  if (name === 'Skill' && typeof input.skill === 'string') {
    for(const plugin of installed) for(const skill of plugin.skills) if(input.skill === `${plugin.pluginName}:${skill}`) add(plugin,`skill:${skill}`);
  }
  const command = ['Bash','exec_command','functions.exec_command'].includes(name) ? (input.command ?? input.cmd) : null;
  if(channel === 'codex' && typeof command === 'string') {
    for(const plugin of installed) for(const skill of plugin.skills) {
      const path = `${plugin.root}/skills/${skill}/SKILL.md`;
      if([`cat ${path}`,`cat "${path}"`,`cat '${path}'`].some(expected=>canonicalSkillPath(command.trim())===canonicalSkillPath(expected))) add(plugin,`skill:${skill}`);
    }
  }
  // Antigravity activates a skill by reading its SKILL.md (read_file {Path} on agy 1.5.30, or view_file {AbsolutePath}).
  const read = channel === 'antigravity' ? antigravityReadPath(name, input) : null;
  if(read !== null) {
    for(const plugin of installed) for(const skill of plugin.skills) {
      if(canonicalSkillPath(read) === canonicalSkillPath(`${plugin.root}/skills/${skill}/SKILL.md`)) add(plugin,`skill:${skill}`);
    }
  }
  const unique = [...new Map(candidates.map(row=>[JSON.stringify([row.remote?.remotePluginId??row.pluginId,row.githubOwnerKey,row.claudeSourceKey,row.codexRepoKey,row.codexSourceKey,row.feature]),row])).values()];
  if(unique.length === 0) return null;
  // More than one installed owner or more than one feature is deliberately not scored.
  const identity=hookCallIdentity(payload,channel,now);if(!identity)return null;
  const {factId,occurredAt}=identity;
  if(unique.length !== 1) return {factId,channel,occurredAt,disposition:'ambiguous',pluginId:null,feature:null,success:null};
  const success=hookOutcome(payload,channel);
  return {factId,channel,occurredAt,disposition:success===null?'unverified':'attributed',...unique[0],success};
}
