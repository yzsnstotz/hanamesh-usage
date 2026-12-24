// @ts-check
import { resolveConfig } from './config.js';
import { mountStartupObservers } from './startup-observers.js';

// Keep this entry small, and everything heavier in usage.js: at start DSH loads all plugins at once, and one that
// registers its commands before the observers are in place cannot be told from any other.
export const name = 'hanamesh-usage';
// The exact storage-domain service key is supplied by the pinned domain plugin. Not this module's own `inject`: that
// would hold the observers back as well.
const required = ['agents','sessions','sessionPersistence','storage','storageDomain','loader'];

/** @param {import('@deepseek-ai/cordis').Context} ctx @param {import('./contracts.js').Config} [config] */
export async function apply(ctx, config = {}) {
  const resolved=resolveConfig(config),usage=import('./usage.js');
  usage.catch(()=>{}); // reported below
  const observers=mountStartupObservers(ctx,resolved.maxPending);
  try {
    const {start}=await usage;
    await ctx.inject(required,child=>start(child,resolved,observers));
  } catch (error) { observers.close();throw error; }
}
