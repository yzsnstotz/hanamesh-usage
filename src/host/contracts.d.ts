import type { Filter, QueryResult, UploadState, UsageEvent, UsageReceipt } from '../core/index.js';
import type { ContributionPage } from './contribution-page.js';
import type {} from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-session-persistence';
export interface Config {
  maxRecords?: number;
  maxPending?: number;
  allowExport?: boolean;
  maxEvents?: number;
  /** Legacy config input; the effective interval comes from GET /v1/usage/settings after consent. */
  uploadIntervalMs?: number;
  uploadBatchSize?: number;
  inventoryIntervalMs?: number;
  /** Terminal events only, default 90 days; pending events remain until sent/withdrawn. */
  eventRetentionDays?: number;
  /** Default for declaration/event queries (1–1000), default 100; caller limit overrides. */
  queryLimit?: number;
}
export interface PanelEvent {
  eventId:string; deviceId:string; hanaRef:string; action:UsageEvent['action']; occurredAt:string;
  source:UsageEvent['source']; tokens?:number|null; sourcePlugin:string|null; evidenceRef:string|null;
  signature:{state:'success'|'failure'|'unknown';code:string|null}; upload:UsageEvent['upload'];
}
/** `host`: what DSH said when its version is outside the plugin's range; `tooOld` only when updating DSH is the fix. */
export interface SkippedPlugin {name:string|null;reason:string;host?:{required:string;running:string;tooOld:boolean}}
/** `available` is false when the server asks for another explanation version. `confirmed` includes the usage consent.
 * `stopping`: switched off and nothing is sent, but the unsent reports are not removed from this computer yet. */
export interface PluginErrorState {available:boolean;noticeVersion:string;confirmed:boolean;stopping:boolean}
export interface UsagePolicy {eventRetentionDays:number;queryLimit:number;maxQueryLimit:number}
export interface PanelSnapshot {
  policy:UsagePolicy;
  subject:{deviceId:string|null;principalId:string|null;reason:string|null};
  consent:HealthSnapshot['consent'];core:HealthSnapshot['core'];
  total:number;events:PanelEvent[];outbox:HealthSnapshot['outbox'];failures:Record<string,number>;
  withdrawal:HealthSnapshot['withdrawal'];
  inventory:HealthSnapshot['inventory'];filtered:HealthSnapshot['filtered'];
  pluginErrors:PluginErrorState;
}
/** rc.7：`sourceHanaRef` / `targetRef` / `receipt` 可选；`receipt` 只允许配 `action:'use'`。 */
export interface RecordInput { hanaRef:string; action:'open'|'use'; occurredAt?:string; idempotencyKey:string; sourcePlugin:string; sourceHanaRef?:string|null; targetRef?:string|null; receipt?:UsageReceipt|null }
export interface RecordResult { disposition:'recorded'|'duplicate'|'withheld'|'rejected'; eventId?:string; code?:string }
export interface SharedUsageSettings {version:number;uploadIntervalMs:number;catalogRefreshMs:number;backfillWindowDays:number;countUnconfirmedCalls:boolean;computeMaxTokensPerEvent?:number}
export interface HealthSnapshot {
  pending:number;
  recoveryComplete:boolean;
  failures:Record<string,number>;
  consent:'granted'|'withheld'|'unknown';
  core:'present'|'absent'|'incompatible';
  deviceId:string|null;
  outbox:{state:'idle'|'uploading'|'backoff'|'offline'|'stopped'|'unconfirmed';pending:number;sent:number;duplicate:number;rejected:number;lastUploadAt:string|null;nextAttemptAt:string|null;lastError:string|null;uploadIntervalMs:number|null;settings:SharedUsageSettings|null};
  withdrawal:{requestedAt:string;deviceId:string;state:'pending'|'sent'|'offline'|'unconfirmed';attempts:number;deletedEvents:number|null;lastError:string|null}|null;
  inventory:{available:boolean;source:'plugin-manager'|'none';lastScanAt:string|null;lastError:string|null;failureKind:string|null;skipped:SkippedPlugin[];detail:{package:string;serviceKey:string;methods:string[]}|null};
  filtered:{commands:number;pages:number};
}
/** `hostNote`: the server's optional note on a stored event (C-USAGE, e.g. USAGE_POINTS_SCORING_DISABLED for official plugins); null when absent. */
export interface RemoteEvent { eventId:string; hanaRef:string; action:UsageEvent['action']; occurredAt:string; receivedAt:string; hostNote:{code:string}|null }
/** This device's server records, read through the public device-signed route. `total` is null unless `state` is available. */
export interface RemoteSnapshot {
  state:'available'|'unknown'|'offline'; deviceId:string|null; total:number|null; events:RemoteEvent[];
  code:'CORE_UNAVAILABLE'|'DEVICE_UNAVAILABLE'|'SERVER_ORIGIN_UNAVAILABLE'|'REMOTE_UNAUTHORIZED'|'REMOTE_UNAVAILABLE'|'REMOTE_RESPONSE_INVALID'|null;
  httpStatus:number|null; checkedAt:string;
}
export type { ContributionPage } from './contribution-page.js';
export interface UsageService {
  observeCollection(): Promise<CollectionObservation>;
  /** Read-only, user-triggered: never writes local state and never collects. */
  remote(): Promise<RemoteSnapshot>;
  contributions(cursor:string|null, signal?:AbortSignal): Promise<ContributionPage|null>;
  query(filter?: Filter): QueryResult;
  export(filter?: Filter): QueryResult;
  events(filter?: {state?: UploadState; limit?: number; after?: string}): {total:number;events:UsageEvent[]};
  record(input: RecordInput): Promise<RecordResult>;
  health(): HealthSnapshot;
  panel(): PanelSnapshot;
  /** One failed install, upgrade, load, upload or link. Only listed codes are kept; without the person's confirmation nothing is. Never throws. */
  reportPluginError(input:{errorCode:string;stage:string;hanaId?:string}): Promise<boolean>;
  /** The person's own choice on the Usage page: the explanation version just read, or null to stop and clear. */
  choosePluginErrors(noticeVersion:string|null): Promise<PluginErrorState>;
  drain(): Promise<void>;
  reconcile(): Promise<void>;
}
export interface CollectionObservation {
  state:'processed'|'failed';code:null|'COLLECTION_FAILED'|'USAGE_UNAVAILABLE';through:number|null;
  events:{eventId:string;delivery:'pending'|'confirmed'|'rejected'|'unconfirmed'|'withdrawn';code:string|null}[];
  health:HealthSnapshot|null;
}
declare module '@deepseek-ai/cordis' { interface Context { hanameshUsage: UsageService } }
