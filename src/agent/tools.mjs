import {bind, contributions, devices, points, unbind} from './account.mjs';
import {plugin, search} from './discovery.mjs';
import {status} from './status.mjs';

const annotations = {readOnlyHint:true, destructiveHint:false, openWorldHint:true};
const after = {type:'string', minLength:1, maxLength:4096};
const to = {type:'string', maxLength:24};
const page = {type:'integer', minimum:1, maximum:10000};
const pagination = {after};
const schema = (properties = {}, required = []) => ({type:'object', properties, required, additionalProperties:false});

function read(name, description, inputSchema, run, tags = annotations) {
  return {name, description, inputSchema, annotations:tags, run};
}

async function reports(r, {page:current = 1}) {
  const value = await status(r);
  const rows = value.records.toReversed();
  const count = {waiting:0, uploaded:0, rejected:0, unconfirmed:0};
  const records = rows.map(row => {
    const delivery = row.delivery?.state;
    const state = delivery === 'sent' || delivery === 'duplicate' ? 'uploaded'
      : delivery === 'unconfirmed' && row.delivery.retry && row.delivery.code !== 'UPLOAD_ATTEMPT_UNCONFIRMED' ? 'waiting'
      : delivery === 'rejected' || delivery === 'unconfirmed' ? delivery : 'waiting';
    count[state]++;
    return {host:row.channel, plugin:row.remotePluginName ?? row.pluginId ?? null, feature:row.feature, state,
      reason:row.delivery?.code ?? (row.listed === false ? 'PLUGIN_NOT_LISTED' : state === 'waiting' ? value.code : null)};
  });
  const offset = (current - 1) * 20;
  return {count, page:current, nextPage:offset + 20 < rows.length ? current + 1 : null,
    records:records.slice(offset, offset + 20), senderCode:value.code};
}

const tools = [
  read('hanamesh_status', '检查 HanaMesh 同意、配置、计量准备和发送状态。', schema(), status, {...annotations, openWorldHint:false}),
  read('hanamesh_points', '查看积分总数、待入账、各插件积分、算力分项和近期入账。', schema(pagination), points),
  read('hanamesh_search', '搜索 HanaMesh 插件目录，查看当前宿主的安装命令。', schema({query:{type:'string',minLength:1,maxLength:200},page}, ['query']), search),
  read('hanamesh_plugin', '查看一个 HanaMesh 插件的简介、评分、热度和适用宿主。', schema({hanaId:{type:'string',pattern:'^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$'}}, ['hanaId']), plugin),
  read('hanamesh_reports', '查看本机上报进度、未确认状态和拒收原因。', schema({page}), reports, {...annotations, openWorldHint:false}),
  read('hanamesh_devices', '查看当前设备的绑定状态及账号设备。', schema(), devices),
  read('hanamesh_bind', '仅在用户明确要求绑定本机时准备网站确认链接。', schema(), bind, {...annotations, readOnlyHint:false}),
  read('hanamesh_unbind', '仅在用户确认后停止本机采集并移除当前共享设备凭据。', schema({
    deviceId:{type:'string',pattern:'^[A-Za-z0-9_-]{43}$'}, confirm:{type:'boolean',const:true},
  }, ['deviceId','confirm']), unbind, {...annotations, readOnlyHint:false, destructiveHint:true}),
  read('hanamesh_contributions', '查看网站口径的近 30 天贡献，支持续页。', schema({after,to}), contributions),
];

export const toolDescriptions = tools.map(({run, ...description}) => description);

function valid(args, {required, properties}) {
  return args !== null && typeof args === 'object' && !Array.isArray(args) &&
    required.every(key => Object.hasOwn(args, key)) && Object.entries(args).every(([key, value]) => {
      if (!Object.hasOwn(properties, key)) return false;
      const rule = properties[key];
      if (rule.type === 'boolean') return typeof value === 'boolean' && value === rule.const;
      if (rule.type === 'integer') return Number.isSafeInteger(value) && value >= rule.minimum && value <= rule.maximum;
      return typeof value === 'string' && Boolean(value.trim()) && value.length <= (rule.maxLength ?? 160) &&
        (!rule.pattern || new RegExp(rule.pattern, 'u').test(value));
    });
}

export async function callTool(r, name, args = {}) {
  const tool = tools.find(entry => entry.name === name);
  if (!tool) return null;
  if (!valid(args, tool.inputSchema)) throw new Error('AGENT_TOOL_INPUT_INVALID');
  return tool.run(r, args);
}
