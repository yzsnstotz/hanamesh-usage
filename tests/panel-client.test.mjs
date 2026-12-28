import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
const require=createRequire(import.meta.url);
const bundle=new URL('../lib/client.js',import.meta.url);
function materialize(){
  assert(existsSync(bundle),'public Usage client entry is missing');
  let registration;
  const window={__ModuleLoader__:{load:value=>{registration=value;}}};
  runInNewContext(readFileSync(bundle,'utf8'),{window,globalThis:{fetch:()=>{throw Error('unexpected global fetch');}},AbortController});
  assert.equal(registration.id,'@hanamesh/usage');
  return registration.factory(name=>{assert.equal(name,'react');return require('react');});
}
test('normal client export contributes exactly its HanaMesh tab',async()=>{
  const pkg=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'));
  assert(pkg.exports['./client'],'normal installed bundle has no public client export');
  const client=materialize();let slot,entry,component,disposed=false;const seen=[];
  await client.apply({on:()=>()=>{},effect:fn=>fn(),inject(deps,fn){if(['layout','locale'].includes(Array.from(deps).join(',')))return Promise.resolve();assert.deepEqual(Array.from(deps),['remote.hanameshUsagePages','slots']);fn(this);return Promise.resolve();},remote:{$mount:async()=>()=>{}},slots:{inject(name,fn){const dispose=fn();dispose();},register(options,body){slot=options.name;entry=options;component=body;seen.push(options.name);return()=>{disposed=true;};}}});
  assert.deepEqual(seen,['hanamesh.tab']);
  assert.equal(slot,'hanamesh.tab');assert.equal(entry.id,'usage');assert.equal(entry.label,'使用记录');assert.equal(component,client.UsagePanel);assert(disposed);
});
test('legacy pending disposition gives a readable retained-data explanation',()=>{
 const client=materialize();const text=client.usageReason('LEGACY_NONCE_UNSUPPORTED');assert.match(text,/已保留本机/);assert.match(text,/再次使用插件/);assert.notEqual(text,'LEGACY_NONCE_UNSUPPORTED');
});

test('upload summary surfaces paused reasons without reporting a healthy state',()=>{
  const {uploadStatus}=materialize();
  assert.match(uploadStatus({state:'backoff',lastUploadAt:null,lastError:'USAGE_STORAGE_UNAVAILABLE'}),/上报暂停.*稍后自动重试/);
  for(const code of ['UPLOAD_ATTEMPT_UNCONFIRMED','UPLOAD_STATE_PERSIST_FAILED'])assert.match(uploadStatus({state:'backoff',lastUploadAt:null,lastError:code}),/稍后自动重试/);
  assert.match(uploadStatus({state:'idle',lastUploadAt:null,lastError:null}),/正常上报/);
});
