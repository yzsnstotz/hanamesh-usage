import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {callTool, toolDescriptions} from '../src/agent/tools.mjs';
import {finishWithdrawal} from '../src/agent/withdraw.mjs';

const origin = 'http://127.0.0.1:9183';
const website = 'http://127.0.0.1:9184';
const now = '2026-12-05T01:00:00.000Z';
const testRuntime = () => ({
  config:{serverOrigin:origin, websiteOrigin:website}, host:{channel:'codex'},
  call:async request => {
    if (request.operation === 'state') return {deviceId:'fixture-device', consent:{authorization:'website'}};
    assert.equal(request.operation, 'signRequest');
    assert.equal(request.method, 'GET');
    assert.equal(request.body, null);
    assert.equal(request.path.includes('?'), false);
    return {'x-hm-fixture-path':request.path};
  },
});

test('local tools advertise scoped schemas and the installed native skill names', async () => {
  const byName = Object.fromEntries(toolDescriptions.map(row => [row.name,row]));
  assert.deepEqual(Object.keys(byName).sort(), [
    'hanamesh_bind','hanamesh_contributions','hanamesh_devices','hanamesh_plugin',
    'hanamesh_points','hanamesh_reports','hanamesh_search','hanamesh_status','hanamesh_unbind',
  ]);
  assert.equal(byName.hanamesh_bind.annotations.readOnlyHint,false);
  assert.equal(byName.hanamesh_reports.annotations.openWorldHint,false);
  assert.equal(byName.hanamesh_unbind.annotations.destructiveHint,true);
  for (const name of ['hanamesh','hanamesh-search','hanamesh-points']) {
    const path = new URL('../agent/skills/' + name + '/SKILL.md', import.meta.url);
    const document = await readFile(path,'utf8');
    assert.match(document,new RegExp('^---\\nname: ' + name + '\\n'));
    for (const tool of document.matchAll(/\x60(hanamesh_[a-z]+)\x60/g)) assert.ok(byName[tool[1]]);
  }
  await assert.rejects(callTool(testRuntime(),'hanamesh_search',{query:'    '}), /AGENT_TOOL_INPUT_INVALID/);
  await assert.rejects(callTool(testRuntime(),'hanamesh_plugin',{hanaId:'../../private'}), /AGENT_TOOL_INPUT_INVALID/);
  await assert.rejects(callTool(testRuntime(),'hanamesh_devices',{deviceId:'some-other-device'}), /AGENT_TOOL_INPUT_INVALID/);
});

test('device reads sign the path, keep private fields out, and carry the contribution window across pages', async t => {
  t.mock.method(globalThis,'fetch',async (url,request)=>{
    assert.equal(url.origin,origin);
    assert.equal(request.headers['x-hm-fixture-path'],url.pathname);
    assert.equal(request.redirect,'error');
    if (url.pathname === '/v1/identity/me') return Response.json({principal:{principalId:'device-principal'},account:{principalId:'user-principal',displayName:'Fixture'}});
    if (url.pathname === '/v1/identity/me/devices') return Response.json({devices:[{
      deviceId:'fixture-device',registeredAt:now,lastSeenAt:now,privateKey:'not-for-display',
    }]});
    if (url.pathname === '/v1/custody/me/points') return Response.json({
      bindingStatus:'BOUND',totalPoints:4,hanas:[{hanaId:'hana-a',points:3,pending:1,userPoints:{compute:2}}],
    });
    if (url.pathname === '/v1/custody/me/ledger') {
      if (!url.searchParams.has('after')) return Response.json({items:Array.from({length:50},(_,i)=>({
        id:'ledger-' + i,kind:'claim-credit',asset:'token:fixture',amount:'20',direction:'credit',createdAt:now,
      }))});
      assert.equal(url.searchParams.get('after'),'ledger-49');
      return Response.json({items:[
        {id:'2',kind:'points-compute',hanaId:'hana-a',asset:'pts:hana-a',amount:'0',direction:'credit',createdAt:now},
        {id:'1',kind:'points-compute',hanaId:'hana-a',asset:'pts:hana-a',amount:'2',direction:'credit',createdAt:now},
      ]});
    }
    assert.equal(url.pathname,'/v1/usage/me/contributions');
    assert.equal(url.searchParams.get('to'),now);
    assert.equal(url.searchParams.get('after'),'same-window');
    return Response.json({window:{from:url.searchParams.get('from'),to:now},nextAfter:null,
      availability:'available',byHana:[{hanaRef:'hana-a',devices:1,actions:{use:5}}],bound:true,canonicalPrincipalId:'private',deviceCount:2});
  });
  const r = testRuntime();
  const device = await callTool(r,'hanamesh_devices');
  assert.equal(device.binding,'bound');
  assert.equal(device.devices[0].current,true);
  assert.equal(Object.hasOwn(device.devices[0],'privateKey'),false);
  const points = await callTool(r,'hanamesh_points');
  assert.equal(points.total,4);
  assert.equal(points.plugins[0].compute,2);
  assert.deepEqual(points.recent.items.map(row => row.points),['2']);
  const contribution = await callTool(r,'hanamesh_contributions',{after:'same-window',to:now});
  assert.equal(contribution.deviceCount,2);
  assert.equal(contribution.window.from,'2026-11-05T01:00:00.000Z');
  assert.equal(Object.hasOwn(contribution,'canonicalPrincipalId'),false);
});

test('directory projects public cards and builds install commands only from the matching registry entry', async t => {
  const item = {hanaId:'hana-a',displayName:'Fixture plugin',summary:{en:'A fixture'},channels:['codex','claude']};
  t.mock.method(globalThis,'fetch',async (url,request)=>{
    assert.equal(request.headers,undefined);
    if (url.origin === website && url.pathname === '/api/v2/hanas') {
      assert.equal(url.searchParams.get('q'),'tools & notes');
      assert.equal(url.searchParams.get('channel'),'codex');
      return Response.json({items:[item],totalPages:2});
    }
    if (url.origin === website && url.pathname === '/api/v2/hanas/hana-a') return Response.json(item);
    if (url.origin === website && url.pathname === '/api/v1/agent-plugins/hana-a') return Response.json({schemaVersion:1,plugins:[
      {channel:'claude',pluginName:'example',pluginId:'example@public',installation:{marketplaceUrl:'https://example.test/catalog'}},
      {channel:'codex',pluginName:'example',pluginId:'example@public',installation:{marketplaceUrl:'https://example.test/codex'}},
      {channel:'antigravity',pluginName:'example',pluginId:'example@public',installation:{marketplaceUrl:'https://example.test/agy'}},
    ]});
    if (url.pathname === '/v1/indexer/discovery/hanas/hana-a') return Response.json({
      hanaId:'hana-a',rating:{total:8.2,dimensions:{usefulness:{score:9}}},tokenPrice:'private-to-this-view',
    });
    assert.equal(url.pathname,'/v1/custody/hanas/hana-a/popularity');
    return Response.json({hanaId:'hana-a',status:'available',users30d:2,uses30d:5,asOf:now});
  });
  const r = testRuntime();
  const results = await callTool(r,'hanamesh_search',{query:'tools & notes'});
  assert.equal(results.nextPage,2);
  assert.deepEqual(results.plugins[0].installCommands,["codex plugin marketplace add 'https://example.test/codex'",'codex plugin add example@public']);
  assert.equal(results.plugins[0].score.value,8.2);
  const value = await callTool(r,'hanamesh_plugin',{hanaId:'hana-a'});
  assert.deepEqual(value.supportedHosts,['codex','claude']);
  assert.equal(value.usage.uses30d,5);
  assert.equal(value.score.dimensions.usefulness,9);
  assert.equal(Object.hasOwn(value,'tokenPrice'),false);
  // Antigravity has no published install contract yet: no command is guessed (never a codex command).
  const agy = await callTool({...r,host:{channel:'antigravity'}},'hanamesh_plugin',{hanaId:'hana-a'});
  assert.deepEqual(agy.installCommands,[]);
});

test('unlink requires confirmation, preserves the credential until a committed withdrawal, then returns the website', async t => {
  const agentHome = await mkdtemp(join(tmpdir(),'hm-agent-unlink-'));
  t.after(() => rm(agentHome,{recursive:true,force:true}));
  const deviceId = 'a'.repeat(43);
  const consentId = 'ffffffff-eeee-4ddd-addd-cccccccccccc';
  const calls = [];
  let canForgetDevice = false;
  let committed = false;
  let currentDevice = deviceId;
  const r = {agentHome, host:{channel:'claude'}, config:{websiteOrigin:website,requestTimeoutMs:2000},
    store:{rows:async()=>[], withdraw:async () => {calls.push('clearLocal');}},
    call:async input => {
      calls.push(input.operation);
      if (input.operation === 'state') return {deviceId:currentDevice,canForgetDevice,consent:{state:'withheld',authorization:null,consentId}};
      if (input.operation === 'consent') return {consent:{consentId}};
      if (input.operation === 'withdraw') {
        assert.equal(input.deviceId,deviceId);
        return {consentId,deletedEvents:2,state:'withdrawn',barrier:committed ? 'committed' : 'pending-host-commit'};
      }
      assert.equal(input.operation,'forgetDevice');
      assert.equal(input.deviceId,deviceId);
      assert.equal(input.consentId,consentId);
      const receipt=JSON.parse(await readFile(join(agentHome,'withdrawal.json'),'utf8'));
      assert.equal(receipt.barrier,'committed');
      currentDevice=null;
      return {deviceId,forgotten:true};
    }};
  await assert.rejects(callTool(r,'hanamesh_unbind',{deviceId,confirm:false}), /AGENT_TOOL_INPUT_INVALID/);
  assert.deepEqual(calls,[]);
  await assert.rejects(callTool(r,'hanamesh_unbind',{deviceId,confirm:true}), /AGENT_DEVICE_FORGET_UNAVAILABLE/);
  assert.deepEqual(calls,['state']);
  canForgetDevice=true;
  await assert.rejects(callTool(r,'hanamesh_unbind',{deviceId:'b'.repeat(43),confirm:true}), /AGENT_DEVICE_CHANGED/);
  const pending=await callTool(r,'hanamesh_unbind',{deviceId,confirm:true});
  assert.equal(pending.state,'pending');
  assert.equal(pending.code,'AGENT_WITHDRAWAL_UNCONFIRMED');
  assert.equal(currentDevice,deviceId);
  assert.equal(calls.includes('forgetDevice'),false);
  committed=true;
  const closed=await finishWithdrawal(r);
  assert.deepEqual(closed.localUnlink,{state:'removed',deviceId,websiteUrl:website+'/me/devices'});
  assert.equal(currentDevice,null);
  const status=await callTool(r,'hanamesh_status');
  assert.equal(status.localCollection.enabled,false);
  assert.equal(status.withdrawal.localUnlink.websiteUrl,website+'/me/devices');
  assert.match(status.nextStep,/查看设备和用量撤回状态/);
  assert.deepEqual(await callTool(r,'hanamesh_unbind',{deviceId,confirm:true}),closed.localUnlink);
  assert.equal(calls.filter(name=>name==='forgetDevice').length,1);
});
