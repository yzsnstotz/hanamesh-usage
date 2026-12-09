import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,symlinkSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const parent=mkdtempSync(join(realpathSync(tmpdir()),'usage-card-runs-'));
after(()=>rmSync(parent,{recursive:true,force:true}));
const runs=join(parent,'.cache/hanamesh-runs');mkdirSync(runs,{recursive:true});
const card='J2S2-USAGE-08',run=join(runs,card,'isolated');mkdirSync(run,{recursive:true});
if(process.platform==='win32')(await import('./fixtures/windows-owner.mjs')).ownByCurrentUser(run);

test('Q61 assembly accepts an explicit current card run with original isolated profile checks',()=>{
  const desktop=join(run,'desktop');mkdirSync(join(desktop,'apps/cli/lib'),{recursive:true});
  writeFileSync(join(desktop,'apps/cli/lib/bin.js'),"process.exit(0);\n");
  const sample=join(run,'sample.tgz'),usage=join(run,'usage.tgz');writeFileSync(sample,'fixture');writeFileSync(usage,'fixture');
  const child=()=>spawnSync(process.execPath,['tools/int/setup.mjs',desktop,sample,usage,'--card',card,'--run',run],{cwd:root,encoding:'utf8',env:{...process.env,HANAMESH_RUNS_ROOT:runs,DSH_HOME:join(run,'dsh-home')}});
  const result=child();assert.equal(result.status,0,result.stderr);
  mkdirSync(join(run,'dsh-home/profiles'),{recursive:true});
  const reused=child();assert.notEqual(reused.status,0);assert.match(reused.stderr,/DSH_HOME_NOT_FRESH/);
});
test('Q61 missing, mismatched, traversal, symlink and personal paths are rejected before any install',async t=>{
  const {cardRun}=await import('../tools/card-run.mjs');
  const env={HANAMESH_RUNS_ROOT:runs};
  assert.throws(()=>cardRun(['--card',card,'--run',run],{HANAMESH_RUNS_ROOT:join(parent,'.dsh')}),/RUNS_ROOT_NOT_ISOLATED/);
  assert.throws(()=>cardRun(['--card',card,'--run',run],{HANAMESH_RUNS_ROOT:join(parent,'.dsh','.cache','hanamesh-runs')}),/RUNS_ROOT_NOT_ISOLATED/);
  // Windows path components are case-insensitive and drop trailing dots/spaces: all of these name the same .dsh.
  if(process.platform==='win32')for(const name of ['.DSH','.Dsh','.dsh.','.dsh '])assert.throws(()=>cardRun(['--card',card,'--run',run],{HANAMESH_RUNS_ROOT:join(parent,name,'.cache','hanamesh-runs')}),/RUNS_ROOT_NOT_ISOLATED/,name);
  assert.equal(cardRun(['--card',card,'--run',run],env).run,run);
  for(const args of [[],['--card',card,'--run',runs],['--card',card,'--run',join(runs,'OTHER')],['--card','../OTHER','--run',run]])assert.throws(()=>cardRun(args,env));
  const sibling=join(runs,'OTHER-CARD','isolated');mkdirSync(sibling,{recursive:true});
  assert.throws(()=>cardRun(['--card',card,'--run',sibling],env),/RUN_NOT_THIS_CARD/);
  const outside=mkdtempSync(join(tmpdir(),'usage-outside-'));t.after(()=>rmSync(outside,{recursive:true,force:true}));symlinkSync(outside,join(runs,card,'escape'));
  assert.throws(()=>cardRun(['--card',card,'--run',join(runs,card,'escape')],env),/RUN_NOT_THIS_CARD/);
});

test('the native root name is checked before allowing a card run',async t=>{
  const {cardRun}=await import('../tools/card-run.mjs');
  const protectedRoot=join(parent,'.dsh','.cache','hanamesh-runs');
  const native=t.mock.method(realpathSync,'native',path=>{
    assert.equal(path,runs);
    return protectedRoot;
  });
  assert.throws(()=>cardRun(['--card',card,'--run',run],{HANAMESH_RUNS_ROOT:runs}),/RUNS_ROOT_NOT_ISOLATED/);
  assert.equal(native.mock.callCount(),1);
});

test('macOS refuses case variants of a personal profile before any directory read',{skip:process.platform!=='darwin'},async()=>{
  const {cardRun}=await import('../tools/card-run.mjs');
  for(const name of ['.DSH','.Dsh']) {
    const root=join(parent,name,'.cache','hanamesh-runs');
    assert.throws(()=>cardRun(['--card',card,'--run',run],{HANAMESH_RUNS_ROOT:root}),/RUNS_ROOT_NOT_ISOLATED/);
  }
});
