import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-948 CI-1: the fifteen one-rule mutants of src/canonical-readiness-classes.js. Each child runs the same
// assertions as tests/canonical-readiness-classes.mjs against one edited copy and must fail. The core file does not spawn them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {check} from './canonical-readiness-classes.mjs';

const target=path.resolve('src/canonical-readiness-classes.js');
if(process.env.READINESS_CLASSES_MUTANT){
 check(await import(pathToFileURL(process.env.READINESS_CLASSES_MUTANT).href));
}else{
 const source=fs.readFileSync(target,'utf8');
 const dir=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'readiness-classes-'));
 const replacements=[
  ['producer_not_wired:\'registry_code\'','producer_not_wired:\'read_move\''],
  ['receipts_protocol_unregistered:\'registry_code\'','receipts_protocol_unregistered:\'operational_state\''],
  ['empty_class_not_loaded:\'data_load\'','empty_class_not_loaded:\'registry_code\''],
  ['exception_not_accepted:\'owner_exception\'','exception_not_accepted:\'data_load\''],
  ['empty_class_unreadable:\'operational_state\'','empty_class_unreadable:\'data_load\''],
  ['reader_class_invalid:\'registry_code\'','reader_class_invalid:\'read_move\''],
  ['reader_exception_marked_moved:\'registry_code\'','reader_exception_marked_moved:\'read_move\''],
  ['reader_not_moved:\'read_move\'','reader_not_moved:\'owner_exception\''],
  ['receipts_baseline_missing:\'operational_state\'','receipts_baseline_missing:\'registry_code\''],
  ['Object.prototype.hasOwnProperty.call(RULES,prefix)?RULES[prefix]:\'unclassified\'','RULES[prefix]||\'registry_code\''],
  ['Object.prototype.hasOwnProperty.call(RULES,prefix)?RULES[prefix]:\'unclassified\'','RULES[prefix]'],
  ['at<0?text:text.slice(0,at)','text'],
  ['for(const blocker of list)byClass[classOfBlocker(blocker)].push(String(blocker));','for(const blocker of list)byClass[classOfBlocker(blocker)].unshift(String(blocker));'],
  ['for(const blocker of list)byClass[classOfBlocker(blocker)].push(String(blocker));','for(const blocker of list.slice(1))byClass[classOfBlocker(blocker)].push(String(blocker));'],
  ['const list=Array.isArray(readiness)?readiness:','const list=Array.isArray(readiness)?[]:'],
 ];
 let killed=0;
 for(const [at,[from,to]] of replacements.entries()){
  assert.ok(source.includes(from),'mutation site exists: '+from);
  const file=path.join(dir,'mutant-'+at+'.js');
  fs.writeFileSync(file,source.replace(from,to));
  const run=spawnSync(process.execPath,[new URL(import.meta.url).pathname],{env:{...process.env,READINESS_CLASSES_MUTANT:file},encoding:'utf8'});
  if(run.status!==0)killed++;else assert.fail('mutant survived: '+from+' -> '+to);
 }
 assert.equal(killed,replacements.length,'mutants that no test kills');
 fs.rmSync(dir,{recursive:true,force:true});
 console.log('canonical-readiness-classes mutants killed: '+killed);
}
