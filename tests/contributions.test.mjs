import test from 'node:test';
import assert from 'node:assert/strict';
import {readContributions} from '../src/host/contributions.js';

test('contribution reads use a bounded UTC window and device signature, exposing only aggregate fields',async()=>{
  const signed=[];
  const core={getDeviceId:()=> 'this-device',getConsent:()=> 'granted',getServerOrigin:()=> 'https://example.invalid',signRequest:async input=>{signed.push(input);return {'x-hm-nonce':'fixture'};}};
  const from='2026-11-04T00:00:00.000Z',to='2026-12-04T00:00:00.000Z';
  const result=await readContributions(core,null,async (url,init)=>{
    assert.equal(url.searchParams.get('from'),from);
    assert.equal(url.searchParams.get('to'),to);
    assert.equal(url.searchParams.get('limit'),'100');
    assert.equal(init.redirect,'error');
    return Response.json({window:{from,to},availability:'available',bound:true,deviceCount:2,nextAfter:null,canonicalPrincipalId:'private',byHana:[{hanaRef:'plugin',devices:2,actions:{install:1,open:2,use:3,uninstall:0}}]});
  },()=>Date.parse('2026-12-04T13:42:00Z'));
  assert.deepEqual(signed,[{method:'GET',path:'/v1/usage/me/contributions',body:null}]);
  assert.deepEqual(result,{scope:'account',rows:[{hanaRef:'plugin',devices:2,actions:{install:1,open:2,use:3,uninstall:0}}],next:null});
});

test('no consent or unavailable data never produces an empty available contribution list',async()=>{
  const unreadable=()=>{throw Error('request should not run');};
  assert.equal(await readContributions({getConsent:()=> 'withheld'},null,unreadable),null);
  const core={getDeviceId:()=> 'this-device',getConsent:()=> 'granted',getServerOrigin:()=> 'https://example.invalid',signRequest:async ()=>({})};
  assert.equal(await readContributions(core,null,async()=>Response.json({availability:'unavailable',byHana:[]})),null);
});

test('a contribution page is withheld if authorization or the request changes while reading its body',async t=>{
  for(const change of ['consent','origin','device','cancel'])await t.test(change,async()=>{
    const request=new AbortController();
    let consent='granted',origin='https://example.invalid',device='original-device';
    const core={getDeviceId:()=>device,getConsent:()=>consent,getServerOrigin:()=>origin,signRequest:async()=>({})};
    const reading=Promise.withResolvers(),body=Promise.withResolvers();
    const available={window:{from:'2026-11-04T00:00:00.000Z',to:'2026-12-04T00:00:00.000Z'},
      availability:'available',bound:true,deviceCount:1,nextAfter:null,
      byHana:[{hanaRef:'plugin',devices:1,actions:{install:1,open:0,use:0,uninstall:0}}]};
    const result=readContributions(core,null,async()=>({ok:true,json(){reading.resolve();return body.promise;}}),
      ()=>Date.parse('2026-12-04T13:42:00Z'),request.signal);
    await reading.promise;
    switch(change){
      case 'consent':consent='withheld';break;
      case 'origin':origin='https://next.example.invalid';break;
      case 'device':device='replacement-device';break;
      case 'cancel':request.abort();break;
    }
    body.resolve(available);
    assert.equal(await result,null);
  });
});
