import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import {core as coreModule, root as testRoot} from './fixtures/helpers.mjs';
const {createUsageEvent, EventStore, eventIdForLoader, eventIdForSeat, sourceKey, wireEvent} = coreModule;
const {createInventory} = await import(pathToFileURL(join(testRoot, 'lib/host/inventory.js')).href);
const {createUsageReporter} = await import(pathToFileURL(join(testRoot, 'lib/host/upload.js')).href);

const rows = JSON.parse(readFileSync(new URL('./fixtures/dcl4-upload-rejections.json', import.meta.url), 'utf8'));
const deviceId = Buffer.alloc(32, 26).toString('base64url');
const now = Date.parse('2026-12-04T11:30:00.000Z');
const signature = Buffer.alloc(64).toString('base64url');
const core = {
  getConsent: () => 'granted',
  getDeviceId: () => deviceId,
  getServerOrigin: () => 'https://fixture.invalid',
  sign: () => Buffer.alloc(64),
  signRequest: async () => ({}),
};
function memory(events = []) {
  let snapshot = {schemaVersion: 1, events, inventory: {last: null}, withdrawal: null};
  return {get: () => structuredClone(snapshot), set: async next => { snapshot = structuredClone(next); }};
}
function inventory(store, getBundles, time = () => now) {
  const ctx = {get: () => ({listBundles: async () => getBundles()}), on: () => () => {}};
  return createInventory({ctx, store, link: {get: () => core}, inventoryIntervalMs: 300000, now: time});
}
function makeEvent(row, index) {
  const loader = row.source === 'loader';
  const evidenceRef = loader ? `${row.package}@${row.version}` : `open:${index}`;
  return createUsageEvent({
    deviceId, hanaRef: row.package, action: row.action, source: row.source, evidenceRef,
    sourcePlugin: loader ? null : 'fixture-plugin',
    eventId: loader ? eventIdForLoader(deviceId, row.action, row.package, row.version)
      : eventIdForSeat(deviceId, 'fixture-plugin', evidenceRef),
    occurredAt: row.occurredAt, nonce: `nFixtureDCL4${String(index).padStart(4, '0')}`, signature,
  });
}
const bundle = (name, version, source) => ({name, version, installed: true, availability: 'profile', enabled: true, source});
async function installFixtureBundle(root, row) {
  const directory = join(root, 'node_modules', ...row.package.split('/'));
  await mkdir(directory, {recursive: true});
  return bundle(row.package, row.version, `link:${directory}`);
}
function loadClient() {
  let registration;
  runInNewContext(readFileSync(join(testRoot, 'lib/client.js'), 'utf8'), {
    window: {__ModuleLoader__: {load: value => { registration = value; }}},
  });
  return registration.factory(() => ({}));
}
function settings(days) {
  return Response.json({version: 1, backfillWindowDays: days, catalogRefreshMs: 300000, uploadIntervalMs: 60000, countUnconfirmedCalls: false});
}

test('DCL4 20 persisted refusals map to actionable end states without re-uploading or changing signed contents', async t => {
  const root = await mkdtemp(join(tmpdir(), 'usage-dcl4-resources-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  await writeFile(join(root, 'manifest.jsonc'), '{}');
  assert.equal(rows.length, 20);
  const events = rows.map((row, index) => ({
    ...makeEvent(row, index),
    upload: {state: 'rejected', code: row.code, attempts: row.attempts, sentAt: row.attemptedAt},
  }));
  const packages = await Promise.all(rows.filter(row => ['built-in', 'recorded'].includes(row.expected))
    .map(row => installFixtureBundle(root, row)));
  const global = memory(events);
  await global.set({...global.get(), inventory: {last: {scannedAt: '2026-12-04T11:14:32.174Z',
    items: packages.map(({name,version})=>({hanaRef:name,version,entryId:`bundle:${name}`,disabled:false})),
  }}});
  const store = new EventStore(global, 5000, () => now);
  const scan = inventory(store, () => packages);
  const requests = [];
  const reporter = createUsageReporter({store, link: {get: () => core}, uploadIntervalMs: 60000,
    uploadBatchSize: 200, now: () => now, fetchImpl: async (url, opts) => {
      requests.push(opts.method);
      assert.equal(url.pathname, '/v1/usage/settings');
      return settings(30);
    }});
  t.after(() => reporter.stop());
  t.after(() => scan.close());
  assert.deepEqual((await scan.scan()).events, [], 'reported and rejected built-ins must not create any install or uninstall');
  assert.equal(await reporter.runOnce(), 'idle');
  assert.deepEqual(requests, ['GET']);
  const after = new EventStore(global).getSnapshot().events;
  assert.deepEqual(after.map(wireEvent), events.map(wireEvent));
  assert.deepEqual(after.map(event => event.upload.attempts), events.map(event => event.upload.attempts));
  assert.equal(store.query({state: 'pending'}).total, 0);
  const expectedCodes = {
    expired: 'USAGE_BACKFILL_EXPIRED',
    'built-in': 'USAGE_BUILTIN_LOCAL_ONLY',
    recorded: 'USAGE_EVENT_CONFLICT',
    catalog: 'USAGE_EVENT_HOST_REJECTED:USAGE_POINTS_HANA_REF_UNRESOLVED',
  };
  const expectedText = {expired: /30 天补报期/, 'built-in': /内置组件不上报/, recorded: /已记录过/, catalog: /不在 HanaMesh 目录/};
  const client = loadClient();
  for (const [index, event] of after.entries()) {
    const expected = rows[index].expected;
    assert.equal(event.upload.code, expectedCodes[expected]);
    const text = client.uploadText({...event, upload: event.upload.state, code: event.upload.code}, undefined, 30);
    assert.match(text, expectedText[expected]);
    assert.match(text, /无需处理/);
    assert.doesNotMatch(text, /USAGE_|not accepted/i);
  }
});

test('DCL4 old pending retires using the live window, exact boundary can send, and an unknown commit stays pending', async t => {
  const older = makeEvent(rows[1], 40);
  const atCutoff = {...makeEvent(rows[2], 41), occurredAt: new Date(now-7*86400000).toISOString()};
  const otherDevice = {...makeEvent(rows[3], 42),deviceId:Buffer.alloc(32, 27).toString('base64url')};
  const store = new EventStore(memory([older, atCutoff]), 5000, () => now);
  const uploaded = [];
  const reporter = createUsageReporter({store, link: {get: () => core}, uploadIntervalMs: 60000,
    uploadBatchSize: 1, now: () => now, fetchImpl: async (url, opts) => {
      if (opts.method === 'GET') return settings(7);
      uploaded.push(...JSON.parse(opts.body));
      return Response.json({accepted: 1, duplicates: 0, rejected: [], durability: 'committed'});
    }});
  t.after(() => reporter.stop());
  assert.equal(await reporter.runOnce(), 'uploaded');
  assert.deepEqual(uploaded, [wireEvent(atCutoff)]);
  const [expired, sent] = store.getSnapshot().events;
  assert.deepEqual(wireEvent(expired), wireEvent(older));
  assert.equal(expired.upload.code, 'USAGE_BACKFILL_EXPIRED');
  assert.equal(expired.upload.attempts, 0);
  assert.equal(sent.upload.state, 'sent');

  const held = {...older, upload: {...older.upload,code:'UPLOAD_ATTEMPT_UNCONFIRMED'}};
  const recovery = new EventStore(memory([held,otherDevice]));
  await recovery.expirePending(deviceId, 7, now);
  assert.deepEqual(recovery.getSnapshot().events, [held,otherDevice]);
});

test('DCL4 a sent install remains the same fact across inventory restart and history retention', async t => {
  const global = memory();
  let clock = now;
  const bundles = [bundle('test-third-party', '1.0.0', 'test-third-party@1.0.0')];
  const time = () => clock;
  let store = new EventStore(global, 5000, time);
  const first = inventory(store, () => bundles, time);
  t.after(() => first.close());
  assert.equal((await first.scan()).events.length, 1);
  // Matching the install source to its card signs the fact without changing its identity.
  await store.resolveCards(deviceId, new Map([[sourceKey('test-third-party'), '22222222-2222-4222-8222-222222222222']]), event => ({...event, signature}));
  const event = store.getSnapshot().events[0];
  await store.applyUpload([event.eventId], {accepted: 1, duplicates: 0, rejected: [], durability: 'committed'}, new Date(clock).toISOString());
  clock += 3600000;
  store = new EventStore(global, 5000, time);
  const restarted = inventory(store, () => bundles, time);
  t.after(() => restarted.close());
  assert.deepEqual((await restarted.scan()).events, []);
  assert.deepEqual(wireEvent(store.getSnapshot().events[0]), wireEvent(event));
  clock += 91 * 86400000;
  assert.deepEqual((await restarted.scan()).events, []);
  assert.equal(store.getSnapshot().events.length, 0);
  assert.deepEqual((await restarted.scan()).events, []);
  assert.deepEqual(store.getSnapshot().inventory.installIds, [event.eventId]);
  bundles[0] = bundle('test-third-party', '1.1.0', 'test-third-party@1.1.0');
  assert.equal((await restarted.scan()).events.length, 1);
  assert.notEqual(store.getSnapshot().events[0].eventId, event.eventId);
});
