// @ts-check
import { defineDomain } from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';
import { UsageError, isSnapshot, validateEventSnapshot, retireLegacyPendingNonces, DEFAULT_EVENT_RETENTION_DAYS, DEFAULT_QUERY_LIMIT, validateRetentionDays, validateQueryLimit, initialEventSources, validateEventSources, withEventSources, initialPluginErrors, validatePluginErrors, initialPluginErrorStop, isPluginErrorStop } from '../core/index.js';
import { createCoreLink } from './core-link.js';
import { mountUsage } from './mount.js';
import { pluginErrorFacts } from './plugin-errors.js';
import { mountCommandFacts } from './command-facts.js';

export const name = 'hanamesh-usage';
// The exact storage-domain service key is supplied by the pinned domain plugin.
export const inject = ['agents','sessions','sessionPersistence','storage','storageDomain','loader'];
/** @type {(check: (input: unknown) => boolean) => import('zod').ZodType<import('../core/index.js').Snapshot>} */
const snapshotSchema = z.custom;
/** @type {(check: (input: unknown) => boolean) => import('zod').ZodType<import('../core/index.js').EventSnapshot>} */
const eventSnapshotSchema = z.custom;
/** @type {import('../core/index.js').Snapshot} */
const initialSnapshot = { schemaVersion: 1, records: [] };
export const usageDomainSpec = defineDomain({
  name: 'hanamesh_usage', version: 1, layout: 'single', tables: {},
  global: { schema: snapshotSchema(isSnapshot), initial: initialSnapshot },
});
/** @type {import('../core/index.js').EventSnapshot} */
const initialEvents = { schemaVersion:1,events:[],withdrawal:null,inventory:{last:null} };
export const usageEventsDomainSpec = defineDomain({
  name:'hanamesh_usage_events',version:1,layout:'single',tables:{},
  global:{schema:eventSnapshotSchema(value => { try { validateEventSnapshot(value); return true; } catch { return false; } }),initial:initialEvents},
});
/** @type {(check: (input: unknown) => boolean) => import('zod').ZodType<import('../core/index.js').EventSourceSnapshot>} */
const eventSourcesSchema = z.custom;
export const usageEventSourcesDomainSpec = defineDomain({
  name:'hanamesh_usage_event_sources',version:1,layout:'single',tables:{},
  global:{schema:eventSourcesSchema(value => { try { validateEventSources(value); return true; } catch { return false; } }),initial:initialEventSources()},
});
/** @type {(check: (input: unknown) => boolean) => import('zod').ZodType<import('../core/index.js').PluginErrorSnapshot>} */
const pluginErrorsSchema = z.custom;
export const usagePluginErrorsDomainSpec = defineDomain({
  name:'hanamesh_usage_plugin_errors',version:1,layout:'single',tables:{},
  global:{schema:pluginErrorsSchema(value => { try { validatePluginErrors(value); return true; } catch { return false; } }),initial:initialPluginErrors()},
});
/** @type {(check: (input: unknown) => boolean) => import('zod').ZodType<import('../core/index.js').PluginErrorStop>} */
const pluginErrorStopSchema = z.custom;
export const usagePluginErrorStopDomainSpec = defineDomain({
  name:'hanamesh_usage_plugin_errors_stop',version:1,layout:'single',tables:{},
  global:{schema:pluginErrorStopSchema(isPluginErrorStop),initial:initialPluginErrorStop()},
});

/** @param {import('@deepseek-ai/cordis').Context} ctx @param {import('./contracts.js').Config} [config] */
export async function apply(ctx, config = {}) {
  const resolved = {
    maxRecords: config.maxRecords ?? 5000,
    maxPending: config.maxPending ?? 128,
    allowExport: config.allowExport ?? false,
    maxEvents: config.maxEvents ?? 5000,
    uploadIntervalMs: config.uploadIntervalMs ?? 60000,
    uploadBatchSize: config.uploadBatchSize ?? 200,
    inventoryIntervalMs: config.inventoryIntervalMs ?? 300000,
    eventRetentionDays: config.eventRetentionDays ?? DEFAULT_EVENT_RETENTION_DAYS,
    queryLimit: config.queryLimit ?? DEFAULT_QUERY_LIMIT,
  };
  /** @param {unknown} value @param {number} min @param {number} max */
  const integer = (value, min, max) => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
  try { validateRetentionDays(resolved.eventRetentionDays);validateQueryLimit(resolved.queryLimit); } catch { throw new UsageError('INVALID_CONFIG'); }
  if (Object.keys(config).some(k => !['maxRecords','maxPending','allowExport','maxEvents','uploadIntervalMs','uploadBatchSize','inventoryIntervalMs','eventRetentionDays','queryLimit'].includes(k))
    || typeof resolved.allowExport !== 'boolean'
    || !integer(resolved.maxRecords, 1, 100000)
    || !integer(resolved.maxPending, 1, 10000)
    || !integer(resolved.maxEvents, 1, 100000)
    || !integer(resolved.uploadIntervalMs, 5000, 3600000)
    || !integer(resolved.uploadBatchSize, 1, 200)
    || !integer(resolved.inventoryIntervalMs, 60000, 3600000)) throw new UsageError('INVALID_CONFIG');
  await ctx.effect(async () => {
    // Register before the first storage await so concurrent contributors are observed.
    /** @type {(fact:unknown)=>void} */ let consumeCommand=()=>{};
    const commandFacts=mountCommandFacts(ctx,fact=>consumeCommand(fact),resolved.maxPending);
    let domain,eventFile,sourceFile,errorFile,stopFile,coreLink;
    try {
      domain = await ctx.storage.domain.open(usageDomainSpec);
      coreLink=createCoreLink(ctx);
      const events = eventFile = await ctx.storage.domain.open(usageEventsDomainSpec);
      const sources = sourceFile = await ctx.storage.domain.open(usageEventSourcesDomainSpec);
      const eventDomain = {global:withEventSources(events.global,sources.global),close:async()=>{await Promise.all([events.close(),sources.close()]);}};
      // The domain admits historical signed nonces for reading. An unsupported old pending nonce must not
      // block the current sender or be silently re-signed; publish a visible local disposition durably first.
      const before = eventDomain.global.get(), compatible = retireLegacyPendingNonces(before);
      if (compatible !== before) await eventDomain.global.set(compatible);
      // Error reports are an extra: without their file, recording and points work as before.
      errorFile = await ctx.storage.domain.open(usagePluginErrorsDomainSpec).catch(()=>null);
      stopFile = errorFile&&await ctx.storage.domain.open(usagePluginErrorStopDomainSpec).catch(()=>null);
      const errors = errorFile, mark = stopFile;
      const errorDomain = errors&&{global:errors.global,stopMark:mark?.global??null,close:async()=>{await Promise.all([errors.close(),mark?.close()]);},facts:await pluginErrorFacts()};
      const mounted = mountUsage(ctx, domain, eventDomain, resolved, coreLink, accept=>{consumeCommand=accept;return commandFacts;}, errorDomain);
      await mounted.ready;
      return () => mounted.close();
    } catch (error) { commandFacts.close();coreLink?.close();if(stopFile)await stopFile.close();if(errorFile)await errorFile.close();if(sourceFile)await sourceFile.close();if(eventFile)await eventFile.close();if(domain)await domain.close();throw error; }
  });
}
