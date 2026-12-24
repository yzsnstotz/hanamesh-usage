import {readFileSync,readdirSync,existsSync} from 'node:fs';import {posix} from 'node:path';import {fileURLToPath} from 'node:url';import assert from 'node:assert/strict';import {validateConsistency} from './consistency-schema.mjs';
import {spawnSync} from 'node:child_process';
import {load} from 'js-yaml';
import {assertPhysicalClosure} from './closure.mjs';
import {nodeToolSync} from './node-tool.mjs';
process.chdir(fileURLToPath(new URL('../',import.meta.url)));
const read=p=>readFileSync(p,'utf8');
const pkg=JSON.parse(read('package.json')),lock=JSON.parse(read('package-lock.json'));
validateConsistency(JSON.parse(read('consistency.json')));
assert.deepEqual(lock.packages[''].peerDependencies,pkg.peerDependencies);
assert.deepEqual(lock.packages[''].devDependencies,pkg.devDependencies);
const pnpmLayout=existsSync('node_modules/.modules.yaml');
const closure=nodeToolSync(pnpmLayout?'pnpm':'npm',pnpmLayout?['list','--depth','Infinity','--json']:['ls','--all','--json'],{encoding:'utf8'});
assert.equal(closure.status,0,closure.stderr);
const closureTree=JSON.parse(closure.stdout);
for(const entry of Array.isArray(closureTree)?closureTree:[closureTree])assert.deepEqual(entry.problems??[],[]);
const physical=assertPhysicalClosure(process.cwd(),pkg,lock);
console.log(JSON.stringify({closureManager:pnpmLayout?'pnpm':'npm',...physical}));
assert.equal(pkg.name,'@hanamesh/usage');assert.equal(pkg.version,'0.5.7');assert.equal(pkg.private,undefined);assert.equal(pkg.license,'MIT');
assert.deepEqual(pkg.dependencies??{},{});assert.equal(Object.keys(pkg.peerDependencies).filter(name=>name.startsWith('@hanamesh/')||name.startsWith('hanamesh-')).length,0);
assert.equal(pkg.dsh?.bundle?.patch,'./profile/cordis.patch.yml');assert.equal(pkg.dsh?.client?.platform,'web');assert.equal(pkg.exports['./client'].default,'./lib/client.js');assert(pkg.files.includes('profile'));assert(existsSync(pkg.dsh.bundle.patch));
// Runtime has no HanaMesh SDK dependency; tests consume the exact packed Core public fixtures.
assert.equal(pkg.devDependencies['@hanamesh/core'],'file:vendor/hanamesh-core-0.3.33.tgz');
for(const section of ['dependencies','devDependencies','peerDependencies','optionalDependencies'])
 assert.deepEqual(Object.keys(pkg[section]??{}).filter(name=>name.startsWith('@hanamesh/')||name.startsWith('hanamesh-')),section==='devDependencies'?['@hanamesh/core']:[],`unexpected sibling module in ${section}`);
assert.equal(existsSync('docs/contracts/hanamesh-core'),false);
assert.deepEqual([...new Set(Object.keys(lock.packages).map(key=>key.split('node_modules/').at(-1)).filter(name=>name.startsWith('@hanamesh/')||name.startsWith('hanamesh-')))],['@hanamesh/core']);
assert.equal(lock.packages['node_modules/@hanamesh/core'].version,'0.3.33');
// Parse the actual YAML consumed by DSH; textual name matching cannot validate scoped names.
const assertPatch=(text,manifest)=>{const patch=load(text);assert.equal(patch[0].insert.length,1);assert.equal(patch[0].insert[0].id,'hanamesh-usage');assert.equal(patch[0].insert[0].name,manifest.name);};
assertPatch(read(pkg.dsh.bundle.patch),pkg);
const tarball=process.argv.slice(2).find(value=>value.endsWith('.tgz'));
if(tarball){
 const packedRead=path=>{const result=spawnSync('tar',['-xOf',tarball,'package/'+path],{encoding:'utf8'});assert.equal(result.status,0,result.stderr);return result.stdout;};
 const packed=JSON.parse(packedRead('package.json'));assert.equal(packed.name,pkg.name);assert.equal(packed.version,pkg.version);
 assertPatch(packedRead(packed.dsh.bundle.patch.replace(/^\.\//,'')),packed);
 console.log(JSON.stringify({packedPatchYamlValid:true,tarball,name:packed.name,version:packed.version}));
}
// Repository-relative '/' paths on every OS: the per-file rules below match 'src/client/index.ts', never 'src\\client\\index.ts'.
const walk=dir=>readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(posix.join(dir,e.name)):[posix.join(dir,e.name)]);
const sources=walk('src').filter(p=>/\.(ts|js)$/.test(p));
const forbiddenSibling=/(?:from\s+|import\s*\()['"](?:hanamesh-[^'"]*|@hanamesh\/[^'"]*)['"]/;
for(const p of sources){
 if(p.endsWith('.js'))assert.equal(existsSync(p.slice(0,-3)+'.d.ts'),false,`JS entry must not be shadowed by sibling declarations: ${p}`);
 const s=read(p);
 assert.doesNotMatch(s,/(?:^|\s)(?:vuc|canonicalVuc|rewardAmount|settlementAmount|rewards?)\s*[:=]/im,`T10 ${p}`);
 assert.doesNotMatch(s,/\bproducer\b/,`legacy summaries producer must not enter event path ${p}`);
 assert.doesNotMatch(s,/(?:from\s+|import\s*\()['"](?:\.\.\/){3}|workspace:|file:\.\./,`T14 ${p}`);
 assert.doesNotMatch(s,forbiddenSibling,`sibling import ${p}`);
 if(p.endsWith('src/host/upload.js')){
   assert.match(s,/getServerOrigin/);assert.match(s,/new URL\(/);
 }else if(p==='src/client/index.ts'){
   const calls=[...s.matchAll(/\bfetch\s*\(([^,]+),/g)].map(match=>match[1]);
   assert.deepEqual(calls,['path','path'],`client fetch calls go through its own authenticated bridge ${p}`);
   assert.doesNotMatch(s,/verificationPath|UsageVerificationPanel|fetchUsageVerification/);
   const local=[...s.matchAll(/\bawait usageFetch\(([^,]+),/g)].map(match=>match[1]);
   assert.deepEqual(local,["'api/hanamesh/usage/panel/plugin-errors'","'api/hanamesh/usage/panel'","'api/hanamesh/usage/panel/contributions'+query","'api/hanamesh/usage/panel/remote'"],`normal calls stay on their own authenticated routes ${p}`);
   assert.match(s,/const query=cursor===null\?'':'\?'\+new URLSearchParams\(\{cursor\}\);/,`contribution pagination encodes only the cursor ${p}`);
   assert.equal((s.match(/\busageFetch\(/g)??[]).length,5,`no extra local control fetch caller ${p}`);
   assert.match(s,/method:'GET'/);assert.doesNotMatch(s,/https?:|ctx\.get\(/);
 }else assert.doesNotMatch(s,/\bfetch\s*\(/,`outbound fetch ${p}`);
 assert.doesNotMatch(s,/\bconsole\.(?:log|error|warn)\s*\(/,`boundary ${p}`);
}
assert.match(read('src/host/usage.js'),/storage-domain/);assert.match(read('src/host/usage.js'),/layout:\s*'single'/);
for(const store of ['src/core/store.ts','src/core/event-store.ts'])assert.equal((read(store).match(/await this\.global\.set\(/g)??[]).length,1,`${store} must publish each mutation with one global.set site`);
for(const config of ['tsconfig.core.json','tsconfig.host.json']){const c=JSON.parse(read(config));assert.equal(c.compilerOptions.skipLibCheck,false);assert.equal(c.compilerOptions.strict,true);assert.notEqual(c.compilerOptions.noCheck,true);}
console.log(JSON.stringify({consistencySchemaValid:true,consistencyGroups:2,consistencyBoundaries:3,economicFieldMatches:0,bundleRows:1,productionFilesScanned:sources.length,siblingSourceImports:0,lockScope:'PINNED_DEV_BUILD_CLOSURE_NOT_FULL_HOST'},null,2));
