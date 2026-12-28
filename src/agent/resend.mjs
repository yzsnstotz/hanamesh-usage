/** When a record whose upload did not end in a receipt is sent again.
 * The website keeps one durable receipt per device and event id and answers a repeat of the same signed bytes with "duplicate",
 * so the same bytes may be sent again after any outcome, including a commit nobody saw. Nothing here ever signs a new event. */
const MINUTE=60_000,HOUR=60*MINUTE;
const RECORD_MAX=HOUR,SENDER_MAX=15*MINUTE,RETRY_AFTER_MAX=HOUR;
/** Records left by versions without a schedule start again somewhere in the next half hour, not all at the update. */
const LEGACY_SPREAD=30*MINUTE;
/** Per round, after the new records. A long backlog drains slowly and leaves room for others behind the same address. */
export const RESENDS_PER_ROUND=10;
/** Sign-in and permission answers can be temporary (a wrong clock, a filter in front of the website), but they are not asked for
 * ever: a record ends after this many of them, no sooner than a day after the first. Outages in between do not count. */
export const ACCOUNT_REFUSALS=8,ACCOUNT_GRACE=24*HOUR;

const double=(attempts,max)=>Math.min(MINUTE*2**Math.min(attempts-1,20),max);
const spread=(ms,random)=>Math.round(ms*(1+random()*0.2));
// A stored time further away than any wait we set means the clock moved: do not wait for it.
const passed=(at,now)=>!Number.isSafeInteger(at)||at<=now||at>now+2*HOUR;

export const unsettled=delivery=>delivery?.state==='unconfirmed';
const legacy=delivery=>unsettled(delivery)&&!delivery.retry;
export const sendable=(delivery,now)=>!delivery||(unsettled(delivery)&&!legacy(delivery)&&passed(delivery.retry.nextAt,now));
export const scheduleLegacy=(delivery,now,random)=>legacy(delivery)?{...delivery,retry:{attempts:0,nextAt:now+Math.round(random()*LEGACY_SPREAD)}}:null;

/** Stored before the request leaves. A process killed from here on finds a schedule, not a dead record. */
export function attempt(delivery,now,random){
  const attempts=(delivery?.retry?.attempts??0)+1;
  return {state:'unconfirmed',code:'UPLOAD_ATTEMPT_UNCONFIRMED',retry:{...delivery?.retry,attempts,nextAt:now+spread(double(attempts,RECORD_MAX),random)}};
}

/** What a failed request says about its record: the delivery to store and whether the whole sender should pause. */
export function afterFailure(error,sent,now){
  const {status}=error,code=/^[A-Z][A-Z0-9_]{0,79}$/.test(error.message)?error.message:'UPLOAD_FAILED';
  if(!(status>=400))return {delivery:sent,pause:true}; // No answer, or one we cannot read: it may be stored.
  if(status>=500||[408,425,429].includes(status))return {delivery:error.durability==='unconfirmed'?sent:{...sent,code},pause:true};
  const event=error.readable&&([400,409,413,415,422].includes(status)||['USAGE_SIGNATURE_INVALID','USAGE_DEVICE_REVOKED'].includes(code));
  const refused=(sent.retry.refused??0)+1,refusedAt=Number.isSafeInteger(sent.retry.refusedAt)&&sent.retry.refusedAt<=now?sent.retry.refusedAt:now;
  if(event||(refused>=ACCOUNT_REFUSALS&&now-refusedAt>=ACCOUNT_GRACE))return {delivery:{state:'rejected',code},pause:!event};
  return {delivery:{...sent,code,retry:{...sent.retry,refused,refusedAt}},pause:true};
}

export const paused=(pause,now)=>Boolean(pause)&&Number.isSafeInteger(pause.until)&&!passed(pause.until,now);
export function nextPause(pause,error,now,random){
  const failures=(Number.isSafeInteger(pause?.failures)?pause.failures:0)+1;
  const asked=Number.isFinite(error.retryAfterMs)?Math.min(Math.max(error.retryAfterMs,0),RETRY_AFTER_MAX):0;
  return {failures,until:now+spread(Math.max(asked,double(failures,SENDER_MAX)),random),code:/^[A-Z][A-Z0-9_]{0,79}$/.test(error.message)?error.message:'UPLOAD_FAILED'};
}
