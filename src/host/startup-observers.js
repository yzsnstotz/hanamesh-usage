// @ts-check
import { mountCommandFacts } from './command-facts.js';
import { mountToolFacts } from './tool-facts.js';

/** @typedef {{commandId:string,phase:'succeeded',commandName:string,source:{entryId:string,moduleName:string}|null,occurredAt:number}} CommandFact */

/** Whose command or tool it is can only be seen while the plugin registers it: DSH's registries keep no owner. At start
 * other plugins register before the services Usage's files need are there, so this part waits for nothing.
 * Commands that end before Usage can write, or before Core can say whether recording is on, wait here, in memory and
 * bounded. Usage alone decides whether they are kept.
 * @param {import('@deepseek-ai/cordis').Context} ctx @param {number} maxPending */
export function mountStartupObservers(ctx,maxPending){
  // Registrations made before this point can no longer be attributed (Usage was added to a DSH that was already running).
  const late=typeof ctx.get==='function'&&ctx.get('commands')!==undefined;
  /** @type {((fact:CommandFact)=>void)|null} */let accept=null;
  /** @type {()=>number} */let epoch=()=>0;
  /** @type {CommandFact[]} */let waiting=[];
  let overflow=false;
  const commands=mountCommandFacts(ctx,fact=>{
    if(accept)accept(fact);else if(waiting.length<maxPending)waiting.push(fact);else overflow=true;
  },maxPending,late);
  const tools=mountToolFacts(ctx,()=>epoch(),maxPending);
  const stopEvents=ctx.on('session/event',(session,event)=>commands.observe(session,event));
  return {
    /** Hand over what waited, then everything as it comes. Returns whether some of it had to be dropped for lack of room.
     * @param {(fact:CommandFact)=>void} next @param {string|null|undefined} consentSince null: never changed; undefined: unknown */
    connectCommands(next,consentSince){
      const held=waiting,full=overflow;waiting=[];overflow=false;accept=next;
      // Whatever ended before recording was last switched on was not agreed to.
      const since=consentSince===null?-Infinity:Date.parse(consentSince??'');
      for(const fact of held)if(fact.occurredAt>=since)next(fact);
      return full;
    },
    disconnectCommands(){accept=null;},
    /** @param {()=>number} consentEpoch */
    connectTools(consentEpoch){
      epoch=consentEpoch;
      return {observe:tools.observe,reset:tools.reset,close(){epoch=()=>0;tools.reset();}};
    },
    close(){stopEvents();commands.close();tools.close();waiting=[];},
  };
}
