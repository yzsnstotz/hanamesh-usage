import type { Declaration, Filter, GlobalPort, QueryResult } from './types.js';
import { UsageError, exportProjection } from './privacy.js';
import { queryRecords } from './query.js';
import { validateDeclaration, validateSnapshot } from './validate.js';
import { DEFAULT_QUERY_LIMIT, validateQueryLimit } from './policy.js';

/** Single-writer, single-domain projection. Counters are derived, never separately committed. */
export class UsageStore {
  private tail: Promise<void> = Promise.resolve();
  private closed = false;
  private readonly records = new Map<string, Declaration>();
  constructor(private readonly global: GlobalPort, private readonly maxRecords = 5000, private readonly queryLimit = DEFAULT_QUERY_LIMIT) {
    validateQueryLimit(queryLimit);
    if (!Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > 100000) throw new UsageError('INVALID_CAPACITY');
    const snapshot = global.get();
    validateSnapshot(snapshot);
    for (const record of snapshot.records) this.records.set(record.eventRef, record);
  }

  /** Only committed observations count as progress. Session logs are append-only. */
  resumeOffsets(): Map<string, number> {
    const offsets = new Map<string, number>();
    for (const { execution, provenance } of this.records.values()) {
      const id = execution.sessionId;
      offsets.set(id, Math.max(offsets.get(id) ?? 0, provenance.terminalSeq + 1));
    }
    return offsets;
  }
  get remaining(): number { return Math.max(0, this.maxRecords - this.records.size); }

  put(value: Declaration): Promise<'inserted' | 'duplicate'> {
    return this.putBatch([value]).then(([result]) => {
      if (result instanceof UsageError) throw result;
      return result!;
    });
  }

  /** Merge again at the writer edge: a live observation may have won while recovery read the source. */
  putBatch(values: readonly Declaration[]): Promise<('inserted' | 'duplicate' | UsageError)[]> {
    if (this.closed) return Promise.reject(new UsageError('STORE_CLOSED'));
    const inputs = values.map(value => {
      validateDeclaration(value);
      return structuredClone(value);
    });
    const task = this.tail.then(async () => {
      const additions = new Map<string, Declaration>();
      const results = inputs.map(input => {
        const existing = this.records.get(input.eventRef) ?? additions.get(input.eventRef);
        if (existing) {
          if (existing.provenance.terminalSeq !== input.provenance.terminalSeq || existing.terminalReason !== input.terminalReason || JSON.stringify(existing.executor) !== JSON.stringify(input.executor)) return new UsageError('SOURCE_IDENTITY_CONFLICT');
          return 'duplicate' as const;
        }
        if (additions.size >= this.remaining) return new UsageError('CAPACITY_REACHED');
        additions.set(input.eventRef, input);
        return 'inserted' as const;
      });
      if (additions.size) {
        // Do not expose an uncommitted record to queries, deduplication or the next writer.
        await this.global.set({ schemaVersion: 1, records: [...this.records.values(), ...additions.values()] });
        for (const [key, record] of additions) this.records.set(key, record);
      }
      return results;
    });
    this.tail = task.then(() => undefined, () => undefined);
    return task;
  }
  query(filter: Filter = {}): QueryResult {
    if (this.closed) throw new UsageError('STORE_CLOSED');
    return queryRecords([...this.records.values()], filter, this.queryLimit);
  }
  export(filter: Filter = {}): QueryResult {
    const result = this.query(filter);
    return { ...result, records: result.records.map(exportProjection) };
  }
  async drain(): Promise<void> { await this.tail; }
  async close(): Promise<void> { this.closed = true; await this.tail; }
}
