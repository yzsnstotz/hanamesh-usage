import {requestJSON} from './runtime.mjs';
import {refreshOnboarding} from './onboarding.mjs';
import {beginWithdrawal} from './withdraw.mjs';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const numeric = value => typeof value === 'number' && Number.isFinite(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const instant = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const safeCode = error => /^[A-Z][A-Z0-9_]{0,79}$/.test(error?.message) ? error.message : 'ACCOUNT_READ_FAILED';

async function signedRead(r, path, timeoutMs = r.config.requestTimeoutMs) {
  const headers = await r.call({operation:'signRequest', method:'GET', path:path.split('?')[0], body:null});
  return requestJSON(r.config.serverOrigin, path, {headers, cache:'no-store'}, timeoutMs);
}

const pointKinds = new Set([
  'points-install', 'points-open', 'points-use', 'points-claim-bonus',
  'points-creator-mirror', 'points-launch-initiator', 'points-compute',
]);

async function recentPoints(r, after) {
  const limit = 50;
  const deadline = performance.now() + (r.config.requestTimeoutMs ?? 10000);
  const seen = new Set(after ? [after] : []);
  const items = [];
  let cursor = after;
  while (performance.now() < deadline) {
    const query = new URLSearchParams({direction:'desc', limit:String(limit)});
    if (cursor) query.set('after', cursor);
    const value = await signedRead(r, '/v1/custody/me/ledger?' + query, Math.max(1, Math.floor(deadline - performance.now())));
    if (!Array.isArray(value?.items) || value.items.length > limit || value.items.some(row => !isObject(row) ||
        typeof row.id !== 'string' || typeof row.kind !== 'string' || !instant(row.createdAt))) {
      throw new Error('POINTS_LEDGER_RESPONSE_INVALID');
    }
    for (const row of value.items) {
      const amount = row.amount;
      const positive = typeof amount === 'string'
        ? /^\d+(?:\.\d+)?$/.test(amount) && /[1-9]/.test(amount) : numeric(amount) && amount > 0;
      if (!pointKinds.has(row.kind) || row.direction !== 'credit' || typeof row.hanaId !== 'string' ||
          row.asset !== 'pts:' + row.hanaId || !positive) continue;
      items.push({hanaId:row.hanaId, kind:row.kind, points:String(amount), createdAt:row.createdAt});
      if (items.length === 6) {
        const hasMore = row !== value.items.at(-1) || value.items.length === limit;
        return {state:'available', items, nextAfter:hasMore ? row.id : null};
      }
    }
    if (value.items.length < limit) return {state:'available', items, nextAfter:null};
    cursor = value.items.at(-1).id;
    if (!cursor || seen.has(cursor)) throw new Error('POINTS_LEDGER_RESPONSE_INVALID');
    seen.add(cursor);
  }
  throw new Error('POINTS_LEDGER_READ_TIMEOUT');
}

export async function points(r, {after} = {}) {
  const value = await signedRead(r, '/v1/custody/me/points');
  if (!numeric(value?.totalPoints) || !Array.isArray(value.hanas) ||
      value.hanas.some(row => typeof row?.hanaId !== 'string' || !numeric(row.points) || !numeric(row.pending))) {
    throw new Error('POINTS_RESPONSE_INVALID');
  }
  const plugins = value.hanas.map(row => ({
    hanaId:row.hanaId, points:row.points, pending:row.pending,
    compute:numeric(row.userPoints?.compute) ? row.userPoints.compute : (numeric(row.breakdown?.compute) ? row.breakdown.compute : null),
    pendingCompute:numeric(row.pendingUserPoints?.compute) ? row.pendingUserPoints.compute : null,
  }));
  let recent;
  if (value.bindingStatus === 'UNBOUND') recent = {state:'unavailable', code:'DEVICE_BINDING_REQUIRED'};
  else {
    try { recent = await recentPoints(r, after); }
    catch (error) { recent = {state:'unavailable', code:safeCode(error)}; }
  }
  return {total:value.totalPoints, pending:plugins.reduce((sum, row) => sum + row.pending, 0), plugins, recent};
}

export async function devices(r) {
  const state = await r.call({operation:'state'});
  if (!state.deviceId || state.consent?.authorization !== 'website') {
    return {binding:'unconfirmed', deviceId:state.deviceId ?? null, devices:[], code:'WEBSITE_CONSENT_REQUIRED'};
  }
  const me = await signedRead(r, '/v1/identity/me');
  if (typeof me?.principal?.principalId !== 'string' ||
      (me.account !== undefined && typeof me.account?.displayName !== 'string')) {
    throw new Error('ACCOUNT_RESPONSE_INVALID');
  }
  if (!me.account) return {binding:'unbound', deviceId:state.deviceId, devices:[]};
  const value = await signedRead(r, '/v1/identity/me/devices');
  if (!Array.isArray(value?.devices) || value.devices.some(row => typeof row?.deviceId !== 'string' ||
      !instant(row.registeredAt) || !instant(row.lastSeenAt))) throw new Error('DEVICE_LIST_RESPONSE_INVALID');
  return {binding:'bound', displayName:me.account.displayName, deviceId:state.deviceId, devices:value.devices.map(row => ({
    deviceId:row.deviceId, current:row.deviceId === state.deviceId, registeredAt:row.registeredAt, lastSeenAt:row.lastSeenAt,
    ...(typeof row.label?.hostname === 'string' ? {name:row.label.hostname} : {}),
  }))};
}

export async function bind(r) {
  const value = await refreshOnboarding(r, {link:true, reopen:true});
  return value.state === 'pending' ? {state:value.state, websiteUrl:value.url, expiresAt:value.expiresAt} : {state:value.state};
}

export async function unbind(r, {deviceId}) {
  const withdrawal = await beginWithdrawal(r, {deviceId});
  if (withdrawal?.localUnlink?.state === 'removed') return withdrawal.localUnlink;
  return {state:withdrawal?.localUnlink?.state ?? 'pending', deviceId,
    code:withdrawal?.localUnlink?.code ?? withdrawal?.code ?? null};
}

export async function contributions(r, {after, to = new Date().toISOString()} = {}) {
  if (!instant(to) || new Date(to).toISOString() !== to) throw new Error('AGENT_TOOL_INPUT_INVALID');
  const from = new Date(Date.parse(to) - 30 * 86400000).toISOString();
  const query = new URLSearchParams({from, to, limit:'50'});
  if (after) query.set('after', after);
  const value = await signedRead(r, '/v1/usage/me/contributions?' + query);
  if (!['available','unavailable'].includes(value?.availability) || typeof value.bound !== 'boolean' ||
      !count(value.deviceCount) || !instant(value.window?.from) || !instant(value.window?.to) ||
      (value.nextAfter !== null && typeof value.nextAfter !== 'string') ||
      !Array.isArray(value.byHana) || value.byHana.length > 50) throw new Error('CONTRIBUTIONS_RESPONSE_INVALID');
  const plugins = value.byHana.map(row => {
    if (typeof row?.hanaRef !== 'string' || !count(row.devices) || !isObject(row.actions)) {
      throw new Error('CONTRIBUTIONS_RESPONSE_INVALID');
    }
    const actions = {};
    for (const action of ['install','open','use','uninstall','compute']) {
      if (count(row.actions[action])) actions[action] = row.actions[action];
    }
    return {hanaId:row.hanaRef, devices:row.devices, actions};
  });
  return {availability:value.availability, bound:value.bound, deviceCount:value.deviceCount,
    window:{from:value.window.from, to:value.window.to}, plugins, nextAfter:value.nextAfter};
}
