// AIR-816: every name that the Worker bundle takes out of a module scope (`const {a}=Scope;`) must exist in that scope. A missing one is `undefined` at runtime, which no module test can see, because the real import resolves there.
// `UpstreamCooldownSkip` (an `export class`) was such a name: every upstream timeout and cooldown skip of the Catalog Enrichment Producer threw a TypeError in production from 9 to 22 December 2026.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {workerBundle} from './worker-bundle.mjs';
import {scoped,scopedImports,scopedReplacing} from '../scripts/bundle-scope.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-scope-names-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});

// ---- the three scope builders hand over a class like any other export ----
{
 const file=path.join(root,'module.js');
 fs.writeFileSync(file,'export class Refusal extends Error{}\nexport const one=1;\nexport function two(){return 2;}\nexport async function three(){return 3;}\n');
 for(const [label,text] of [['scoped',scoped(file,'M')],['scopedReplacing',scopedReplacing(file,'M','')],['scopedImports',scopedImports(file,'M','')]]){
  const M=new Function(text+'\nreturn M;')();
  assert.deepEqual(Object.keys(M).sort(),['Refusal','one','three','two'],label);
  assert.ok(new M.Refusal() instanceof Error,label);
 }
}

// ---- the real bundle ----
// Names still missing, each outside the Catalog Enrichment Producer and older than this test. The list may only shrink: fix the export (a destructured `export const {a}=…`, a renamed `export {a as b}`, or a name that no longer exists) and remove the entry.
const KNOWN=['CanonicalPersonAdapters.CREDITS_PER_UNIT_MAX','CanonicalPersonReader.FILMOGRAPHY_MAX_LIMIT','PersonalFacts.applyObservation','PersonalFacts.compareObservations','PersonalFacts.observe','PersonalFacts.validValue'];
{
 const bundle=workerBundle(),text=fs.readFileSync(bundle.index,'utf8');
 const taken=new Set();
 for(const [,names,scope] of text.matchAll(/const \{([^{}]+)\}=([A-Z]\w+);/g))for(const item of names.split(',')){const name=item.replace(/\/\/.*$/gm,'').split(/[:=]/)[0].trim();if(name)taken.add(scope+'.'+name);}
 assert.ok(taken.size>900,'the preambles were read: '+taken.size);
 assert.ok(taken.has('UpstreamCooldown.UpstreamCooldownSkip'));
 const file=path.join(root,'index.js');
 fs.copyFileSync(bundle.workflow,path.join(root,'workflow-entry.js'));
 fs.writeFileSync(file,text+'\nexport const missing=['+[...taken].map(item=>{const [scope,name]=item.split('.');return `${scope}.${name}===undefined?'${item}':null`;}).join(',')+'].filter(Boolean);\n');
 const {missing}=await import(pathToFileURL(file).href);
 assert.deepEqual([...missing].sort(),KNOWN);
}
console.log('worker bundle scope names: ok');
