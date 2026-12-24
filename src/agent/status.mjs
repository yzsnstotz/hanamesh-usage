import {join} from 'node:path';
import {matchesCatalog} from './catalog.mjs';
import {readJSON} from './store.mjs';
import {localRecordingEnabled} from './onboarding.mjs';
import {localPending} from './notice.mjs';
import {hookTrust} from './trust.mjs';
import {skillLogStatus} from './skill-log.mjs';

export async function status(r) {
  const core=await r.call({operation:'state'});
  const catalog=await readJSON(join(r.agentHome,'catalog.json'),null);
  const rows=(await r.store.rows()).filter(row=>!catalog||Date.parse(row.occurredAt)>=Date.now()-catalog.settings.backfillWindowDays*86400000);
  const sender=await readJSON(join(r.agentHome,'sender.json'),null);
  const withdrawal=await readJSON(join(r.agentHome,'withdrawal.json'),null);
  const onboarding=await readJSON(join(r.agentHome,'onboarding.json'),null),localEnabled=await localRecordingEnabled(r,core),pending=localPending(rows,catalog?.settings);
  const classified=rows.map(row=>({...row,listed:catalog?.plugins.some(p=>matchesCatalog(row,p)) ?? null}));
  const issue=r.senderError??sender?.code??null;
  const preparation=await r.runtimePreparation?.()??null;
  const remoteInventory=await readJSON(join(r.agentHome,'remote-inventory-diagnostics.json'),{diagnostics:[]});
  const runtimeCode=preparation?(/^RUNTIME_[A-Z_]+$/.test(preparation.code??'')?preparation.code:'RUNTIME_STATE_INVALID'):'RUNTIME_READY',runtimeReady=runtimeCode==='RUNTIME_READY';
  const revoked=core.retiredDeviceId||await readJSON(join(r.agentHome,'revoked.json'),null);
  const code=revoked?'USAGE_DEVICE_REVOKED':!localEnabled?'CONSENT_WITHHELD':!runtimeReady?runtimeCode:(core.consent.state!=='granted'||core.consent.authorization!=='website')?(issue??'WEBSITE_CONSENT_REQUIRED'):!r.config.serverOrigin?'SERVER_ORIGIN_UNAVAILABLE':issue??(!catalog?'CATALOG_UNAVAILABLE':rows.some(row=>row.delivery?.state==='unconfirmed')?'UPLOAD_UNCONFIRMED':null);
  const unlink=withdrawal?.localUnlink;
  let unlinkMessage;
  if(unlink?.state==='removed')unlinkMessage='本机设备凭据已清除。可在网站设备页查看设备和用量撤回状态。需要时可让助手重新绑定本机，解绑前的记录不会补传。';
  if(unlink?.state==='pending')unlinkMessage='本机采集已停止。正在完成用量撤回及本机凭据清除。';
  if(unlink?.state==='failed')unlinkMessage='本机采集已停止。设备凭据清除未完成，请查看具名原因。';
  const nextStep=revoked?'设备已在网站解绑。请让助手重新绑定本机，再到网站同意绑定。旧记录不会补传。':unlinkMessage??(withdrawal?.state==='unconfirmed'?'本机已清除，尚未取得匹配代次的提交撤回屏障，当前保持关闭。':withdrawal?.state==='pending'?'已停止采集，远端删除等待完成；下次启动继续，完成前不能重新开启。':!localEnabled?'本机记录已关闭；原生禁用只停止执行，不代表已清理或远端撤回完成。':!runtimeReady?'运行环境尚未就绪；插件调用在本机暂存，就绪后处理。':(core.consent.state!=='granted'||core.consent.authorization!=='website')?`仅本机记录，尚未网站同意上传。${issue?'准备/核实未就绪：'+issue+'。':''}${onboarding?.state==='bound-pending-audit'?'设备已绑定，正在等待网站同意审计提交；不会上传或继续催绑定。':onboarding?.url?'请用bindingLink去网站注册/登录并一次同意绑定。':'绑定链接未就绪，请等待后台准备并查看具名原因。'}`:code?`上传未就绪：${code}；本机记录与已计分分别确认。`:sender?.bound===false?'请通过bindingLink去网站完成绑定。':catalog?.settings.countUnconfirmedCalls?'后台允许未知调用上报，成败仍为null；已上传不等于已计积分。':'收录且有可验证结果的记录按后台间隔上传；已上传不等于已计积分。');
  return {runtime:{code:runtimeCode,recordingDuringPreparation:true,preparingCallsBackfilled:true,preparationStartedAt:preparation?.startedAt??null,preparationFinishedAt:preparation?.finishedAt??null,message:runtimeReady?'运行环境已就绪；准备期间的插件调用已在本机暂存并处理。':'运行环境尚未就绪；插件调用在本机暂存，就绪后处理。'},agentProtocolVersion:core.agentProtocolVersion??1,localCollection:{enabled:localEnabled,retentionDays:catalog?.settings.backfillWindowDays??null},pendingLocal:pending,onboarding:localEnabled?onboarding:{state:'closed'},bindingLink:runtimeReady&&localEnabled&&core.consent.authorization!=='website'&&sender?.bound!==true?(onboarding?.url??null):null,consent:core.consent,deviceId:core.deviceId,configuration:r.config,settings:catalog?.settings ?? null,
    remoteInstallations:{diagnostics:remoteInventory.diagnostics,nextStep:remoteInventory.diagnostics.length?'无法读取宿主的远程插件清单。':null},
    hookTrust:await hookTrust(r.host?.channel==='codex'?(r.env ?? {}):{}),
    skillLog:await skillLogStatus(r),
    hooksObserved:rows.length>0,counts:{local:rows.length,unlisted:classified.filter(r=>r.listed===false).length,listingUnknown:classified.filter(r=>r.listed===null).length,ambiguous:rows.filter(r=>r.disposition==='ambiguous').length,unverified:rows.filter(r=>r.disposition==='unverified').length,sent:rows.filter(r=>['sent','duplicate'].includes(r.delivery?.state)).length,unconfirmed:rows.filter(r=>r.delivery?.state==='unconfirmed').length},
    records:classified.map(({factId,channel,pluginId,feature,success,observedSuccess,disposition,listed,delivery,remote})=>({factId,channel,pluginId,feature,success,observedSuccess,disposition,listed,delivery,...(remote?{remotePluginId:remote.remotePluginId,remotePluginName:remote.name}:{})})),sender,withdrawal,code,nextStep};
}
