import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

// These are client-boundary fixtures, not REAL_HOST/REAL_UI evidence.
const bundle = new URL('../lib/client.js', import.meta.url);
const capabilityPath = 'api/hanamesh/usage/verification';
const callPath = `${capabilityPath}/call`;
const methods = ['record', 'health', 'observeCollection'];
const sample = {
  hanaRef: '@hanamesh/catalog-fixture', action: 'use',
  idempotencyKey: 'source:edited-operation:succeeded', sourcePlugin: '@hanamesh/collector-fixture',
  occurredAt: '2026-10-14T01:02:03.000Z', targetRef: 'actual-app-fixture',
  sourceHanaRef: '@hanamesh/source-fixture', receipt: { providerId: 'fixture', model: null, count: 7 },
};
const health = {
  pending: 0, recoveryComplete: true, failures: {}, consent: 'granted', core: 'present',
  deviceId: 'If4x36FUomFia_hUBG_SJxt77UtqvkWqWId-9H-XIbk',
  outbox: { state: 'offline', pending: 3, sent: 5, duplicate: 1, rejected: 0, lastUploadAt: null, nextAttemptAt: null, lastError: null },
  withdrawal: { requestedAt: '2026-10-15T00:00:01.007Z', deviceId: 'If4x36FUomFia_hUBG_SJxt77UtqvkWqWId-9H-XIbk', state: 'pending', lastError: 'WITHDRAW_UNAVAILABLE', attempts: 2, deletedEvents: null },
  inventory: { available: false, source: 'none', lastScanAt: null, lastError: null, failureKind: null, skipped: [], detail: null },
  filtered: { commands: 0, pages: 0 },
};
const plain = value => JSON.parse(JSON.stringify(value));
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const tick = () => new Promise(resolve => setImmediate(resolve));

function materialize(fetch, globalFetch) {
  assert(existsSync(bundle), 'normal public client bundle must already exist');
  let registration;
  const instances = new Map();
  let active;
  const effects = [];
  const react = {
    createElement(type, props, ...children) { return { type, props: props ?? {}, children }; },
    useState(initial) {
      const owner = active, index = owner.index++;
      if (!(index in owner.hooks)) owner.hooks[index] = typeof initial === 'function' ? initial() : initial;
      return [owner.hooks[index], next => {
        owner.hooks[index] = typeof next === 'function' ? next(owner.hooks[index]) : next;
      }];
    },
    useRef(initial) {
      const owner = active, index = owner.index++;
      return owner.hooks[index] ??= { current: initial };
    },
    useEffect(fn, deps) {
      const owner = active, index = owner.index++, old = owner.hooks[index];
      if (old && deps && old.deps && deps.length === old.deps.length && deps.every((value, i) => Object.is(value, old.deps[i]))) return;
      effects.push(() => { old?.cleanup?.(); owner.hooks[index] = { deps, cleanup: fn() }; });
    },
  };
  const carrier = fetch ? { fetch } : undefined;
  const globals = { fetch: globalFetch ?? (() => { throw Error('unexpected global fetch'); }) };
  runInNewContext(readFileSync(bundle, 'utf8'), {
    window: { __ModuleLoader__: { load(value) { registration = value; } }, __DSH_TRANSPORT__: carrier },
    globalThis: globals, AbortController, Response, Headers, URL, URLSearchParams, setTimeout, clearTimeout,
  });
  assert.equal(registration?.id, '@hanamesh/usage');
  const production = registration.factory(name => { assert.equal(name, 'react'); return react; });
  assert.equal(production.UsageVerificationPanel,undefined);
  assert.equal(production.fetchUsageVerification,undefined);
  const fixture={exports:{}};
  const code=ts.transpileModule(readFileSync(new URL('./fixtures/usage-verification-client.ts',import.meta.url),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
  runInNewContext(code,{exports:fixture.exports,module:fixture,require:name=>{assert.equal(name,'react');return react;},window:{__DSH_TRANSPORT__:carrier},globalThis:globals,AbortController,Response,Headers,URL});
  const api={...production,...fixture.exports};
  function expand(node, path) {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}.${i}`));
    if (typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      const owner = instances.get(path) ?? { hooks: [], index: 0 };
      instances.set(path, owner); owner.index = 0;
      const previous = active; active = owner;
      try { return expand(node.type({ ...node.props, children: node.children }), `${path}.body`); }
      finally { active = previous; }
    }
    return { ...node, children: node.children.map((child, i) => expand(child, `${path}.${i}`)) };
  }
  let root;
  const harness = {
    api, carrier, globals, tree: null,
    render(component = root) {
      root = component;
      assert.equal(typeof component, 'function', 'test fixture component must be callable');
      harness.tree = expand(react.createElement(component, null), 'root');
      for (const effect of effects.splice(0)) effect();
      return harness.tree;
    },
    async settle() { for (let i = 0; i < 8; i++) { await tick(); harness.render(); } return harness.tree; },
    dispose() { for (const owner of instances.values()) for (const hook of owner.hooks) hook?.cleanup?.(); },
  };
  return harness;
}
function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!tree || typeof tree !== 'object') return [];
  return [tree, ...tree.children.flatMap(nodes)];
}
function text(tree) {
  if (Array.isArray(tree)) return tree.map(text).join(' ');
  if (tree === null || tree === undefined || typeof tree === 'boolean') return '';
  if (typeof tree !== 'object') return String(tree);
  return tree.children.map(text).join(' ');
}
function one(h, type) {
  const found = nodes(h.tree).filter(node => node.type === type);
  assert.equal(found.length, 1, `expected one native ${type}`);
  return found[0];
}
function button(h, pattern) {
  const found = nodes(h.tree).filter(node => node.type === 'button' && pattern.test(text(node)));
  assert.equal(found.length, 1, `expected one button matching ${pattern}`);
  return found[0];
}
function edit(h, value) {
  const target = { value: typeof value === 'string' ? value : JSON.stringify(value, null, 2) };
  one(h, 'textarea').props.onChange({ target, currentTarget: target }); h.render();
}
function choose(h, call) {
  const target = { value: call };
  one(h, 'select').props.onChange({ target, currentTarget: target }); h.render();
}
function click(h, pattern) {
  const node = button(h, pattern); assert.notEqual(node.props.disabled, true);
  node.props.onClick(); h.render();
}
/** Shape of GET api/hanamesh/usage/panel (PanelSnapshot), as the host projects it. */
const row = (eventId, hanaRef, action, occurredAt, state, code = null) => ({ eventId, deviceId: health.deviceId, hanaRef, action, occurredAt, source: 'seat', sourcePlugin: hanaRef, evidenceRef: 'fixture', signature: { state: 'success', code: null }, upload: { state, code, attempts: 1, sentAt: null } });
const panelFixture = {
  policy: { eventRetentionDays: 90, queryLimit: 100, maxQueryLimit: 1000 }, subject: { deviceId: health.deviceId, principalId: null, reason: null },
  consent: 'granted', core: 'present', total: 3, withdrawal: null,
  outbox: { state: 'idle', pending: 1, sent: 1, duplicate: 0, rejected: 1, lastUploadAt: null, nextAttemptAt: null, lastError: 'UPLOAD_HTTP_502' }, failures: {},
  inventory: { available: false, source: 'plugin-manager', lastScanAt: null, lastError: 'INVENTORY_SOURCE_UNREADABLE', failureKind: 'TypeError', skipped: [{ name: 'dsh-jumpserver', reason: 'incompatible-version' }], detail: null }, filtered: { commands: 2, pages: 1 },
  events: [
    row('aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaa1', 'dsh-no-long-sit', 'use', '2026-10-15T01:00:00.000Z', 'sent'),
    row('aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaa2', 'hanamesh-usage', 'open', '2026-10-15T02:00:00.000Z', 'rejected', 'USAGE_POINTS_HANA_REF_UNRESOLVED'),
    row('aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaa3', 'dsh-no-long-sit', 'install', '2026-10-15T00:30:00.000Z', 'pending'),
  ],
};
test('a backing-off outbox identifies the pause reason and separately shows the waiting count',async()=>{
  const nextAttemptAt='2026-10-16T04:05:06.000Z';
  const panel={...panelFixture,outbox:{...panelFixture.outbox,state:'backoff',pending:3,lastError:'USAGE_SETTINGS_HTTP_404',nextAttemptAt}};
  const h=materialize(async(path,init)=>{
    assert.equal(init.method,'GET','reading the notice must not upload or retry');
    if(path==='api/hanamesh/usage/panel')return json(panel);
    if(path==='api/hanamesh/usage/panel/contributions')return json(null);
    assert.equal(path,'api/hanamesh/usage/panel/remote');
    return json({state:'unknown',total:null,code:'REMOTE_UNAVAILABLE',events:[]});
  });
  try{
    h.render(h.api.UsageRecords);await h.settle();
    const visible=text(h.tree);
    assert.match(visible,/等待上报 3/);
    assert.match(visible,/上报暂停.*后端版本过旧/, 'the exact paused branch is explained');
    assert.equal(nodes(h.tree).filter(node=>node.props['data-hanamesh-usage-row']==='pending').length,1);
  }finally{h.dispose();}
});
test('only the settings endpoint 404 is identified as an old backend',()=>{
  const h=materialize();
  for(const code of ['USAGE_SETTINGS_HTTP_400','USAGE_SETTINGS_HTTP_401','USAGE_SETTINGS_HTTP_403','USAGE_SETTINGS_HTTP_410','USAGE_SETTINGS_HTTP_429','UPLOAD_HTTP_404'])
    assert.doesNotMatch(h.api.usageReason(code),/版本过旧|缺上报设置接口|升级后端/);
});
function enabledClient(reply = (call, input) => ({ call, input, result: { disposition: 'recorded', eventId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }, health })) {
  const calls = [];
  function fetch(path, init) {
    assert.equal(this.fetch, fetch, 'authenticated carrier receiver must be retained');
    calls.push({ path, init });
    if (path === capabilityPath) return Promise.resolve(json({ enabled: true, calls: methods, deviceId: health.deviceId }));
    if (path === 'api/hanamesh/usage/panel') return Promise.resolve(json(panelFixture));
    if (path === 'api/hanamesh/usage/panel/contributions') return Promise.resolve(json({scope:'account',rows:[{hanaRef:'contribution-plugin',devices:2,actions:{install:1,open:2,use:3,uninstall:4}}],next:null}));
    if (path === 'api/hanamesh/usage/panel/remote') return Promise.resolve(json({ state: 'available', deviceId: health.deviceId, total: 4, events: [{ eventId: 'aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaa1', hanaRef: 'dsh-no-long-sit', action: 'use', occurredAt: '2026-10-15T01:00:00.000Z', receivedAt: '2026-10-15T01:00:01.000Z', hostNote: { code: 'USAGE_POINTS_SCORING_DISABLED' } }], code: null, httpStatus: 200, checkedAt: '2026-10-15T00:00:00.000Z' }));
    assert.equal(path, callPath);
    const { call, input } = JSON.parse(init.body);
    return Promise.resolve(json(reply(call, input)));
  }
  return { h: materialize(fetch), calls };
}
function requireBridge(h) {
  assert.equal(typeof h.api.fetchUsageVerification, 'function', 'test fixture verification call bridge is missing');
  return h.api.fetchUsageVerification;
}
function bounded(error) {
  assert.match(error?.message ?? '', /^USAGE_VERIFICATION_[A-Z_]+$/);
  assert((error?.message?.length ?? Infinity) <= 96, 'diagnostic must be a bounded code');
  return true;
}

test('VCLIENT01 normal public client exports test-build editor and call bridge', () => {
  const h = materialize();
  assert.equal(typeof h.api.UsagePanel, 'function');
  assert.equal(typeof h.api.UsageVerificationPanel, 'function', 'test fixture verification editor is missing');
  requireBridge(h);
});

test('VCLIENT02 call bridge uses exact JSON envelope, authenticated receiver and caller AbortSignal', async () => {
  const observed = [], reply = { call: 'record', input: sample, result: { disposition: 'recorded', eventId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }, health };
  function fetch(path, init) { assert.equal(this.fetch, fetch); observed.push({ path, init }); return Promise.resolve(json(reply)); }
  const h = materialize(fetch), call = requireBridge(h), signal = new AbortController().signal;
  assert.deepEqual(plain(await call('record', sample, signal)), reply);
  assert.equal(observed.length, 1); assert.equal(observed[0].path, callPath);
  const init = observed[0].init;
  assert.equal(init.method, 'POST'); assert.equal(init.credentials, 'same-origin'); assert.equal(init.cache, 'no-store'); assert.equal(init.signal, signal);
  assert.match(new Headers(init.headers).get('content-type'), /^application\/json/);
  assert.deepEqual(JSON.parse(init.body), { call: 'record', input: sample });
});

test('VCLIENT03 health and observeCollection transmit explicit null and preserve entire actual reply', async () => {
  const resultFor = call => call === 'health' ? health : { state: 'failed', code: 'COLLECTION_FAILED', through: 2, events: [], health };
  const { h, calls } = enabledClient((call, input) => ({ call, input, result: resultFor(call), health }));
  const bridge = requireBridge(h);
  for (const call of ['health', 'observeCollection']) {
    const returned = await bridge(call, null, new AbortController().signal);
    assert.deepEqual(plain(returned), { call, input: null, result: resultFor(call), health });
    assert.deepEqual(JSON.parse(calls.at(-1).init.body), { call, input: null });
  }
});

test('VCLIENT04 browser global fetch fallback uses the same local endpoint without carrier', async () => {
  let h, observed;
  function fetch(path, init) { assert.equal(this, h.globals); observed = { path, init }; return Promise.resolve(json({ call: 'health', input: null, result: health, health })); }
  h = materialize(undefined, fetch);
  await requireBridge(h)('health', null, new AbortController().signal);
  assert.equal(observed.path, callPath); assert.deepEqual(JSON.parse(observed.init.body), { call: 'health', input: null });
});

for (const [name, response] of [
  ['HTTP error', () => new Response('raw credential fixture /private/path', { status: 500 })],
  ['wrong media type', () => new Response('<html>raw prompt fixture</html>', { headers: { 'content-type': 'text/html' } })],
  ['malformed JSON', () => new Response('{raw private fixture', { headers: { 'content-type': 'application/json' } })],
  ['missing response envelope', () => json({ arbitrary: 'raw fixture' })],
  ['raw transport rejection', () => { throw new Error('raw credential fixture /private/path'); }],
]) {
  test(`VCLIENT05 call bridge converts ${name} into bounded diagnostics`, async () => {
    const h = materialize(async () => response());
    await assert.rejects(requireBridge(h)('health', null, new AbortController().signal), bounded);
  });
}

for (const [name, response] of [
  ['disabled capability', () => json({ enabled: false })],
  ['missing enabled capability', () => json({ calls: methods })],
  ['production 404', () => new Response('not found', { status: 404 })],
]) {
  test(`VCLIENT06 ${name} never exposes editing or sends a POST`, async () => {
    const calls = [], h = materialize(async (path, init) => { calls.push({ path, init }); return response(); });
    h.render(h.api.UsageVerificationPanel); await h.settle();
    assert(calls.some(row => row.path === capabilityPath && row.init.method === 'GET'));
    assert(!nodes(h.tree).some(node => node.type === 'textarea' || node.type === 'select'));
    assert(!nodes(h.tree).some(node => node.type === 'button' && /执行|调用|execute|四字段|重放|replay/i.test(text(node))));
    assert(calls.every(row => row.init.method !== 'POST'));
    h.dispose();
  });
}

test('VCLIENT07 enabled native editor exposes only three methods and keeps edited record identity and facts', async () => {
  const { h, calls } = enabledClient();
  h.render(h.api.UsageVerificationPanel); await h.settle();
  const options = nodes(one(h, 'select')).filter(node => node.type === 'option').map(node => node.props.value);
  assert.deepEqual(options.sort(), [...methods].sort());
  const capability = calls.find(row => row.path === capabilityPath);
  assert.equal(capability.init.method, 'GET'); assert.equal(capability.init.credentials, 'same-origin'); assert.equal(capability.init.cache, 'no-store');
  assert(capability.init.signal instanceof AbortSignal);
  choose(h, 'record'); edit(h, sample); click(h, /执行|调用|execute/i); await h.settle();
  const posts = calls.filter(row => row.init.method === 'POST');
  assert.equal(posts.length, 1); assert.deepEqual(JSON.parse(posts[0].init.body), { call: 'record', input: sample });
  assert.deepEqual(JSON.parse(one(h, 'textarea').props.value), sample, 'execute must preserve the edited source facts');
  h.dispose();
});

test('VCLIENT08 four-field replay preserves exactly the four edited values without generating a time or new key', async () => {
  const { h, calls } = enabledClient();
  h.render(h.api.UsageVerificationPanel); await h.settle(); choose(h, 'record'); edit(h, sample);
  click(h, /四字段|重放|replay/i); await h.settle();
  const four = Object.fromEntries(['hanaRef', 'action', 'idempotencyKey', 'sourcePlugin'].map(key => [key, sample[key]]));
  assert.deepEqual(JSON.parse(one(h, 'textarea').props.value), four);
  // A replay control may prepare or execute; either route must send the same four-field request.
  if (!calls.some(row => row.init.method === 'POST')) { click(h, /执行|调用|execute/i); await h.settle(); }
  const posts = calls.filter(row => row.init.method === 'POST');
  assert.equal(posts.length, 1); assert.deepEqual(JSON.parse(posts[0].init.body), { call: 'record', input: four });
  h.dispose();
});

test('VCLIENT09 switching to either read method shows editable null and executes null rather than stale record data', async () => {
  const { h, calls } = enabledClient();
  h.render(h.api.UsageVerificationPanel); await h.settle(); choose(h, 'record'); edit(h, sample);
  for (const call of ['health', 'observeCollection']) {
    choose(h, call); assert.equal(JSON.parse(one(h, 'textarea').props.value), null);
    edit(h, ' \n null \n '); click(h, /执行|调用|execute/i); await h.settle();
    assert.deepEqual(JSON.parse(calls.filter(row => row.init.method === 'POST').at(-1).init.body), { call, input: null });
  }
  h.dispose();
});

test('VCLIENT10 invalid editable JSON cannot issue a call or expose raw editor content as error', async () => {
  const { h, calls } = enabledClient();
  h.render(h.api.UsageVerificationPanel); await h.settle(); choose(h, 'record'); edit(h, '{ private-credential-fixture');
  const execute = button(h, /执行|调用|execute/i);
  if (!execute.props.disabled) { execute.props.onClick(); h.render(); await h.settle(); }
  assert.equal(calls.filter(row => row.init.method === 'POST').length, 0);
  const alerts = nodes(h.tree).filter(node => node.props.role === 'alert').map(text).join(' ');
  assert(!alerts.includes('private-credential-fixture'));
  assert(!/\bPASS\b/.test(text(h.tree)));
  h.dispose();
});

test('VCLIENT11 editor displays entire returned call/input/result/health JSON including errors and current instance', async () => {
  const reply = { call: 'record', input: sample, result: { disposition: 'rejected', code: 'FACT_TIME_UNAVAILABLE' }, health };
  const { h } = enabledClient(() => reply);
  h.render(h.api.UsageVerificationPanel); await h.settle(); choose(h, 'record'); edit(h, sample); click(h, /执行|调用|execute/i); await h.settle();
  const output = nodes(h.tree).filter(node => ['pre', 'output'].includes(node.type));
  const decoded = output.map(node => { try { return JSON.parse(text(node)); } catch { return null; } });
  assert(decoded.some(value => JSON.stringify(value) === JSON.stringify(reply)), 'actual bridge envelope must be displayed completely, without reducing it to a fabricated verdict');
  assert(!/\bPASS\b/.test(text(h.tree))); h.dispose();
});

test('VCLIENT16 editor shows the actual observation boundary and all event delivery states without inferring completion', async () => {
  const observed = { state: 'processed', code: null, through: 7, events: [{ eventId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', delivery: 'unconfirmed', code: 'USAGE_STORAGE_UNAVAILABLE' }], health };
  const reply = { call: 'observeCollection', input: null, result: observed, health };
  const { h } = enabledClient(() => reply);
  h.render(h.api.UsageVerificationPanel); await h.settle(); choose(h, 'observeCollection'); click(h, /执行|调用|execute/i); await h.settle();
  const displayed = nodes(h.tree).filter(node => ['pre', 'output'].includes(node.type)).map(node => { try { return JSON.parse(text(node)); } catch { return null; } });
  assert(displayed.some(value => JSON.stringify(value) === JSON.stringify(reply)));
  assert(!/\bPASS\b/.test(text(h.tree))); h.dispose();
});

test('VCLIENT17 documented service error code survives the bridge while raw text stays hidden', async () => {
  const h = materialize(async () => json({ error: { code: 'USAGE_UNAVAILABLE' } }, 503));
  await assert.rejects(requireBridge(h)('health', null, new AbortController().signal), error => {
    assert.equal(error.code, 'USAGE_UNAVAILABLE'); assert.doesNotMatch(error.message, /raw|private|stack/); return true;
  });
});

test('VCLIENT12 the Usage tab shows the records natively (no iframe) with their reasons and nothing outside the design', async () => {
  const { h, calls } = enabledClient(); requireBridge(h);
  h.render(h.api.UsagePanel); await h.settle();
  assert.equal(nodes(h.tree).filter(node => node.type === 'iframe').length, 0);
  const all = text(h.tree);
  assert.match(all, /记录使用情况/);
  assert.match(all, /本机记录 3.*已上报 1.*等待上报 1.*未被接收 1/);
  assert.match(all, /近 30 天贡献.*contribution-plugin.*1 2 3 4 2/);
  assert.match(all, /dsh-no-long-sit/); assert.match(all, /使用/); assert.match(all, /打开/); assert.match(all, /安装/);
  assert.match(all, /该插件不在 HanaMesh 目录里.*无需处理/);
  assert.match(all, /仅本机保留的记录无需处理/);
  assert.match(all, /已上报 · 官方插件不计积分/, 'host note read automatically once consent is on');
  assert.deepEqual(nodes(nodes(h.tree).find(node=>node.props.role==='group'&&node.props['aria-label']==='按状态筛选')).filter(node=>node.type==='button').map(text),['全部','已上报','等待上报','仅本地保留']);
  const folds=nodes(h.tree).filter(node=>node.type==='details');
  assert.equal(folds.length,2);
  assert(folds.every(node=>node.props.open!==true),'explanation and local details start closed');
  assert.match(text(folds[1]),/本机记录明细 · 3.*按|本机记录明细 · 3/);
  assert.equal(nodes(h.tree).filter(node=>['input','textarea','select'].includes(node.type)).length,0,'no search, diagnostics editor or re-send controls');
  assert.doesNotMatch(all, /插件清单|已忽略|刷新|诊断|重发/);
  assert.equal(calls.filter(call => call.init?.method === 'POST').length, 0, 'reading the panel never writes');
  h.dispose();
});

/** A DSH locale service (dsh-client-locale LocaleFace) whose active language is `active`, resolving through `chain`. */
function fakeLocale(active, chain = [active, 'en']) {
  const dicts = new Map(), listeners = new Set();let current = active;
  return {
    register(ns, value) { dicts.set(ns, value); for (const fn of listeners) fn(); return () => dicts.delete(ns); },
    bind(ns) { return (key, params) => { const d = dicts.get(ns) ?? {}; const lang = [current, ...chain].find(id => d[id]?.[key] !== undefined); const template = lang ? d[lang][key] : key; return params ? template.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : template; }; },
    getSnapshot() { return { active: current }; },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    switchTo(id) { current = id; for (const fn of [...listeners]) fn(); },
  };
}
async function withLocale(h, face) {
  const entries = [];
  const ctx = { locale: face, on: () => () => {}, effect: fn => fn(), remote: { $mount: async () => () => {} },
    layout: { selectPanel() {} }, inject(deps, run) { run(ctx); return Promise.resolve(); },
    slots: { inject(name, fn) { fn(); }, register(options) { entries.push(options); return () => {}; } } };
  await h.api.apply(ctx);
  return entries;
}
test('VCLIENT12-en the Usage page follows the DSH language: English with no Chinese text, dates in the active language', async () => {
  const { h } = enabledClient(); requireBridge(h);
  const face = fakeLocale('en');
  await withLocale(h, face);
  h.render(h.api.UsagePanel); await h.settle();
  const all = text(h.tree);
  assert.doesNotMatch(all.replace(/\.hm-usage[\s\S]*?\}\s/g, ''), /[一-鿿]/, 'no hard-coded Chinese remains on the English page');
  assert.match(all, /Record usage/);
  assert.match(all, /On this device 3.*Received 1.*Waiting to upload 1.*Not accepted 1/);
  assert.match(all, /This plugin isn't in the HanaMesh catalog.*No action needed/);
  assert.match(all, /Sent · official plugins earn no points/);
  assert.equal(nodes(h.tree).filter(node => node.props.role === 'group' && node.props['aria-label'] === 'Filter by status').length, 1);
  const row = nodes(h.tree).find(node => node.props['data-hanamesh-usage-row'] === 'sent');
  assert.equal(text(row.children[0]), new Date('2026-10-15T01:00:00.000Z').toLocaleString('en'));
  face.switchTo('zh'); await h.settle();
  assert.match(text(h.tree), /记录使用情况/, 'switching the DSH language re-renders the open page');
  h.dispose();
});
test('the Usage tab label follows the DSH language', async () => {
  const { h } = enabledClient();
  const face = fakeLocale('en');
  const entries = await withLocale(h, face);
  const labels = () => Object.fromEntries(entries.map(entry => [`${entry.name}:${entry.id ?? entry.key}`, typeof entry.label === 'function' ? entry.label() : entry.label]));
  assert.deepEqual(labels(), { 'hanamesh.tab:usage': 'Usage' });
  face.switchTo('zh');
  assert.deepEqual(labels(), { 'hanamesh.tab:usage': '使用记录' });
  face.switchTo('ja');
  assert.equal(labels()['hanamesh.tab:usage'], 'Usage', 'languages without a Usage dictionary fall back to English like DSH');
});

test('VCLIENT13 editor stays hidden until capability resolves and aborts capability work on disposal', async () => {
  let resolveCapability, observed;
  const h = materialize((path, init) => { observed = { path, init }; return new Promise(resolve => { resolveCapability = resolve; }); });
  h.render(h.api.UsageVerificationPanel);
  assert.equal(observed.path, capabilityPath); assert.equal(observed.init.method, 'GET');
  assert(!nodes(h.tree).some(node => node.type === 'textarea' || node.type === 'select'));
  h.dispose(); assert.equal(observed.init.signal.aborted, true);
  resolveCapability(json({ enabled: true, calls: methods, deviceId: health.deviceId })); await tick();
  assert(!nodes(h.tree).some(node => node.type === 'textarea'));
});

test('VCLIENT14 active call disables execute and aborts its request on disposal', async () => {
  let observed, resolveCall;
  const h = materialize((path, init) => {
    if (path === capabilityPath) return Promise.resolve(json({ enabled: true, calls: methods, deviceId: health.deviceId }));
    observed = { path, init }; return new Promise(resolve => { resolveCall = resolve; });
  });
  h.render(h.api.UsageVerificationPanel); await h.settle(); choose(h, 'record'); edit(h, sample);
  click(h, /执行|调用|execute/i); await h.settle();
  const execute = nodes(h.tree).find(node => node.type === 'button' && node.props.disabled === true && /执行|调用|execute|处理中|调用中|执行中/i.test(text(node)));
  assert(execute, 'in-flight request must disable execute');
  assert.equal(observed.path, callPath); h.dispose(); assert.equal(observed.init.signal.aborted, true);
  resolveCall(json({ call: 'record', input: sample, result: { disposition: 'recorded', eventId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }, health })); await tick();
});

test('VCLIENT15 native editor shows bounded transport error without a fabricated successful result', async () => {
  const h = materialize((path) => {
    if (path === capabilityPath) return Promise.resolve(json({ enabled: true, calls: methods, deviceId: health.deviceId }));
    return Promise.reject(new Error('raw secret fixture /private/path'));
  });
  h.render(h.api.UsageVerificationPanel); await h.settle(); choose(h, 'record'); edit(h, sample); click(h, /执行|调用|execute/i); await h.settle();
  const alerts = nodes(h.tree).filter(node => node.props.role === 'alert').map(text).join(' ');
  assert.match(alerts, /USAGE_VERIFICATION_[A-Z_]+/);
  assert(!/raw secret|\/private\/path|\bPASS\b|returned-event-fixture/.test(text(h.tree)));
  h.dispose();
});


test('CL1 status filters change only displayed rows and 全部 restores the local page',async()=>{
  const {h,calls}=enabledClient();requireBridge(h);h.render(h.api.UsagePanel);await h.settle();
  const visible=()=>nodes(h.tree).filter(node=>node.type==='tr'&&node.props['data-hanamesh-usage-row']);
  assert.equal(visible().length,3);
  click(h,/^等待上报$/);h.render();
  assert.equal(visible().length,1);assert.equal(visible()[0].props['data-hanamesh-usage-row'],'pending');
  click(h,/^已上报$/);h.render();assert.deepEqual(visible().map(row=>row.props['data-hanamesh-usage-row']),['sent']);
  click(h,/^全部$/);h.render();assert.equal(visible().length,3);
  assert.equal(calls.filter(call=>call.init?.method==='POST').length,0);h.dispose();
});

test('CXI1 the records switch asks Core (owner requestConsent) and re-reads only after a confirmed change; without Core\'s owner it is disabled', async () => {
  let consent = 'withheld';const asked = [];let answer = true;
  const h = materialize(async (path, init) => {
    assert.equal(init.method, 'GET', 'Usage never writes consent itself');
    if (path === 'api/hanamesh/usage/panel') return json({ ...panelFixture, consent });
    if (path === 'api/hanamesh/usage/panel/contributions') return json({scope:'device',rows:[],next:null});
    return json({ state: 'unknown', total: null, code: 'REMOTE_UNAVAILABLE', events: [] });
  });
  const requestConsent = async state => {asked.push(state);if (answer) consent = state;return answer;};
  const switchNode = () => nodes(h.tree).find(node => node.props.role === 'switch');
  try {
    h.render(function Tab() {return { type: h.api.UsagePanel, props: { requestConsent }, children: [] };});await h.settle();
    assert.equal(switchNode().props['aria-checked'], false);assert.equal(switchNode().props.disabled, false);
    assert.match(text(h.tree), /使用记录已关闭.*关闭期间不记录、不累计积分/);
    assert(!nodes(h.tree).some(node => node.props['data-hanamesh-usage-row']), 'no records table while recording is off');
    answer = false;switchNode().props.onClick();await h.settle();
    assert.deepEqual(asked, ['granted']);assert.equal(switchNode().props['aria-checked'], false, 'a cancelled or unconfirmed change keeps the switch');
    answer = true;switchNode().props.onClick();await h.settle();
    assert.deepEqual(asked, ['granted', 'granted']);assert.equal(switchNode().props['aria-checked'], true);
    assert.match(text(h.tree), /本机记录 3.*已上报 1.*等待上报 1.*未被接收 1/);
    assert.match(text(h.tree), /本机 · 最近 30 个完整 UTC 日/);
    switchNode().props.onClick();await h.settle();assert.deepEqual(asked, ['granted', 'granted', 'withheld']);
  } finally {h.dispose();}
  const settings = materialize(async (path) => path === 'api/hanamesh/usage/panel' ? json({ ...panelFixture, consent: 'withheld' }) : json({ state: 'unknown', total: null, code: null, events: [] }));
  settings.render(settings.api.UsagePanel);await settings.settle();
  assert.equal(nodes(settings.tree).find(node => node.props.role === 'switch').props.disabled, true);
  settings.dispose();
});


test('a malformed contribution page leaves local records usable and signals a read failure',async()=>{
  const h=materialize(async(path)=>{
    if(path==='api/hanamesh/usage/panel')return json(panelFixture);
    if(path==='api/hanamesh/usage/panel/contributions')return json({scope:'device',rows:[{hanaRef:'malformed',devices:1}],next:null});
    return json({state:'unknown',total:null,code:'REMOTE_UNAVAILABLE',events:[]});
  });
  try{
    h.render(h.api.UsageRecords);await h.settle();
    assert.match(text(h.tree),/无法读取这一页/);
    assert.equal(nodes(h.tree).filter(node=>node.props['data-hanamesh-usage-row']).length,3);
    assert.doesNotMatch(text(h.tree),/malformed/);
  }finally{h.dispose();}
});
