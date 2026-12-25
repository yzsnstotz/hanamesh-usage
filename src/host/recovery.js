// @ts-check
import { setImmediate as yieldToHost } from 'node:timers/promises';
import { UsageError, commitAfterSource, projectTerminal, validateDeclaration } from '../core/index.js';
import { HOST_VERSIONS } from './pins.js';

/**
 * Rebuild only local summaries. The single-layout file is also the checkpoint:
 * never persist a cursor ahead of its declarations or compare DSH revisions across processes.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {import('../core/index.js').UsageStore} store
 * @param {(session: import('@deepseek-ai/dsh-session').Session) => Promise<void>} observeLive
 * @param {(id: import('@deepseek-ai/dsh-session').SessionId, end: import('@deepseek-ai/dsh-session').SessionEvent<'turn/end'>) => Promise<void>} verifyTerminal
 * @param {() => boolean} closing
 * @param {(error:unknown) => void} note
 */
export async function recoverSessions(ctx, store, observeLive, verifyTerminal, closing, note) {
  await yieldToHost();
  if (closing()) return false;
  const snapshots = await ctx.sessionPersistence.list();
  const offsets = store.resumeOffsets();
  // list() has no stable order. Resume missing sessions first, then check tails for new turns.
  const unseen = snapshots.filter(s => !offsets.has(s.header.id));
  const seen = snapshots.filter(s => offsets.has(s.header.id));
  let complete = true;
  /** @type {import('../core/index.js').Declaration[]} */
  const batch = [];
  /** @param {unknown} error */
  function failed(error) { complete = false; note(error); }
  async function publish() {
    if (!batch.length) return;
    const results = await store.putBatch(batch);
    batch.length = 0;
    for (const result of results) if (result instanceof UsageError) failed(result);
  }
  // Two intermediate checkpoints for a large import, independent of the number of yields.
  const expected = Math.min(unseen.length, store.remaining);
  const halfway = expected > 128 ? Math.floor(expected / 2) : 0;
  let processed = 0;
  for (const {header:{id}} of [...unseen, ...seen]) {
    if (closing()) break;
    try {
      const live = ctx.sessions.get(id);
      if (live) await observeLive(live);
      else {
        const handle = await ctx.sessionPersistence.open(id, 'read');
        try {
          const offset = offsets.get(id) ?? 0;
          const tail = await handle.read(offset);
          const ends = tail.events.filter(end => end.type === 'turn/end' && end.seq >= handle.inheritedEventCount);
          if (ends.length) {
            // For appended turns the original request/context may precede the checkpoint.
            const { events } = offset ? await handle.read() : tail;
            /** @type {import('../core/index.js').SessionObservation} */
            const input = { sessionId:id, events, inheritedEventCount:handle.inheritedEventCount,
              ...(handle.header.parentSession ? {parentSession:handle.header.parentSession} : {}),
              sampleKind:'runtime_observation', hostVersions:HOST_VERSIONS };
            let flushed = false;
            for (const end of ends) {
              if (closing()) break;
              if (end.type !== 'turn/end') continue;
              if (batch.length >= store.remaining) throw new UsageError('CAPACITY_REACHED');
              const record = projectTerminal(input, end);
              validateDeclaration(record);
              await commitAfterSource(async () => {
                if (!flushed) { await ctx.sessionPersistence.flush(); flushed = true; }
                await verifyTerminal(id, end);
              }, async () => { batch.push(record); });
              if (batch.length % 32 === 0) await yieldToHost();
            }
          }
        } finally { await handle.close(); }
      }
    } catch (error) { failed(error); }
    processed++;
    if (processed === 64 || processed === halfway) await publish();
    if (processed % 32 === 0) await yieldToHost();
  }
  // A graceful unload commits even a partial batch. A failed set leaves the previous checkpoint intact.
  await publish();
  if (closing()) return false;
  for (const session of ctx.sessions.list()) {
    if (closing()) break;
    try { await observeLive(session); } catch (error) { failed(error); }
  }
  return complete && !closing();
}
