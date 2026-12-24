import {createHash} from 'node:crypto';

const digest=(...parts:string[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const repoName=/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i;
const packageName=/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const gitKey=(repo:string,path:string)=>digest('git',repo.toLowerCase(),path.toLowerCase());
const validPath=(path:string)=>path.split('/').every(segment=>segment!=='.'&&segment!=='..'&&/^[\w@+.-]+$/.test(segment));
const unsupported=digest('unsupported');

/** The key of a repository and folder, or undefined for npm, local and unrecognised sources. */
export const repositoryKey=(key:string|undefined,name:string):string|undefined=>key===unsupported||key===digest('npm',name)?undefined:key;
/** Two recognised sources that differ are two plugins; an unrecognised one proves nothing. */
export const differentSource=(left:string|undefined,right:string|undefined):boolean=>
 left!==undefined&&right!==undefined&&left!==unsupported&&right!==unsupported&&left!==right;

/** Only hosts without a source field use legacy name-only attribution. */
export function sourceKey(source:unknown):string|undefined{
 if(source===undefined)return undefined;
 if(typeof source!=='string'||source.length>4096)return unsupported;
 const git=/^(?:github:|(?:git\+)?https:\/\/github\.com\/|git\+ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?(?:#([\w./:@=+&~^-]+))?$/i.exec(source);
 if(git&&repoName.test(git[1]!)){
  let path='';
  for(const [index,part] of (git[2]?.split('&')??[]).entries()){
   if(part.startsWith('path:')){
    if(path)return unsupported;
    path=part.slice(5).replace(/^\//,'');
    if(!validPath(path))return unsupported;
   }else if(index!==0||!part||part.includes(':'))return unsupported;
  }
  return gitKey(git[1]!,path);
 }
 const npm=/^((?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*)(?:@[a-z0-9.*+~^<>=|-]+)?$/i.exec(source);
 return npm?digest('npm',npm[1]!):unsupported;
}

/** Source of one bundle in the host's own list. A host that gives no bundle a
 * source predates the field and keeps the name-only rule; otherwise a missing or
 * ambiguous source matches nothing. */
export function bundleSourceKey(bundles:readonly {name?:unknown;installed?:unknown;source?:unknown}[],name:string):string|undefined{
 if(!bundles.some(row=>row?.source!==undefined))return undefined;
 const rows=bundles.filter(row=>row.installed===true&&row.name===name);
 return rows.length===1&&rows[0]!.source!==undefined?sourceKey(rows[0]!.source):unsupported;
}

export function cardTable(raw:unknown){
 const value=raw as {schemaVersion:number;plugins:Record<string,unknown>[]};
 if(value?.schemaVersion!==1||!Array.isArray(value.plugins))throw Error('DSH_CATALOG_INVALID');
 const table=new Map<string,string|null>();
 const put=(key:string,id:string)=>table.set(key,table.has(key)&&table.get(key)!==id?null:id);
 for(const row of value.plugins){
  const {hanaId,packageName:name,githubRepo:repo,repoSubdirectory:path,npmOwner}=row??{};
  // One unusable row must not take card matching away from every other plugin.
  if(typeof hanaId!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(hanaId))continue;
  // A folder this client cannot match (spaces, other scripts) drops only the repository half.
  if(typeof repo==='string'&&repoName.test(repo)&&(path===null||typeof path==='string'&&validPath(path)))put(gitKey(repo,path??''),hanaId);
  if(npmOwner===true&&typeof name==='string'&&packageName.test(name))put(digest('npm',name),hanaId);
 }
 // Nothing usable is a broken answer, not proof that no plugin is listed.
 if(!table.size)throw Error('DSH_CATALOG_INVALID');
 return table;
}

/** One public snapshot per server. No device headers or local lookup parameters. */
export function createCardCache(request:typeof fetch){
 let last:{origin:string;etag:string|null;table:ReturnType<typeof cardTable>;next:number}|undefined;
 return {
 /** The table already on hand, without a request. */
 current:(origin:string,now:number)=>last?.origin===origin&&now<last.next?last.table:null,
 async load(origin:string,now:number,signal?:AbortSignal){
  const previous=last?.origin===origin?last:undefined;
  if(previous&&now<previous.next)return previous.table;
  try{
   const response=await request(new URL('/v1/indexer/dsh-catalog',origin),{credentials:'omit',redirect:'error',
    headers:previous?.etag?{'if-none-match':previous.etag}:{},signal:AbortSignal.any([AbortSignal.timeout(60000),...(signal?[signal]:[])])});
   if(response.status===304&&previous){previous.next=now+1200000;return previous.table;}
   if(response.status!==200)throw Error('DSH_CATALOG_UNAVAILABLE');
   const table=cardTable(await response.json());
   last={origin,etag:response.headers.get('etag'),table,next:now+1200000};
   return table;
  }catch{
   if(previous)previous.next=now+60000;
   return previous?.table??null;
  }
 }};
}
