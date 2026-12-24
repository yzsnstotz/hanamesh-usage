import type { Context } from '@deepseek-ai/cordis';
import type { Config } from './contracts.js';
export type { Config, UsagePolicy, HealthSnapshot, RecordInput, RecordResult, UsageService, PanelEvent, PanelSnapshot, RemoteEvent, RemoteSnapshot, CollectionObservation } from './contracts.js';
export declare const name: 'hanamesh-usage';
export declare function apply(ctx: Context, config?: Config): Promise<void>;
