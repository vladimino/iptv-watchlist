// AIR-1083: the bundle text of the /mcp/site and /mcp/ops publications, shared by build.mjs and the tests: the registry, the admin action framework (AIR-1089), then every module of `dir` in name order, each in its own function scope.
// A module is a plain script (no import or export) that calls `mcpPublish`; adding one edits no shared line.
import fs from 'node:fs';
import path from 'node:path';

export function mcpPublicationSources(dir='src/mcp-tools'){
 const modules=fs.existsSync(dir)?fs.readdirSync(dir).filter(name=>name.endsWith('.js')).sort():[];
 return [fs.readFileSync('src/mcp-publications.js','utf8'),fs.readFileSync('src/mcp-admin-actions.js','utf8'),...modules.map(name=>{
  const file=path.join(dir,name),source=fs.readFileSync(file,'utf8');
  if(/^\s*(import|export)\s/m.test(source))throw new Error(file+' cannot be bundled: it imports or exports');
  return ';(()=>{\n'+source+'\n})();';
 })].join('\n');
}
