import { createElement as h, useEffect, useState, useRef } from 'react';
import type { ContributionPage } from '../host/contribution-page.js';

/** Public Settings Slot subset used here; mirrors the frozen platform contract. */
interface SettingsSlots {
  inject(name:string, mount:()=>()=>void):unknown;
  register(options:{name:string;id?:string;key?:string;order:number;label:string|(()=>string)}, component:import('react').ComponentType<any>):()=>void;
}
interface PageSource {entryId:string;moduleName:string;surface:string}
type IssueResult={disposition:string;credential?:string};
interface PagesRemote {
  issue(request:PageSource):Promise<{ok:true;value:IssueResult}|{ok:false;error:unknown}>;
  presented(request:{credential:string}):Promise<unknown>;
}
interface ClientContext {
  slots:SettingsSlots;
  locale?:UsageLocale;
  remote:{$mount(contribution:import('@deepseek-ai/dsh-typert-protocol').TypertRemoteContribution):Promise<()=>void>;hanameshUsagePages:PagesRemote};
  on(name:'internal/get',listener:(caller:unknown,name:string,error:unknown,next:()=>unknown)=>unknown):()=>void;
  effect(fn:()=>unknown):unknown;
  inject(names:string[],mount:(ctx:ClientContext)=>void):PromiseLike<unknown>;
}
interface Carrier { fetch?(input:string|URL, init:RequestInit):Promise<Response> }
declare global { interface Window { __DSH_TRANSPORT__?:Carrier } }

export const inject=['slots','remote'];

/** DSH locale service (@deepseek-ai/dsh-client-locale LocaleFace subset), injected optionally at runtime. */
interface UsageLocale {
  register(ns:string,dicts:Record<string,Record<string,string>>):()=>void;
  bind(ns:string):(key:string,params?:Record<string,unknown>)=>string;
  getSnapshot():{active:string};
  subscribe(fn:()=>void):()=>void;
}
/** Page text follows DSH's current language (Settings → General → Language, else the system language, else English).
 * zh and en are provided; DSH resolves other languages through its fallback chain, which ends at English. */
export const usageMessages:Record<'zh'|'en',Record<string,string>>={
  zh:{
    "upload.healthy":"● 正常上报",
    "upload.running":"● 正在上报",
    "upload.paused":"上报暂停",
    "upload.pauseUnknown":"暂时无法继续上报",
    "metric.total":"本机记录",
    "metric.received":"已上报",
    "metric.pending":"等待上报",
    "metric.rejected":"未被接收",
    "metric.why":"为什么",
    "contribution.title":"近 30 天贡献",
    "contribution.account":"账号 · 最近 30 个完整 UTC 日",
    "contribution.device":"本机 · 最近 30 个完整 UTC 日",
    "contribution.empty":"这段时间没有贡献记录",
    "contribution.devices":"设备",
    "contribution.more":"加载更多",
    "contribution.failed":"无法读取这一页",
    "detail.title":"本机记录明细 · {count}",
    "switch.title":"记录使用情况",
    "switch.body":"开启后会上传插件或技能标识、动作（安装、打开、使用或卸载）、时间、渠道、设备编号和记录编号。相关回合还会上传 token 用量、模型调用次数、模型服务商和型号名。不含对话和文件内容。",
    "summary":"本机 {total} 条 · 已上报 {sent} · 等待 {pending} · 本机保留 {rejected}",
    "lastUpload":"最近上报 {time}",
    "reasons.footnote":"仅本机保留的记录无需处理。服务端会接收官方插件的有效记录，这些记录不计积分。",
    "reason.USAGE_BACKFILL_EXPIRED":"已过期，仅本地保留",
    "reason.expiredDays":"已超过 {days} 天补报期，仅本地保留",
    "reason.USAGE_BUILTIN_LOCAL_ONLY":"内置组件不上报，仅本地保留",
    "reason.USAGE_POINTS_EVENT_CONFLICT":"已处理过这条记录，本次未重复上报",
    "upload.noAction":"{reason}。无需处理",
    "reason.rejectedUnknown":"服务端未接收，记录已保留在本机",
    "action.install":"安装",
    "action.open":"打开",
    "action.use":"使用",
    "action.uninstall":"卸载",
    "action.compute":"算力",
    "reason.USAGE_POINTS_HANA_REF_UNRESOLVED":"该插件不在 HanaMesh 目录里，服务端没有接收（不计积分）",
    "reason.USAGE_POINTS_HANA_ID_VERSION_UNSUPPORTED":"服务端无法识别该插件的目录编号，没有接收",
    "reason.LEGACY_NONCE_UNSUPPORTED":"旧版记录无法按当前上传格式重传；已保留本机，请再次使用插件产生新记录",
    "reason.USAGE_EVENT_HOST_REJECTED":"服务端没有接收这条记录",
    "reason.USAGE_CLOCK_SKEW":"超出服务端允许的上报时间范围，仅本地保留",
    "reason.USAGE_EVENT_CONFLICT":"服务端已记录过，本次未重复上报",
    "reason.USAGE_NONCE_REUSED":"与服务端已有记录冲突",
    "reason.USAGE_COMPUTE_USE_UNAVAILABLE":"同一回合的插件使用记录未获接收",
    "reason.SOURCE_MISMATCH":"这个插件的安装来源不在 HanaMesh 目录里，没有上报，不计积分",
    "reason.USAGE_COMPUTE_OVER_EVENT_CAP":"这条记录的 token 数超过单条上报上限",
    "reason.USAGE_INPUT_INVALID":"记录格式没有通过服务端校验",
    "reason.UPLOAD_UNAVAILABLE":"服务端暂时连不上，稍后会自动再传",
    "reason.USAGE_SETTINGS_HTTP_404":"后端版本过旧，缺上报设置接口；升级后端后自动重试",
    "reason.USAGE_EVENT_HOOK_FAILED":"服务端收到了，但处理这批记录时出错，整批没有写入；稍后会自动再传",
    "reason.USAGE_RATE_LIMITED":"服务端限流，稍后会自动再传",
    "reason.USAGE_IDENTITY_UNAVAILABLE":"服务端身份服务暂时不可用，稍后会自动再传",
    "reason.UPLOAD_UNAUTHORIZED":"服务端不认这台设备的签名（设备可能还没注册）",
    "reason.UPLOAD_RESPONSE_INVALID":"服务端的回复格式不对，记录先留在本机",
    "reason.USAGE_STORAGE_UNAVAILABLE":"服务端存储结果未知，暂停自动重传",
    "reason.UPLOAD_STATE_PERSIST_FAILED":"本机保存上报状态失败",
    "reason.WITHDRAW_UNAVAILABLE":"删除服务端记录的请求暂时没有送达，会再试",
    "reason.REASON_UNREADABLE":"服务端给了原因，但格式无法识别",
    "reason.DEVICE_NOT_REGISTERED":"设备正在向服务端注册（打开数据授权后才注册），注册后自动上报",
    "reason.CORE_SESSION_UNAVAILABLE":"暂时读不到 HanaMesh Core 的设备状态，稍后自动重试",
    "reason.INVENTORY_SOURCE_UNAVAILABLE":"DSH 的插件管理服务不在，暂时读不到你装了哪些插件",
    "reason.INVENTORY_SOURCE_UNREADABLE":"读取 DSH 插件管理服务出错",
    "reason.INVENTORY_FAILED":"读取插件清单出错",
    "reason.uploadHttp":"服务端回了 HTTP {status}，没有可读的错误码；稍后会自动再传",
    "note.USAGE_POINTS_SCORING_DISABLED":"官方插件不计积分",
    "note.HOST_NOTE_UNREADABLE":"服务端附了说明，但格式无法识别",
    "upload.received":"已上报",
    "upload.receivedNote":"已上报 · {note}",
    "upload.pending":"等待上报",
    "upload.pendingReason":"等待上报（{reason}）",
    "records.unavailable":"使用记录读取失败（USAGE_PANEL_UNAVAILABLE）。可以点「刷新」再试；刷新不会采集或上报任何东西。",
    "common.loading":"读取中…",
    "consent.noCore":"没有找到 HanaMesh Core：不记录。请确认 HanaMesh Core 插件已安装并启用。",
    "empty.offTitle":"使用记录已关闭",
    "empty.offBody":"关闭期间不记录、不累计积分。",
    "status.label":"按状态筛选",
    "status.all":"全部",
    "status.pending":"等待上报",
    "status.sent":"已上报",
    "status.rejected":"仅本地保留",
    "empty.noneTitle":"还没有记录",
    "empty.noMatchTitle":"没有符合筛选条件的记录",
    "empty.noneBody":"装一个插件并在会话里用一次，这里就会出现记录。",
    "table.label":"本设备使用记录",
    "table.time":"时间",
    "table.plugin":"插件",
    "table.action":"动作",
    "table.tokens":"Token 数",
    "table.tokensUnavailable":"Token 数不可用",
    "table.status":"状态",
    "page.label":"HanaMesh 使用记录",
    "nav.label":"使用记录",
    "errors.title":"插件报错",
    "errors.body":"插件安装、升级、加载、上报或绑定出错时，把错误报给 HanaMesh，帮我们修好它。只报这几样：错误类别、出错的步骤、DSH 版本、HanaMesh 版本、系统（Mac、Windows 或 Linux）、发生在哪个小时、次数；能认出是目录里的哪个插件时，加上它的目录编号。随报告带上设备编号和签名。不报错误原文、对话、文件路径、仓库地址、命令、账号名和机器名。",
    "errors.stopNote":"停止后不再上报，使用记录和积分照常。还没发出的会从这台电脑删掉；已经上传的，服务器保存约 90 天。想提前删，请关掉使用记录，或在网站解绑这台设备。",
    "errors.confirm":"我看过了，开始上报",
    "errors.stop":"停止上报插件报错",
    "errors.on":"● 正在上报插件报错",
    "errors.failed":"没有保存成功，设置没有改变。请再试一次。",
    "errors.stopping":"停止没有保存成功。现在已经不再发送，但没发的报错还留在这台电脑上。DSH 会自动再删，你也可以再点一次停止。",
    "errors.unavailable":"现在不能上报插件报错，使用记录和积分不受影响。更新 HanaMesh 后再看。",
    "errors.problems":"没能加载的插件",
    "errors.hostOld":"DSH 版本太旧。它需要 DSH {required}，你现在是 {running}。请先升级 DSH。",
    "errors.hostOther":"DSH 版本对不上。它需要 DSH {required}，你现在是 {running}。请看这个插件有没有新版本。",
    "errors.missing":"插件文件暂时读不到。稍后刷新；还是这样，请在 DSH 的「插件」页重装。",
    "errors.unknown":"没认出原因，代号 {code}。请重启 DSH；还是这样，请在 DSH 的「插件」页重装。",
    "reason.unknown":"没认出原因，代号 {code}",
  },
  en:{
    "upload.healthy":"● Uploads operating normally",
    "upload.running":"● Uploading",
    "upload.paused":"Uploads paused",
    "upload.pauseUnknown":"Uploads are temporarily unavailable",
    "metric.total":"On this device",
    "metric.received":"Received",
    "metric.pending":"Waiting to upload",
    "metric.rejected":"Not accepted",
    "metric.why":"Why?",
    "contribution.title":"Contributions over 30 days",
    "contribution.account":"Account · Last 30 full UTC days",
    "contribution.device":"This device · Last 30 full UTC days",
    "contribution.empty":"No contributions in this period",
    "contribution.devices":"Devices",
    "contribution.more":"Load more",
    "contribution.failed":"Could not load this page",
    "detail.title":"Local record details · {count}",
    "switch.title":"Record usage",
    "switch.body":"When on, HanaMesh sends the plugin or skill identifier, action (install, open, use or uninstall), time, channel, and device and record IDs. For related turns it also sends token usage, number of model calls, model provider and model name. It never sends conversations or file contents.",
    "summary":"{total} on this computer · {sent} sent · {pending} waiting · {rejected} kept locally",
    "lastUpload":"Last sent {time}",
    "reasons.footnote":"No action is needed for records kept on this device. Eligible official plugin records are received without points.",
    "reason.USAGE_BACKFILL_EXPIRED":"Expired; kept on this device",
    "reason.expiredDays":"Past the {days}-day upload window; kept on this device",
    "reason.USAGE_BUILTIN_LOCAL_ONLY":"Built-in component; kept on this device",
    "reason.USAGE_POINTS_EVENT_CONFLICT":"This record was handled before; no repeat upload",
    "upload.noAction":"{reason}. No action needed",
    "reason.rejectedUnknown":"The server did not accept this record; kept on this device",
    "action.install":"Install",
    "action.open":"Open",
    "action.use":"Use",
    "action.uninstall":"Uninstall",
    "action.compute":"Compute",
    "reason.USAGE_POINTS_HANA_REF_UNRESOLVED":"This plugin isn't in the HanaMesh catalog, so the server didn't accept it (no points)",
    "reason.USAGE_POINTS_HANA_ID_VERSION_UNSUPPORTED":"The server couldn't recognize this plugin's catalog ID and didn't accept it",
    "reason.LEGACY_NONCE_UNSUPPORTED":"This older record can't be re-sent in the current upload format. It's kept on this device; use the plugin again to create a new record",
    "reason.USAGE_EVENT_HOST_REJECTED":"The server didn't accept this record",
    "reason.USAGE_CLOCK_SKEW":"Outside the allowed upload time range; kept on this device",
    "reason.USAGE_EVENT_CONFLICT":"Already recorded by the server; no repeat upload",
    "reason.USAGE_NONCE_REUSED":"Conflicts with a record already on the server",
    "reason.USAGE_COMPUTE_USE_UNAVAILABLE":"The plugin use in this turn was not accepted",
    "reason.SOURCE_MISMATCH":"This plugin's install source isn't in the HanaMesh catalog, so it wasn't sent (no points)",
    "reason.USAGE_COMPUTE_OVER_EVENT_CAP":"The token count exceeds the per-record limit",
    "reason.USAGE_INPUT_INVALID":"The record didn't pass the server's format check",
    "reason.UPLOAD_UNAVAILABLE":"Can't reach the server right now; it will retry automatically",
    "reason.USAGE_SETTINGS_HTTP_404":"The server is too old and lacks the upload settings endpoint; it will retry automatically after the server is upgraded",
    "reason.USAGE_EVENT_HOOK_FAILED":"The server received the batch but failed while processing it, so nothing was saved; it will retry automatically",
    "reason.USAGE_RATE_LIMITED":"The server is rate limiting; it will retry automatically",
    "reason.USAGE_IDENTITY_UNAVAILABLE":"The server's identity service is temporarily unavailable; it will retry automatically",
    "reason.UPLOAD_UNAUTHORIZED":"The server doesn't recognize this device's signature (the device may not be registered yet)",
    "reason.UPLOAD_RESPONSE_INVALID":"The server's reply had the wrong format; records stay on this device for now",
    "reason.USAGE_STORAGE_UNAVAILABLE":"The server storage result is unknown, so automatic retries are paused",
    "reason.UPLOAD_STATE_PERSIST_FAILED":"Couldn't save the upload state on this device",
    "reason.WITHDRAW_UNAVAILABLE":"The request to delete server records hasn't gone through yet; it will try again",
    "reason.REASON_UNREADABLE":"The server gave a reason, but its format isn't recognized",
    "reason.DEVICE_NOT_REGISTERED":"This device is registering with the server (registration starts once data sharing is on); uploads start after that",
    "reason.CORE_SESSION_UNAVAILABLE":"Can't read the device state from HanaMesh Core right now; it will retry automatically",
    "reason.INVENTORY_SOURCE_UNAVAILABLE":"DSH's plugin manager isn't available, so the installed plugins can't be read right now",
    "reason.INVENTORY_SOURCE_UNREADABLE":"Error reading DSH's plugin manager",
    "reason.INVENTORY_FAILED":"Error reading the plugin list",
    "reason.uploadHttp":"The server replied HTTP {status} without a readable error code; it will retry automatically",
    "note.USAGE_POINTS_SCORING_DISABLED":"official plugins earn no points",
    "note.HOST_NOTE_UNREADABLE":"The server attached a note, but its format isn't recognized",
    "upload.received":"Sent",
    "upload.receivedNote":"Sent · {note}",
    "upload.pending":"Waiting to upload",
    "upload.pendingReason":"Waiting to upload ({reason})",
    "records.unavailable":"Couldn't read usage records (USAGE_PANEL_UNAVAILABLE). Click Refresh to try again; refreshing never collects or uploads anything.",
    "common.loading":"Loading…",
    "consent.noCore":"HanaMesh Core not found: nothing is recorded. Make sure the HanaMesh Core plugin is installed and enabled.",
    "empty.offTitle":"Usage recording is off",
    "empty.offBody":"Nothing is recorded and no points are earned while it is off.",
    "status.label":"Filter by status",
    "status.all":"All",
    "status.pending":"Waiting",
    "status.sent":"Sent",
    "status.rejected":"Kept locally",
    "empty.noneTitle":"No records yet",
    "empty.noMatchTitle":"No records match the filters",
    "empty.noneBody":"Install a plugin and use it once in a session. It will show up here.",
    "table.label":"Usage records on this device",
    "table.time":"Time",
    "table.plugin":"Plugin",
    "table.action":"Action",
    "table.tokens":"Tokens",
    "table.tokensUnavailable":"Token count unavailable",
    "table.status":"Status",
    "page.label":"HanaMesh usage",
    "nav.label":"Usage",
    "errors.title":"Plugin errors",
    "errors.body":"When a plugin fails to install, upgrade, load, upload or link, report the error to HanaMesh so we can fix it. Only these are sent: the kind of error, the step that failed, the DSH version, the HanaMesh version, the system (Mac, Windows or Linux), the hour it happened and how many times; and the catalog ID when the plugin is one in our catalog. Each report carries the device ID and signature. Error text, conversations, file paths, repository addresses, commands, account names and computer names are never sent.",
    "errors.stopNote":"After you stop, nothing more is reported; usage recording and points continue as before. Errors not yet sent are deleted from this computer; those already uploaded are kept for about 90 days. To delete them sooner, turn off usage recording or unlink this device on the website.",
    "errors.confirm":"I have read this. Start reporting",
    "errors.stop":"Stop reporting plugin errors",
    "errors.on":"● Reporting plugin errors",
    "errors.failed":"That was not saved, and nothing changed. Try again.",
    "errors.stopping":"The stop was not saved. Nothing is being sent now, but unsent errors are still on this computer. DSH will try to delete them again; you can also select Stop again.",
    "errors.unavailable":"Plugin errors can't be reported right now. Usage records and points are not affected. Check again after updating HanaMesh.",
    "errors.problems":"Plugins that did not load",
    "errors.hostOld":"DSH is too old. This plugin needs DSH {required}; you have {running}. Update DSH first.",
    "errors.hostOther":"The DSH version does not match. This plugin needs DSH {required}; you have {running}. Check for a newer version of the plugin.",
    "errors.missing":"The plugin's files can't be read right now. Refresh later; if it stays, reinstall it on the DSH Plugins page.",
    "errors.unknown":"Cause not recognized, code {code}. Restart DSH; if it stays, reinstall the plugin on the DSH Plugins page.",
    "reason.unknown":"Cause not recognized, code {code}",
  },
};
const LOCALE_NS='hanamesh.usage';
let locale:UsageLocale|null=null;
const localeListeners=new Set<()=>void>();
const notifyLocale=()=>{for(const fn of [...localeListeners])fn();};
/** Same rule as Market: without the DSH locale service, the zh dictionary. */
export function t(key:string,params?:Record<string,unknown>):string {
  if(locale)return locale.bind(LOCALE_NS)(key,params);
  const template=usageMessages.zh[key]??key;
  return params?template.replace(/\{(\w+)\}/g,(match,name:string)=>name in params?String(params[name]):match):template;
}
const language=():string=>locale?.getSnapshot().active??'zh';
function useLocale():void {
  const [,set]=useState(0);
  useEffect(()=>{const bump=()=>set(n=>n+1);localeListeners.add(bump);return ()=>{localeListeners.delete(bump);};},[]);
}

function object(value:unknown):value is Record<string,unknown> {
  return value!==null&&typeof value==='object'&&!Array.isArray(value);
}
function usageFetch(path:string,init:RequestInit):Promise<Response> {
  const carrier=window.__DSH_TRANSPORT__;
  return carrier?.fetch?carrier.fetch(path,init):globalThis.fetch(path,init);
}

interface WithdrawalSnapshot {
  requestedAt:string;deviceId:string;state:'pending'|'sent'|'offline'|'unconfirmed';
  attempts:number;deletedEvents:number|null;lastError:string|null;
}
/** Client-side copy of the existing public health contract; contains no signing material. */
interface HealthSnapshot {
  pending:number;recoveryComplete:boolean;failures:Record<string,number>;
  consent:'granted'|'withheld'|'unknown';core:'present'|'absent'|'incompatible';deviceId:string|null;
  outbox:{state:'idle'|'uploading'|'backoff'|'offline'|'stopped'|'unconfirmed';pending:number;sent:number;duplicate:number;rejected:number;lastUploadAt:string|null;nextAttemptAt:string|null;lastError:string|null};
  withdrawal:WithdrawalSnapshot|null;
  inventory:{available:boolean;source:'plugin-manager'|'none';lastScanAt:string|null;lastError:string|null;failureKind:string|null;skipped:{name:string|null;reason:string}[];detail:{package:string;serviceKey:string;methods:string[]}|null};
  filtered:{commands:number;pages:number};
}
// Existing local diagnostics and the formal C-USAGE public error codes only.
const deliveryCodes=new Set<string>(['CORE_UNAVAILABLE','USAGE_UNAVAILABLE','UPLOAD_STATE_PERSIST_FAILED','LEGACY_NONCE_UNSUPPORTED','UPLOAD_ATTEMPT_UNCONFIRMED','UPLOAD_EVENT_INVALID','UPLOAD_UNAVAILABLE','UPLOAD_UNAUTHORIZED','UPLOAD_RESPONSE_INVALID','UPLOAD_BATCH_TOO_LARGE','WITHDRAW_UNAVAILABLE','WITHDRAW_RESPONSE_INVALID',
  'USAGE_INPUT_INVALID','USAGE_CONFIG_INVALID','USAGE_IDENTITY_REQUIRED','USAGE_AUTH_REQUIRED','USAGE_FORBIDDEN','USAGE_IDENTITY_UNAVAILABLE','USAGE_NOT_FOUND','USAGE_EVENT_CONFLICT','USAGE_STORAGE_UNAVAILABLE','USAGE_SCHEMA_MISSING','USAGE_ROLE_UNSAFE','USAGE_ORIGIN_REJECTED','USAGE_MEDIA_TYPE_REJECTED','USAGE_RATE_LIMITED','USAGE_NONCE_REUSED','USAGE_SIGNATURE_INVALID','USAGE_DEVICE_MISMATCH','USAGE_CLOCK_SKEW','USAGE_DEVICE_REVOKED','USAGE_EVENT_HOOK_FAILED']);
// Server codes and per-item host reasons are open-ended tokens (C-USAGE: "expect new values"); shape, not membership.
const codeToken=/^[A-Z][A-Z0-9_]{0,79}(?::[A-Z][A-Z0-9_]{0,79})?$/;
const deliveryCode=(value:unknown):value is string|null=>value===null||(typeof value==='string'&&(deliveryCodes.has(value)||codeToken.test(value)));
function withdrawalSnapshot(value:unknown):value is WithdrawalSnapshot|null {
  return value===null||(object(value)&&typeof value.requestedAt==='string'&&typeof value.deviceId==='string'
    &&['pending','sent','offline','unconfirmed'].includes(value.state as string)
    &&Number.isSafeInteger(value.attempts)&&Number(value.attempts)>=0
    &&(value.deletedEvents===null||(Number.isSafeInteger(value.deletedEvents)&&Number(value.deletedEvents)>=0))&&deliveryCode(value.lastError));
}
async function readJson(response:Response):Promise<unknown> {
  if(response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')throw new Error('USAGE_INVALID_RESPONSE');
  return await response.json();
}

/** One record as the person sees it: what, when, and whether the server has it (with the server's reason). */
export interface UsageRecordRow {eventId:string;hanaRef:string;action:'install'|'open'|'use'|'uninstall'|'compute';tokens?:number|null;occurredAt:string;upload:'pending'|'sent'|'duplicate'|'rejected';code:string|null}
export interface UsageRecordsSnapshot {
  deviceId:string|null;consent:HealthSnapshot['consent'];core:HealthSnapshot['core'];total:number;
  outbox:{state:HealthSnapshot['outbox']['state'];pending:number;sent:number;duplicate:number;rejected:number;lastUploadAt:string|null;nextAttemptAt:string|null;lastError:string|null;backfillWindowDays:number|null};
  rows:UsageRecordRow[];
  pluginErrors:PluginErrorChoice;problems:PluginProblem[];
}
export interface PluginErrorChoice {available:boolean;noticeVersion:string;confirmed:boolean;stopping:boolean}
export interface PluginProblem {name:string;reason:string;host:{required:string;running:string;tooOld:boolean}|null}
/** Action and server reason texts live in usageMessages. Unknown tokens are shown as-is rather than hidden. */
const known=(prefix:string,code:string):string|null=>Object.hasOwn(usageMessages.zh,`${prefix}.${code}`)?t(`${prefix}.${code}`):null;
const actionLabel=(action:UsageRecordRow['action']):string=>t(`action.${action}`);
export const usageReason=(code:string|null):string=>{if(code===null)return '';const http=/^UPLOAD_HTTP_(\d{3})$/.exec(code);if(http)return t('reason.uploadHttp',{status:http[1]});const own=code.includes(':')?code.slice(code.indexOf(':')+1):code;return known('reason',own)??known('reason',code)??t('reason.unknown',{code:own});};
export function uploadText(row:UsageRecordRow,note?:string,backfillWindowDays:number|null=null):string {
  if(row.upload==='sent'||row.upload==='duplicate')return note?t('upload.receivedNote',{note:known('note',note)??note}):t('upload.received');
  if(row.upload==='rejected'){
    const code=row.code;
    const reason=code==='USAGE_BACKFILL_EXPIRED'&&backfillWindowDays!==null
      ?t('reason.expiredDays',{days:backfillWindowDays})
      :code===null?t('reason.rejectedUnknown')
        :known('reason',code.split(':').at(-1)!)??known('reason',code)??t('reason.rejectedUnknown');
    return t('upload.noAction',{reason});
  }
  return row.code?t('upload.pendingReason',{reason:usageReason(row.code)}):t('upload.pending');
}
function pluginErrorChoice(value:unknown):PluginErrorChoice {
  return object(value)&&typeof value.noticeVersion==='string'?{available:value.available===true,noticeVersion:value.noticeVersion,confirmed:value.confirmed===true,stopping:value.stopping===true}:{available:false,noticeVersion:'',confirmed:false,stopping:false};
}
function pluginProblems(inventory:unknown):PluginProblem[] {
  const rows=object(inventory)&&Array.isArray(inventory.skipped)?inventory.skipped:[];
  return rows.filter(row=>object(row)&&typeof row.name==='string'&&typeof row.reason==='string').map(row=>({name:row.name,reason:row.reason,
    host:object(row.host)&&typeof row.host.required==='string'&&typeof row.host.running==='string'?{required:row.host.required,running:row.host.running,tooOld:row.host.tooOld===true}:null}));
}
/** Why a plugin did not load and what to do next, in one line. */
export function problemText(problem:PluginProblem):string {
  if(problem.host)return t(problem.host.tooOld?'errors.hostOld':'errors.hostOther',{required:problem.host.required,running:problem.host.running});
  return problem.reason==='missing'?t('errors.missing'):t('errors.unknown',{code:problem.reason});
}
export async function choosePluginErrors(noticeVersion:string|null):Promise<PluginErrorChoice> {
  const response=await usageFetch('api/hanamesh/usage/panel/plugin-errors',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','X-HanaMesh-Client':'usage-v1'},body:JSON.stringify({noticeVersion})});
  if(!response.ok)throw new Error('PLUGIN_ERRORS_NOT_SAVED');
  const choice=pluginErrorChoice(await readJson(response));
  if(choice.confirmed!==(noticeVersion!==null))throw new Error('PLUGIN_ERRORS_NOT_SAVED');
  return choice;
}
export function PluginErrors({granted,choice,problems}:{granted:boolean;choice:PluginErrorChoice;problems:PluginProblem[]}) {
  const [state,setState]=useState(choice),[busy,setBusy]=useState(false),[failed,setFailed]=useState(false);
  useEffect(()=>{setState(choice);},[choice]);
  if(!granted&&!problems.length)return null;
  const choose=async(version:string|null)=>{setBusy(true);setFailed(false);try{setState(await choosePluginErrors(version));}catch{setFailed(true);}finally{setBusy(false);}};
  return h('section',{className:'hm-usage-card','data-hanamesh-plugin-errors':granted&&state.confirmed?'on':'off'},
    h('h2',null,t('errors.title')),
    problems.length?h('div',null,h('b',null,t('errors.problems')),h('ul',null,...problems.map(problem=>h('li',{key:problem.name},h('b',null,problem.name),' ',problemText(problem))))):null,
    !granted?null:!state.available?h('p',null,t('errors.unavailable')):h('div',null,
      h('p',null,t('errors.body')),h('p',null,t('errors.stopNote')),
      state.stopping?h('p',{role:'alert'},t('errors.stopping')):state.confirmed?h('p',{role:'status'},t('errors.on')):null,
      h('button',{type:'button',disabled:busy,onClick:()=>void choose(state.confirmed||state.stopping?null:state.noticeVersion)},t(state.confirmed||state.stopping?'errors.stop':'errors.confirm')),
      failed?h('p',{role:'alert'},t('errors.failed')):null));
}
async function fetchUsageRecords(signal:AbortSignal):Promise<UsageRecordsSnapshot> {
  const response=await usageFetch('api/hanamesh/usage/panel',{method:'GET',credentials:'same-origin',cache:'no-store',signal});
  if(!response.ok)throw new Error('USAGE_PANEL_UNAVAILABLE');
  const value=await readJson(response).catch(()=>{throw new Error('USAGE_PANEL_UNAVAILABLE');});
  const actions=['install','open','use','uninstall','compute'];
  if(!object(value)||!object(value.subject)||!object(value.outbox)||!['granted','withheld','unknown'].includes(value.consent as string)||!withdrawalSnapshot(value.withdrawal)
    ||!Array.isArray(value.events)||!value.events.every(event=>object(event)&&typeof event.eventId==='string'&&typeof event.hanaRef==='string'
      &&actions.includes(event.action as string)
      &&(event.tokens==null||typeof event.tokens==='number'&&Number.isSafeInteger(event.tokens)&&event.tokens>=0)
      &&typeof event.occurredAt==='string'&&object(event.upload)
      &&['pending','sent','duplicate','rejected'].includes(event.upload.state as string)&&deliveryCode(event.upload.code)))throw new Error('USAGE_PANEL_UNAVAILABLE');
  const o=value.outbox;
  return {deviceId:(value.subject.deviceId as string|null)??null,consent:value.consent as HealthSnapshot['consent'],core:value.core as HealthSnapshot['core'],total:Number(value.total)||0,
    outbox:{state:o.state as HealthSnapshot['outbox']['state'],pending:Number(o.pending)||0,sent:Number(o.sent)||0,duplicate:Number(o.duplicate)||0,rejected:Number(o.rejected)||0,
      lastUploadAt:typeof o.lastUploadAt==='string'?o.lastUploadAt:null,nextAttemptAt:typeof o.nextAttemptAt==='string'?o.nextAttemptAt:null,lastError:typeof o.lastError==='string'&&deliveryCode(o.lastError)?o.lastError:null,
      backfillWindowDays:object(o.settings)&&typeof o.settings.backfillWindowDays==='number'&&Number.isSafeInteger(o.settings.backfillWindowDays)&&o.settings.backfillWindowDays>=0?o.settings.backfillWindowDays:null},
    rows:value.events.map(event=>({eventId:event.eventId as string,hanaRef:event.hanaRef as string,action:event.action as UsageRecordRow['action'],tokens:typeof event.tokens==='number'?event.tokens:null,occurredAt:event.occurredAt as string,
      upload:(event.upload as {state:UsageRecordRow['upload']}).state,code:(event.upload as {code:string|null}).code}))
      .sort((a,b)=>b.occurredAt.localeCompare(a.occurredAt)),
    pluginErrors:pluginErrorChoice(value.pluginErrors),problems:pluginProblems(value.inventory)};
}
async function fetchContributionPage(cursor:string|null,signal:AbortSignal):Promise<ContributionPage|null> {
  const query=cursor===null?'':'?'+new URLSearchParams({cursor});
  const response=await usageFetch('api/hanamesh/usage/panel/contributions'+query,{method:'GET',credentials:'same-origin',cache:'no-store',signal});
  if(!response.ok)throw new Error('CONTRIBUTIONS_UNAVAILABLE');
  const value=await readJson(response);
  if(value===null)return null;
  const count=(input:unknown)=>typeof input==='number'&&Number.isSafeInteger(input)&&input>=0;
  if(!object(value)||(value.scope!=='account'&&value.scope!=='device')||
    !(value.next===null||typeof value.next==='string'&&value.next.length>0&&value.next!==cursor)||
    !Array.isArray(value.rows)||!value.rows.every(row=>object(row)&&typeof row.hanaRef==='string'&&count(row.devices)&&
      object(row.actions)&&[row.actions.install,row.actions.open,row.actions.use,row.actions.uninstall].every(count)))
    throw new Error('USAGE_INVALID_RESPONSE');
  return {scope:value.scope,rows:value.rows,next:value.next};
}
export function uploadStatus(outbox:Pick<UsageRecordsSnapshot['outbox'],'state'|'lastError'|'lastUploadAt'>):string {
  if(['backoff','offline','stopped','unconfirmed'].includes(outbox.state)){
    return t('upload.paused')+' · '+(usageReason(outbox.lastError)||t('upload.pauseUnknown'));
  }
  const label=t(outbox.state==='uploading'?'upload.running':'upload.healthy');
  return outbox.lastUploadAt?label+' · '+t('lastUpload',{time:clockTime(outbox.lastUploadAt)}):label;
}
function ContributionTable({revision}:{revision:number}) {
  const [page,setPage]=useState<ContributionPage|null>(null);
  const [busy,setBusy]=useState(false);
  const [failed,setFailed]=useState(false);
  const current=useRef<AbortController|null>(null);
  const read=(cursor:string|null)=>{
    current.current?.abort();
    const controller=new AbortController();current.current=controller;
    setBusy(true);setFailed(false);
    void fetchContributionPage(cursor,controller.signal).then(value=>{
      if(controller.signal.aborted)return;
      if(cursor!==null){
        if(value===null||page===null||value.scope!==page.scope){setFailed(true);return;}
        const known=new Set(page.rows.map(row=>row.hanaRef));
        setPage({...value,rows:[...page.rows,...value.rows.filter(row=>!known.has(row.hanaRef))]});
      }else setPage(value);
    },()=>{if(!controller.signal.aborted)setFailed(true);})
      .finally(()=>{if(!controller.signal.aborted)setBusy(false);});
  };
  useEffect(()=>{setPage(null);read(null);return()=>current.current?.abort();},[revision]);
  return h('section',{className:'hm-usage-card','aria-busy':busy},
    h('h2',null,t('contribution.title')),
    page===null
      ?h('p',null,busy?t('common.loading'):'—')
      :h('p',null,t(`contribution.${page.scope}`)),
    page&&page.rows.length===0?h('p',null,t('contribution.empty')):null,
    page&&page.rows.length>0?h('div',{className:'hm-usage-table'},h('table',{'aria-label':t('contribution.title')},
      h('thead',null,h('tr',null,...['table.plugin','action.install','action.open','action.use','action.uninstall','contribution.devices'].map(key=>h('th',{key,scope:'col'},t(key))))),
      h('tbody',null,...page.rows.map(row=>h('tr',{key:row.hanaRef},h('th',{scope:'row'},row.hanaRef),
        ...[row.actions.install,row.actions.open,row.actions.use,row.actions.uninstall,row.devices].map((count,index)=>h('td',{key:index},count.toLocaleString(language())))))))):null,
    failed?h('p',{role:'status'},t('contribution.failed')):null,
    page&&page.next!==null?h('button',{type:'button',disabled:busy,onClick:()=>read(page.next)},t('contribution.more')):null);
}
interface RemoteView {state:'available'|'unknown'|'offline';total:number|null;code:string|null;notes:Record<string,string>}
async function fetchRemoteRecords(signal:AbortSignal):Promise<RemoteView> {
  const response=await usageFetch('api/hanamesh/usage/panel/remote',{method:'GET',credentials:'same-origin',cache:'no-store',signal});
  if(!response.ok)throw new Error('REMOTE_UNAVAILABLE');
  const value=await readJson(response).catch(()=>{throw new Error('REMOTE_UNAVAILABLE');});
  if(!object(value)||!['available','unknown','offline'].includes(value.state as string))throw new Error('REMOTE_UNAVAILABLE');
  const notes:Record<string,string>={};
  if(Array.isArray(value.events))for(const event of value.events)if(object(event)&&typeof event.eventId==='string'&&object(event.hostNote)&&typeof event.hostNote.code==='string')notes[event.eventId]=event.hostNote.code;
  return {state:value.state as RemoteView['state'],total:Number.isSafeInteger(value.total)?value.total as number:null,code:typeof value.code==='string'?value.code:null,notes};
}
const localTime=(iso:string)=>{const date=new Date(iso);return Number.isNaN(date.getTime())?iso:date.toLocaleString(language());};
const clockTime=(iso:string)=>{const date=new Date(iso);return Number.isNaN(date.getTime())?iso:date.toLocaleTimeString(language(),{hour:'2-digit',minute:'2-digit'});};

/** Status filter chips of the records table; "sent" covers the server's first receipt and its duplicate receipt. */
export const usageStatusFilters=['all','sent','pending','rejected'] as const;
/** Filter only the already-read local page by upload status. Unknown uploads never become successes. */
export function visibleUsageRows(rows:readonly UsageRecordRow[],status:string):UsageRecordRow[] {
  return rows.filter(row=>status==='all'||row.upload===status||(status==='sent'&&row.upload==='duplicate'));
}
/** Core's owner contract for HanaMesh page tabs (structural subset; Core owns consent and its review dialog). */
export interface UsageTabOwner {requestConsent?(state:'granted'|'withheld'):Promise<boolean>}
/** The person's view of their usage records. Reading never collects, uploads or resends anything. */
export function UsageRecords({revision=0,requestConsent,onChanged}:{revision?:number;requestConsent?:UsageTabOwner['requestConsent'];onChanged?:()=>void}) {
  useLocale();
  const [snapshot,setSnapshot]=useState<UsageRecordsSnapshot|null>(null);
  const [error,setError]=useState<string|null>(null);
  const [notes,setNotes]=useState<Record<string,string>>({});
  const [consentBusy,setConsentBusy]=useState(false);
  const [status,setStatus]=useState<typeof usageStatusFilters[number]>('all');
  useEffect(()=>{
    const controller=new AbortController();setError(null);setNotes({});
    // With consent, also read the server's listing once so stored rows can carry its notes (e.g. official plugin, no points).
    void fetchUsageRecords(controller.signal).then(value=>{
      if(controller.signal.aborted)return;setSnapshot(value);
      if(value.consent==='granted'&&value.outbox.state!=='offline')void fetchRemoteRecords(controller.signal).then(remote=>{if(!controller.signal.aborted)setNotes(remote.notes);},()=>{});
    },()=>{if(!controller.signal.aborted){setSnapshot(null);setError('USAGE_PANEL_UNAVAILABLE');}});
    return ()=>controller.abort();
  },[revision]);
  if(error!==null)return h('p',{role:'alert','data-hanamesh-usage-records':'unavailable'},t('records.unavailable'));
  if(snapshot===null)return h('p',{role:'status','data-hanamesh-usage-records':'loading'},t('common.loading'));
  const granted=snapshot.consent==='granted';
  // Core owns consent: the switch asks Core (its own review dialog) and re-reads after a confirmed change.
  const canSwitch=snapshot.core==='present'&&typeof requestConsent==='function'&&!consentBusy;
  const toggle=async()=>{
    if(!canSwitch)return;setConsentBusy(true);
    try{if(await requestConsent!(granted?'withheld':'granted'))onChanged?.();}finally{setConsentBusy(false);}
  };
  const rows=visibleUsageRows(snapshot.rows,status);
  const o=snapshot.outbox;
  return h('div',{'data-hanamesh-usage-records':'ready',className:'hm-usage-stack'},
    h('section',{className:'hm-usage-card'},
      h('div',{className:'hm-usage-switch'},
        h('div',null,h('h2',{id:'hm-usage-switch-title'},t('switch.title')),h('p',null,snapshot.core!=='present'?t('consent.noCore'):t('switch.body'))),
        h('button',{type:'button',role:'switch','aria-checked':granted,'aria-labelledby':'hm-usage-switch-title','data-hanamesh-usage-consent':snapshot.consent,disabled:!canSwitch,onClick:()=>void toggle(),className:'hm-usage-toggle'},h('span',{'aria-hidden':true}))),
      granted?h('p',{role:'status','data-hanamesh-usage-outbox':o.state},uploadStatus(o)):h('div',null,h('b',null,t('empty.offTitle')),h('p',null,t('empty.offBody'))),
      granted?h('dl',{className:'hm-usage-metrics'},...[['total',snapshot.total],['received',o.sent+o.duplicate],['pending',o.pending],['rejected',o.rejected]].map(([key,count])=>
        h('div',{key},h('dt',null,t(`metric.${key}`)),h('dd',null,Number(count).toLocaleString(language())),
          key==='rejected'?h('details',null,h('summary',null,t('metric.why')),h('p',null,t('reasons.footnote'))):null))):null),
    h(PluginErrors,{granted,choice:snapshot.pluginErrors,problems:snapshot.problems}),
    granted?h(ContributionTable,{revision}):null,
    granted?h('details',{className:'hm-usage-card'},
        h('summary',null,t('detail.title',{count:snapshot.total})),
        h('div',{role:'group','aria-label':t('status.label'),className:'hm-usage-chips'},...usageStatusFilters.map(value=>h('button',{key:value,type:'button','aria-pressed':status===value,onClick:()=>setStatus(value)},t(`status.${value}`)))),
        rows.length===0?h('div',{className:'hm-usage-empty'},h('b',null,snapshot.rows.length===0?t('empty.noneTitle'):t('empty.noMatchTitle')),snapshot.rows.length===0?h('p',null,t('empty.noneBody')):null)
        :h('div',{className:'hm-usage-table'},h('table',{'aria-label':t('table.label'),className:'hm-usage-local'},
          h('thead',null,h('tr',null,h('th',null,t('table.time')),h('th',null,t('table.plugin')),h('th',null,t('table.action')),h('th',{scope:'col'},t('table.tokens')),h('th',null,t('table.status')))),
          h('tbody',null,...rows.map(row=>h('tr',{key:row.eventId,'data-hanamesh-usage-row':row.upload},
            h('td',null,localTime(row.occurredAt)),h('td',null,row.hanaRef),h('td',null,actionLabel(row.action)),
            h('td',row.action==='compute'&&row.tokens==null?{'aria-label':t('table.tokensUnavailable')}:null,
              row.tokens==null?'—':row.tokens.toLocaleString(language())),h('td',{className:`hm-usage-status-${row.upload}`},uploadText(row,notes[row.eventId],o.backfillWindowDays)))))))):null,
  );
}


const usagePageStyles=`
.hm-usage-page{box-sizing:border-box;min-width:0;color:var(--dsw-alias-label-primary,CanvasText);font:14px/1.55 var(--dsw-font-family,system-ui)}
.hm-usage-page *{box-sizing:border-box}.hm-usage-page h2{font-size:15px;margin:0}.hm-usage-page p{margin:4px 0 0;color:var(--dsw-alias-label-secondary,CanvasText)}.hm-usage-stack{display:flex;flex-direction:column;gap:12px}
.hm-usage-page button,.hm-usage-page input{font:inherit;color:inherit;max-width:100%;border:1px solid var(--dsw-alias-border-l2,#8993a5);border-radius:10px;background:var(--dsw-alias-bg-layer-2,Canvas);padding:6px 12px}.hm-usage-page button{cursor:pointer}.hm-usage-page button:disabled{opacity:.5;cursor:default}.hm-usage-page :focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#0891b2);outline-offset:2px}
.hm-usage-card{padding:16px 20px;border:1px solid var(--dsw-alias-border-l1,#8993a5);border-radius:14px;background:var(--dsw-alias-bg-layer-2,Canvas);min-width:0}.hm-usage-switch{display:flex;align-items:center;justify-content:space-between;gap:16px}
.hm-usage-page .hm-usage-toggle{flex:none;position:relative;width:40px;height:22px;padding:0;border-radius:999px;border:0;background:var(--dsw-alias-border-l2,#8993a5)}.hm-usage-toggle span{position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-bg-base,Canvas);transition:left .15s}.hm-usage-page .hm-usage-toggle[aria-checked=true]{background:var(--dsw-alias-brand-primary,#0891b2)}.hm-usage-toggle[aria-checked=true] span{left:21px}
.hm-usage-muted{font-size:12px;color:var(--dsw-alias-label-tertiary,CanvasText)}
.hm-usage-chips{display:flex;gap:6px;flex-wrap:wrap;margin:12px 0}.hm-usage-page .hm-usage-chips button{border-radius:999px;padding:3px 12px;font-size:13px;background:transparent}.hm-usage-page .hm-usage-chips button[aria-pressed=true]{border-color:var(--dsw-alias-brand-primary,#0891b2);color:var(--dsw-alias-brand-primary,#0891b2)}
.hm-usage-table{overflow:auto}.hm-usage-page table{border-collapse:collapse;width:100%;font-size:13px}.hm-usage-page th{text-align:left;color:var(--dsw-alias-label-tertiary,CanvasText);font-weight:500;background:var(--dsw-alias-bg-layer-1,Canvas)}.hm-usage-page th,.hm-usage-page td{padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l1,#8993a5);overflow-wrap:anywhere}.hm-usage-status-sent,.hm-usage-status-duplicate{color:var(--dsw-alias-state-success-primary,#16a34a)}
.hm-usage-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(115px,1fr));gap:12px;margin:12px 0 0}.hm-usage-metrics dd{margin:0;font-size:20px;font-weight:600}.hm-usage-page summary{cursor:pointer}.hm-usage-local :is(td,th):is(:nth-child(1),:nth-child(3)){white-space:nowrap}
.hm-usage-empty{padding:28px 12px;text-align:center;display:grid;justify-items:center;gap:6px}
@media(max-width:640px){.hm-usage-card{padding:14px}.hm-usage-page table{min-width:620px}.hm-usage-page th,.hm-usage-page td{padding:8px 6px}}`;

/** The usage tab of Core's HanaMesh page (Core passes its owner props). */
export function UsagePanel({requestConsent}:UsageTabOwner={}) {
  useLocale();
  const [revision,setRevision]=useState(0);
  return h('section',{'aria-label':t('page.label'),className:'hm-usage-page',lang:language()},
    h('style',null,usagePageStyles),
    h(UsageRecords,{revision,...(typeof requestConsent==='function'?{requestConsent}:{}),onChanged:()=>setRevision(value=>value+1)}),
  );
}

/** Usage-owned strict wire codecs implement Typert's documented schema parse seat. */
function requestCodec(method:string):import('@deepseek-ai/dsh-typert-protocol').TypertCodec {
  return {mode:'strict',typeSymbol:`hanamesh-usage/${method}Request`,create:()=>({parse(value:unknown){
    if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('USAGE_PAGE_INVALID_REQUEST');
    const item=value as Record<string,unknown>;
    if(method==='issue'){
      if(Object.keys(item).sort().join('|')!=='entryId|moduleName|surface'||typeof item.entryId!=='string'||typeof item.moduleName!=='string'
        ||!['main','settings.section','plugins.bundle.config','plugins.row.config'].includes(item.surface as string))throw new Error('USAGE_PAGE_INVALID_REQUEST');
      return {entryId:item.entryId,moduleName:item.moduleName,surface:item.surface};
    }
    if(Object.keys(item).join('|')!=='credential'||typeof item.credential!=='string')throw new Error('USAGE_PAGE_INVALID_REQUEST');
    return {credential:item.credential};
  }})};
}
export const pagesContribution:import('@deepseek-ai/dsh-typert-protocol').TypertRemoteContribution={
  package:'@hanamesh/usage',descriptors:['issue','presented'].map(method=>({
    id:`hanamesh-usage#hanameshUsagePages/${method}`,service:'hanameshUsagePages',namespace:'hanameshUsagePages',method,
    invocation:{kind:'direct'},parameters:[{name:'request',wire:'request',source:'json',codec:requestCodec(method)}],result:{mode:'src-json'},
  })),
};
function slotOwner(caller:unknown):{entryId:string;moduleName:string}|null {
  const seen=new Set();
  for(let fiber=(caller as {fiber?:any})?.fiber;fiber&&!seen.has(fiber);fiber=fiber.parent?.fiber){
    seen.add(fiber);const entry=fiber.entry;if(!entry)continue;
    if(typeof entry.id!=='string'||typeof entry.options?.name!=='string'||entry.options.group)return null;
    return {entryId:entry.id,moduleName:entry.options.name};
  }
  return null;
}
/** Observe committed DOM, preserving component props and framework-owned registration. */
function presentedPage(component:import('react').ComponentType<any>,source:PageSource,remote:()=>PagesRemote,enabled:()=>boolean){
  return function UsagePresentedPage(props:object){
    const element=useRef<HTMLDivElement|null>(null);
    const claim=useRef<Promise<IssueResult|null>|null>(null);
    const sent=useRef(false);
    useEffect(()=>{
      let mounted=true;
      const observer=new MutationObserver(check);
      function check(){
        if(!mounted||!enabled()||sent.current||!element.current?.childNodes.length)return;
        claim.current??=remote().issue(source).then(result=>result.ok?result.value:null,()=>null);
        void claim.current.then(result=>{
          if(!mounted||!enabled()||sent.current||result?.disposition!=='issued'||typeof result.credential!=='string')return;
          sent.current=true;observer.disconnect();
          void remote().presented({credential:result.credential}).catch(()=>{});
        });
      }
      if(element.current)observer.observe(element.current,{childList:true,subtree:true});
      check();
      return ()=>{mounted=false;observer.disconnect();};
    });
    return h('div',{ref:element,style:{display:'contents'}},h(component,props));
  };
}
/** Install before awaiting Remote mounting, so concurrent slot registrations are captured. */
export async function apply(ctx:ClientContext):Promise<void> {
  let closed=false;
  // Optional: DSH without the locale service keeps the zh dictionary (as Market does). Never awaited, so it never blocks.
  void ctx.inject(['locale'],scoped=>{
    const face=scoped.locale;if(!face)return;
    scoped.effect(()=>face.register(LOCALE_NS,usageMessages));
    scoped.effect(()=>{locale=face;notifyLocale();const stop=face.subscribe(notifyLocale);return ()=>{stop();if(locale===face){locale=null;notifyLocale();}};});
  });
  let pagesContext:ClientContext|null=null;
  const stop=ctx.on('internal/get',(caller,name,_error,next)=>{
    const service=next();
    if(closed||name!=='slots'||!service||typeof (service as {register?:unknown}).register!=='function')return service;
    return new Proxy(service as object,{get(target,key){
      const member=Reflect.get(target,key,target);
      if(key!=='register'||typeof member!=='function')return typeof member==='function'?member.bind(target):member;
      return (options:{name?:string},component:import('react').ComponentType<any>)=>{
        const owner=slotOwner(caller);
        const body=!closed&&owner&&['main','settings.section','plugins.bundle.config','plugins.row.config'].includes(options?.name??'')
          ?presentedPage(component,{...owner,surface:options.name!},()=>pagesContext!.remote.hanameshUsagePages,()=>!closed&&pagesContext!==null):component;
        return Reflect.apply(member,target,[options,body]);
      };
    }});
  });
  ctx.effect(()=>()=>{closed=true;stop();});
  try {await ctx.effect(async()=>await ctx.remote.$mount(pagesContribution));}
  catch(error){closed=true;stop();throw error;}
  if(closed)return;
  // $mount creates the namespace. Declare its dependency in a child fiber only
  // afterwards; accessing it through the outer remote inject is prohibited.
  await ctx.inject(['remote.hanameshUsagePages','slots'],scoped=>{
    pagesContext=scoped;
    scoped.effect(()=>()=>{if(pagesContext===scoped)pagesContext=null;});
    // One HanaMesh entry (owner 12-02): the records are the `usage` tab of Core's HanaMesh page, not a sidebar entry of their own.
    // The label is read when Core lists its tabs, so it follows the DSH language.
    scoped.slots.inject('hanamesh.tab',()=>scoped.slots.register({name:'hanamesh.tab',id:'usage',order:20,get label(){return t('nav.label');}},UsagePanel));
  });
}
