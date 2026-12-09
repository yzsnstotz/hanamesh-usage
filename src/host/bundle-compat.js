// @ts-check
import {existsSync,realpathSync} from 'node:fs';
import {basename,dirname,isAbsolute,join,relative,sep} from 'node:path';
/** Interpret only the two public BundleInfo shapes consumed by Usage.
 * rc.2's installed && removable identifies a profile-owned dependency; the
 * installation-owned copy is protected even when also declared by the profile.
 * alpha's explicit availability is authoritative, including missing/unknown.
 * @param {{name?:unknown,source?:unknown,installed?:unknown,removable?:unknown,availability?:unknown}} bundle
 * @returns {unknown}
 */
export function bundleAvailability(bundle){
  if(isDesktopSeed(bundle))return 'installation';
  if(Object.hasOwn(bundle,'availability'))return bundle.availability;
  if(bundle.installed!==true)return undefined;
  if(bundle.removable===true)return 'profile';
  if(bundle.removable===false)return 'installation';
  return undefined;
}

/** Portable desktop seeds are profile links, even when the installation supplies their files.
 * Match the packaged node_modules root, never a package-name prefix or an ordinary local link.
 * @param {{name?:unknown,source?:unknown,installed?:unknown,removable?:unknown,availability?:unknown}} bundle
 */
function isDesktopSeed(bundle){
  if(typeof bundle.name!=='string'||typeof bundle.source!=='string')return false;
  const linked=/^(?:file|link):(.+)$/s.exec(bundle.source)?.[1];
  if(!linked||!isAbsolute(linked))return false;
  const suffix=bundle.name.split('/');
  const modules=suffix.reduce(root=>dirname(root),linked);
  if(basename(modules)!=='node_modules'||join(modules,...suffix)!==linked)return false;
  try{
    const root=realpathSync(dirname(modules));
    const packageDir=realpathSync(linked);
    const within=relative(join(root,'node_modules'),packageDir);
    if(!within||within==='..'||within.startsWith(`..${sep}`)||isAbsolute(within))return false;
    // Native resources have their installation manifest beside the package tree.
    // AppImage copies that tree to internal-plugins/<desktop version> before linking it.
    return existsSync(join(root,'manifest.jsonc'))
      || (basename(dirname(root))==='internal-plugins' && /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(basename(root)));
  }catch{return false;}
}
