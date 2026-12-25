// AIR-1027: mutation check of the title review point read (`readAdminLiveReview`). Each mutant is a copy of src/admin-live-reader.js with ONE rule removed or inverted;
// tests/admin-live-review.mjs, pointed at it, must FAIL with an assertion, not because the copy does not load. Mutants are written outside the repository tree.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const SOURCE='src/admin-live-reader.js';
const MUTANTS=[
 ['two members are never narrowed to one',"if(owned.length>1||!owned.length&&members.length>1)return done({state:'ambiguous',ownerEntries:owned.length>1});",""],
 ['an existing owner entry is reused','let key=owned[0]??','let key='],
 ['only the current published run counts',"m.programme_run_id=? AND","?<>'' AND"],
 ['only title rows are title variants',".filter(row=>TITLE_ALIAS_KINDS.includes(row.kind))",""],
 ['a variant keeps its provenance',"provenance:parsed(row.provenance_json)","provenance:null"],
 ['a member is found under its Letterboxd key',"letterboxd:value=>value,","letterboxd:value=>'x'+value,"],
 ['an automatic stored conflict never reaches the review',"conflictItems((stored||[]).filter(HUMAN_CONFLICT),'stored')","conflictItems(stored,'stored')"],
 ['the persisted variants are offered',"facts:items[0],aliases});","facts:items[0],aliases:[]});"],
];
const original=fs.readFileSync(SOURCE,'utf8');
for(const [name,from] of MUTANTS)assert.equal(original.split(from).length,2,'the mutation text of "'+name+'" must occur exactly once in '+SOURCE);
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'admin-live-review-mutants-'));
// the copy lives outside the tree, so its relative imports are made absolute
const movable=text=>text.replace(/from '(\.[^']+)'/g,(_,spec)=>"from '"+pathToFileURL(path.resolve('src',spec)).href+"'");
try{
 const run=file=>spawnSync(process.execPath,['--import','./tests/tmp-scope.mjs','tests/admin-live-review.mjs'],{env:{...process.env,...(file?{ADMIN_LIVE_REVIEW_FILE:file}:{})},encoding:'utf8',maxBuffer:1<<28});
 const file=path.join(dir,'mutant.mjs');
 fs.writeFileSync(file,movable(original));
 const base=run(file);
 assert.equal(base.status,0,'the unmutated copy passes: '+base.stderr.slice(-800));
 const survivors=[];
 for(const [name,from,to] of MUTANTS){
  fs.writeFileSync(file,movable(original.replace(from,()=>to)));
  const result=run(file);
  if(result.status===0)survivors.push(name);
  else assert.match(result.stderr,/AssertionError/,'the mutant "'+name+'" does not fail by an assertion: '+result.stderr.slice(-800));
 }
 assert.deepEqual(survivors,[],'surviving mutants');
 console.log('admin-live-review-mutation: ok ('+MUTANTS.length+' mutants killed)');
}finally{fs.rmSync(dir,{recursive:true,force:true});}
