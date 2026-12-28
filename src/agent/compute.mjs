import {splitComputeUsage} from '../core/compute.js';
import {computeEventForTurn, computeSigningJSON, computeTokensForCap, maxComputeTokensPerEvent} from '../core/compute-event.js';
import {hostContext} from './runtime.mjs';
import {readComputeTurns} from './transcript.mjs';
import {sendable} from './resend.mjs';

const received = row => row.delivery?.state === 'sent' || row.delivery?.state === 'duplicate';

export async function collectAgentCompute(r, {eligible, consentId, deviceId, active, send, maxTokens, now, cutoff}) {
  if (!r.host?.home || !Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > maxComputeTokensPerEvent) return;
  const stored = await r.store.computeRows();
  const frozen = new Set(stored.map(turn => turn.turnKey));
  const assigned = new Set(stored.flatMap(turn => turn.factIds ?? []));
  const candidates = new Map(eligible.map(row => [row.factId,row]));
  const sources = new Map();
  for (const row of await r.store.rows()) {
    const locator = row.transcript;
    const candidate = candidates.get(row.factId);
    if (!locator || !candidate || assigned.has(row.factId)) continue;
    let source = sources.get(locator.sessionKey);
    if (!source) {
      source = {channel:row.channel,locator, calls:new Map(), stoppedAt:null};
      sources.set(locator.sessionKey,source);
    }
    if (source.locator.path === null && locator.path !== null) source.locator = locator;
    source.calls.set(row.factId,{...row,hanaRef:candidate.hanaRef});
    if (locator.stoppedAt && (!source.stoppedAt || locator.stoppedAt > source.stoppedAt)) source.stoppedAt = locator.stoppedAt;
  }
  for (const {channel,locator,calls,stoppedAt} of sources.values()) {
    await active();
    const wanted = channel === 'codex' ? new Set([...calls.values()].map(row => row.transcript.turnKey).filter(key => !frozen.has(key))) : calls;
    if (wanted.size === 0) continue;
    const home = channel === r.host.channel ? r.host.home : hostContext({...r.env,HANAMESH_AGENT_CHANNEL:channel}).home;
    const turns = await readComputeTurns(home,channel,locator,wanted,stoppedAt);
    for (const turn of turns) {
      const time = Date.parse(turn.occurredAt);
      if (frozen.has(turn.turnKey) || time < cutoff || time > now) continue;
      const rows = channel === 'codex'
        ? [...calls.values()].filter(row => row.transcript.turnKey === turn.turnKey)
        : [...turn.facts].map(id => calls.get(id));
      // All candidate use deliveries must be resolved before fixing the split.
      if (rows.some(row => !row.delivery || row.delivery.state === 'unconfirmed')) continue;
      const byHana = new Map();
      for (const row of rows.sort((a,b) => a.occurredAt.localeCompare(b.occurredAt) || a.factId.localeCompare(b.factId))) {
        if (!byHana.has(row.hanaRef)) byHana.set(row.hanaRef,null);
        if (received(row) && row.wire?.deviceId === deviceId && row.wire.nonce.startsWith('g' + consentId + '.')
          && row.wire.hanaRef === row.hanaRef && byHana.get(row.hanaRef) === null) byHana.set(row.hanaRef,row.wire);
      }
      const wires = [];
      for (const {hanaRef,compute} of splitComputeUsage(turn.compute,[...byHana.keys()])) {
        const use = byHana.get(hanaRef);
        if (use === null) continue;
        let event;
        try { event=computeEventForTurn(use,turn.turnKey,turn.occurredAt,compute); }
        catch(error) { if(error?.code === 'INVALID_COMPUTE_USAGE')continue; throw error; }
        if (computeTokensForCap(event.compute) > maxTokens) continue;
        await active();
        const {signature} = await r.call({operation:'sign',bytes:Buffer.from(computeSigningJSON(event),'utf8').toString('base64')});
        wires.push({...event,signature});
      }
      if (wires.length) await r.store.freezeCompute(turn.turnKey,turn.occurredAt,wires,turn.callKeys,rows.map(row=>row.factId));
    }
  }
  for (const turn of await r.store.computeRows()) {
    for (const {wire,delivery} of turn.events) {
      if (!sendable(delivery,now) || wire.deviceId !== deviceId || !wire.nonce.startsWith('g' + consentId + '.')) continue;
      if (computeTokensForCap(wire.compute) > maxTokens) continue;
      await active();
      await send(wire,value=>r.store.markCompute(turn.turnKey,wire.eventId,value),wire.eventId,delivery);
    }
  }
}
