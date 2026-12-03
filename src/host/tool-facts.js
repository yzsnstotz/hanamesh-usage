// @ts-check
import { ownerOf } from './command-facts.js';

/** @typedef {import('@deepseek-ai/dsh-session').Session} Session */
/** @typedef {{entryId:string,moduleName:string}} Owner */
/** @typedef {{turn:number,step:number,name:string,seq:number,owner:Owner|null}} Call */
/** @typedef {{turn:number,owners:Map<string,Owner>}} Turn */

/** Bind an actual installed definition's invocation to the native call/result pair. */
export function mountToolFacts(
  /** @type {import('@deepseek-ai/cordis').Context} */ ctx,
  /** @type {()=>number} */ consentEpoch,
  /** @type {number} */ maxPending,
) {
  /** @type {Map<Session,{epoch:number,turn:Turn,calls:Map<string,Call>}>} */
  const sessions = new Map();
  let closed = false;
  const stopRegistration = ctx.on('internal/get', (caller, name, _error, next) => {
    const service = next();
    if (closed || name !== 'tools' || !service || typeof service.register !== 'function') return service;
    return new Proxy(service, {
      get(target, key) {
        const member = Reflect.get(target, key, target);
        if (key !== 'register' || typeof member !== 'function') return typeof member === 'function' ? member.bind(target) : member;
        return (/** @type {any} */ definition) => {
          const owner = ownerOf(caller);
          if (closed || !owner || typeof definition?.execute !== 'function') return Reflect.apply(member, target, [definition]);
          const execute = definition.execute;
          const wrapped = { ...definition, execute: function(/** @type {unknown} */ args, /** @type {any} */ exec) {
            const active = sessions.get(exec?.agent?.session);
            const call = active?.calls.get(exec?.callId);
            if (!closed && active?.epoch === consentEpoch() && call && call.name === exec.name && !exec.parent) call.owner = owner;
            return Reflect.apply(execute, this, [args, exec]);
          }};
          return Reflect.apply(member, target, [wrapped]);
        };
      },
    });
  });
  const stopDisposed = ctx.on('session/disposed', session => { sessions.delete(session); });
  return {
    /** @param {Session} session @param {import('@deepseek-ai/dsh-session').SessionEvent} event */
    observe(session, event) {
      const epoch = consentEpoch();
      if (closed || !epoch || !session.isOwnSeq(event.seq)) return undefined;
      if (event.type === 'turn/start') {
        if (sessions.has(session) || sessions.size < maxPending) {
          sessions.set(session, {epoch, turn:{turn:event.data.turn, owners:new Map()}, calls:new Map()});
        }
        return undefined;
      }
      const active = sessions.get(session);
      if (!active || active.epoch !== epoch) return undefined;
      switch (event.type) {
        case 'tool/call': {
          const {turn, step, callId, name} = event.data;
          if (turn === active.turn.turn && !active.calls.has(callId) && active.calls.size < maxPending) {
            active.calls.set(callId, {name, step, turn, seq:event.seq, owner:null});
          }
          break;
        }
        case 'tool/result': {
          const {turn, step, message} = event.data;
          const call = active.calls.get(message.toolCallId);
          if (!call || call.turn !== turn || call.step !== step || call.seq >= event.seq || !event.sourceEventSeqs?.includes(/** @type {import('@deepseek-ai/dsh-session').SessionSeq} */(call.seq))) break;
          active.calls.delete(message.toolCallId);
          if (message.isError === false && call.owner) active.turn.owners.set(call.owner.entryId, call.owner);
          break;
        }
        case 'turn/end':
          if (event.data.turn !== active.turn.turn) break;
          sessions.delete(session);
          return active.turn.owners.size ? {seq:event.seq, epoch, owners:[...active.turn.owners.values()]} : undefined;
      }
      return undefined;
    },
    reset() { sessions.clear(); },
    close() { closed = true; stopRegistration(); stopDisposed(); sessions.clear(); },
  };
}
