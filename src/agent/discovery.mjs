import {requestJSON} from './runtime.mjs';

const dimensions = ['usefulness','onboarding','documentation','maintenance','safety'];
const channels = ['claude','codex','dsh','hanamesh'];
const namePart = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const text = value => typeof value === 'string' ? value : null;

function web(r, path) {
  return requestJSON(r.config.websiteOrigin, path, {}, r.config.requestTimeoutMs);
}
function host(r, path) {
  return requestJSON(r.config.serverOrigin, path, {}, r.config.requestTimeoutMs);
}
async function optional(read) {
  try { return {value:await read(), code:null}; }
  catch (error) { return {value:null, code:/^[A-Z][A-Z0-9_]{0,79}$/.test(error?.message) ? error.message : 'CATALOG_READ_FAILED'}; }
}

function installCommands(plugin) {
  if (!plugin || typeof plugin.pluginId !== 'string' || typeof plugin.installation?.marketplaceUrl !== 'string') return [];
  const id = plugin.pluginId;
  const parts = id.split('@');
  const market = plugin.installation.marketplaceUrl;
  let url;
  try { url = new URL(market); } catch { return []; }
  if (parts.length !== 2 || parts[0] !== plugin.pluginName || !parts.every(part => namePart.test(part)) ||
      url.protocol !== 'https:' || url.username || url.password || /[\s\p{Cc}]/u.test(market)) return [];
  if (plugin.channel === 'claude') {
    const source = market.startsWith('https://github.com/') ? market.slice('https://github.com/'.length) : market;
    return ['claude', '/plugin marketplace add ' + source, '/plugin install ' + id];
  }
  // Antigravity install methods come from the catalog contract once Indexer publishes them; no command is guessed here.
  if (plugin.channel !== 'codex') return [];
  const quoted = "'" + market.replaceAll("'", "'\\''") + "'";
  return ['codex plugin marketplace add ' + quoted, 'codex plugin add ' + id];
}

async function card(r, item, detail = false) {
  if (typeof item?.displayName !== 'string' || typeof item.hanaId !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(item.hanaId)) throw new Error('CATALOG_RESPONSE_INVALID');
  const id = encodeURIComponent(item.hanaId);
  const [install, discover, popularity] = await Promise.all([
    optional(async () => {
      const value = await web(r, '/api/v1/agent-plugins/' + id);
      if (value?.schemaVersion !== 1 || !Array.isArray(value.plugins)) throw new Error('CATALOG_INSTALL_RESPONSE_INVALID');
      return value.plugins;
    }),
    optional(async () => {
      const value = await host(r, '/v1/indexer/discovery/hanas/' + id);
      if (value?.hanaId !== item.hanaId) throw new Error('CATALOG_DISCOVERY_RESPONSE_INVALID');
      return value;
    }),
    optional(async () => {
      const value = await host(r, '/v1/custody/hanas/' + id + '/popularity');
      if (value?.hanaId !== item.hanaId || !['available','no-data'].includes(value.status)) throw new Error('CATALOG_HEAT_RESPONSE_INVALID');
      return value;
    }),
  ]);
  const plugin = install.value?.find(row => row?.channel === r.host.channel);
  const rating = discover.value?.rating;
  const initial = discover.value?.score;
  const mainRating = finite(rating?.total) ?? finite(discover.value?.ratingSummary?.total);
  const initialScore = !['insufficient','pending'].includes(initial?.status) ? finite(initial?.displayTotal) : null;
  const score = mainRating !== null ? {kind:'rated', value:mainRating} : initialScore !== null ? {kind:'initial', value:initialScore} : null;
  if (score && detail && rating?.dimensions) {
    score.dimensions = Object.fromEntries(dimensions.map(key => [key, finite(rating.dimensions[key]?.score)]));
  }
  const supported = [
    ...(Array.isArray(item.channels) ? item.channels : (Array.isArray(item.installMethods) ? item.installMethods.map(row => row?.channel) : [])),
    ...(install.value ?? []).map(row => row?.channel),
  ];
  const usage = popularity.value;
  return {hanaId:item.hanaId, name:item.displayName, summary:text(item.summary?.zh) ?? text(item.summary?.en),
    supportedHosts:[...new Set(supported.filter(channel => channels.includes(channel)))],
    installCommands:item.listingStatus === 'delisted' || item.mergedInto ? [] : installCommands(plugin),
    websiteUrl:new URL('/hana/' + encodeURIComponent(item.mergedInto && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(item.mergedInto) ? item.mergedInto : item.hanaId), r.config.websiteOrigin).href,
    score, usage:usage ? {state:usage.status, users30d:finite(usage.users30d), uses30d:finite(usage.uses30d), asOf:text(usage.asOf)} : null,
    unavailable:[install.code, discover.code, popularity.code].filter(Boolean)};
}

export async function search(r, {query, page = 1}) {
  const params = new URLSearchParams({q:query.trim(), page:String(page), limit:'6', channel:r.host.channel, claimStatus:'live'});
  const data = await web(r, '/api/v2/hanas?' + params);
  if (!Array.isArray(data?.items) || data.items.length > 6 || !Number.isSafeInteger(data.totalPages) || data.totalPages < 0) {
    throw new Error('CATALOG_RESPONSE_INVALID');
  }
  return {page, nextPage:page < data.totalPages ? page + 1 : null, plugins:await Promise.all(data.items.map(item => card(r, item)))};
}

export async function plugin(r, {hanaId}) {
  const value = await web(r, '/api/v2/hanas/' + encodeURIComponent(hanaId));
  if (value?.hanaId !== hanaId) throw new Error('CATALOG_RESPONSE_INVALID');
  return card(r, value, true);
}
