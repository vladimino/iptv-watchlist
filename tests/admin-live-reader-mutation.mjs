// AIR-1023: mutation check of src/admin-live-reader.js. Each mutant is a copy with ONE rule removed or inverted; tests/admin-live-reader.mjs, pointed at it, must FAIL with an assertion,
// not because the copy does not load. Mutants are written outside the repository tree and removed afterwards.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SOURCE='src/admin-live-reader.js';
const MUTANTS=[
 ['two owners are not mapped',"return unmapped('claim_conflict');","return unmapped('no_film');"],
 ['a retired owner is not mapped',"if(redirects.has(filmId))return","if(false)return"],
 ['a moved marker refuses',"if(again.state!=='open'||again.generation!==gate.generation)throw failed('film_person_generation_moved');",""],
 ['legacy Person authority refuses',"held.authority.mode!=='canonical'","false"],
 ['a page is bounded',"limit>ADMIN_LIVE_BATCH)","limit>ADMIN_LIVE_BATCH*2)"],
 ['a missing Film row is typed',"if(!row)return {id:filmId,storedId:key,filmId,state:'not_found'};","if(!row)return {id:filmId,storedId:key,filmId};"],
 ['an unreadable domain is named',"catch(error){unavailable['metadata-failed']=error.code;}","catch(error){}"],
 ['an accepted AI name stays provisional',"name?.accepted!=null?dictionaryNameStatus(name.status)","name?.accepted!=null?'reviewed'"],
 ['stored review conflicts keep feeding the Film queue',"const conflicts=mergeConflicts(named.localizationConflicts,overlaid([]));","const conflicts=named.localizationConflicts;"],
 ['stored review conflicts keep feeding the Person queue',"mergeConflicts(name.status==='owner'?conflictItems(name.conflicts,'canonical'):[],reviewed)","name.status==='owner'?conflictItems(name.conflicts,'canonical'):[]"],
 ['an automatic stored Film conflict does not enter',"conflictItems((stored||[]).filter(HUMAN_CONFLICT),'stored')","conflictItems((stored||[]),'stored')"],
 ['an automatic canonical Person conflict does not enter',"name.status==='owner'?conflictItems","true?conflictItems"],
 ['an owner review that is not applied adds no Film conflict',"const conflicts=mergeConflicts(named.localizationConflicts,overlaid([]));","const conflicts=mergeConflicts(named.localizationConflicts,conflictItems(entry?.localizationConflicts,'review'));"],
 ['applied review conflicts replace the programme ones today',"record.todayConflict=overlaid(copied?.conflicts||[]).length>0;","record.todayConflict=(copied?.conflicts||[]).length>0||overlaid([]).length>0;"],
 ['a displaced name is kept against the owner name',"return adminPersonSubject(view,entry,at);","return entry;"],
 ['a displaced name stays searchable',"...(subject?.aliases||[]).map(item=>item.value),",""],
 ['the programme stand-in is displaced too',"cacheName:stored?null:name?.accepted??programmeName","cacheName:stored?null:name?.accepted??null"],
 ['a programme name stands in for a missing accepted name',"const preferred=accepted??programmeName;","const preferred=accepted;"],
 ['unreadable owner reviews are not zero',"if(reviews.reason)for(const code of LOCALIZATION_QUEUES)unavailable[code]=reviews.reason;\n const items=","const items="],
 ['a retired Person is typed',"if(redirects.has(id))return [id,{state:'redirected',to:redirects.get(id)}];",""],
];
const original=fs.readFileSync(SOURCE,'utf8');
for(const [name,from] of MUTANTS)assert.equal(original.split(from).length,2,'the mutation text of "'+name+'" must occur exactly once in '+SOURCE);
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'admin-live-mutants-'));
try{
 const base=spawnSync(process.execPath,['--import','./tests/tmp-scope.mjs','tests/admin-live-reader.mjs'],{encoding:'utf8',maxBuffer:1<<28});
 assert.equal(base.status,0,'the unmutated module passes: '+base.stderr.slice(-800));
 const survivors=[];
 for(const [name,from,to] of MUTANTS){
  const file=path.join(dir,'mutant.js');
  fs.writeFileSync(file,original.replace(from,()=>to));
  const result=spawnSync(process.execPath,['--import','./tests/tmp-scope.mjs','tests/admin-live-reader.mjs'],{env:{...process.env,ADMIN_LIVE_READER_FILE:file},encoding:'utf8',maxBuffer:1<<28});
  if(result.status===0)survivors.push(name);
  else assert.ok(!/SyntaxError|cannot be bundled/.test(result.stderr),'the mutant "'+name+'" does not load: '+result.stderr.slice(0,600));
 }
 assert.deepEqual(survivors,[],'surviving mutants');
 console.log('admin-live-reader-mutation: ok ('+MUTANTS.length+' mutants killed)');
}finally{fs.rmSync(dir,{recursive:true,force:true});}
