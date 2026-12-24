// @ts-check
import { UsageError } from '../core/privacy.js';
import { DEFAULT_EVENT_RETENTION_DAYS, DEFAULT_QUERY_LIMIT, validateRetentionDays, validateQueryLimit } from '../core/policy.js';

/** @param {import('./contracts.js').Config} config @returns {Required<import('./contracts.js').Config>} */
export function resolveConfig(config) {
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
  return resolved;
}
