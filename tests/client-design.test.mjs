import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
function client(){let registration;runInNewContext(readFileSync(new URL('../lib/client.js',import.meta.url),'utf8'),{window:{__ModuleLoader__:{load:value=>registration=value}},AbortController});return registration.factory(name=>{assert.equal(name,'react');return require('react');});}
const rows=[
 {eventId:'a',hanaRef:'notes',action:'open',occurredAt:'2026-11-10T01:00:00Z',upload:'sent',code:null},
 {eventId:'b',hanaRef:'Docs',action:'use',occurredAt:'2026-11-10T02:00:00Z',upload:'pending',code:null},
 {eventId:'c',hanaRef:'notes',action:'install',occurredAt:'2026-11-10T03:00:00Z',upload:'rejected',code:'UPLOAD_UNAUTHORIZED'},
];
test('Usage filters the authoritative local page without synthesizing or mutating records',()=>{
 const api=client(),input=structuredClone(rows);
 assert.deepEqual(Array.from(api.visibleUsageRows(input,'all'),r=>r.eventId),['a','b','c']);
 assert.deepEqual(Array.from(api.visibleUsageRows(input,'pending'),r=>r.eventId),['b']);
 assert.deepEqual(Array.from(api.visibleUsageRows(input,'sent'),r=>r.eventId),['a']);
 assert.deepEqual(Array.from(api.visibleUsageRows(input,'rejected'),r=>r.eventId),['c']);
 assert.deepEqual(input,rows);
});
test('Usage is only the usage tab of the one HanaMesh entry: no sidebar, main or Settings entry of its own',async()=>{
 const api=client(),entries=[],effects=[];
 const ctx={remote:{$mount:async()=>()=>{}},on:()=>()=>{},effect:fn=>{const result=fn();effects.push(result);return result;},inject(deps,run){run(this);return Promise.resolve();},slots:{inject(name,run){return run();},register(options,component){entries.push({options,component});return()=>{};}}};
 await api.apply(ctx);
 assert.deepEqual(entries.map(e=>e.options.name),['hanamesh.tab']);
 const tab=entries.find(e=>e.options.name==='hanamesh.tab');
 assert.equal(tab.options.id,'usage');assert.equal(tab.options.order,20);assert.equal(typeof tab.options.label,'string','Core lists tabs with string labels');assert.equal(tab.options.label,'使用记录');
 assert.equal(tab.component,api.UsagePanel);
});
