// AIR-1024: mutation check of the live Film queue routes. Each mutant is the built bundle with ONE rule removed or inverted; tests/admin-live-film-queues.mjs must FAIL with an assertion.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';

const MUTANTS=[
 ['two members of one Film are one row',"records.filter(record=>!seen.has(record.id)&&seen.add(record.id))","records"],
 ['the next page starts after the last served row',"const next=cut?items[limit-1].storedId:members.next;","const next=members.next;"],
 ['a cursor is bound to its queue and limit',"Object.keys(bound).every(name=>value?.[name]===bound[name])&&",""],
 ['the programme copy is read only for a search',"runId:query===null?null:members.runId","runId:members.runId"],
 ['the predictions queues are unavailable',"if(ADMIN_LIVE_FILM_UNAVAILABLE[queue])return unavailable(ADMIN_LIVE_FILM_UNAVAILABLE[queue]);",""],
 ['an unreadable predicate is not an empty page',"if(facts.unavailable[queue])return unavailable(facts.unavailable[queue]);",""],
 ['the overview reads no programme copy',"kind:'film',programmeInputs:false,source}","kind:'film',source}"],
 ['metadata-failed says how many Films were evaluated',"record.metadata?.enrichmentState===true).length","record).length"],
];
const original=fs.readFileSync('src/admin/read.js','utf8');
for(const [name,from] of MUTANTS)assert.equal(original.split(from).length,2,'the mutation text of "'+name+'" must occur exactly once in src/admin/read.js');
const run=env=>spawnSync(process.execPath,['--import','./tests/tmp-scope.mjs','tests/admin-live-film-queues.mjs'],{env:{...process.env,...env},encoding:'utf8',maxBuffer:1<<28});
const base=run({});
assert.equal(base.status,0,'the unmutated bundle passes: '+base.stderr.slice(-800));
const survivors=[];
for(const [name,from,to] of MUTANTS){
 const result=run({ADMIN_LIVE_FILMS_MUTATION:JSON.stringify([from,to])});
 if(result.status===0)survivors.push(name);
 else assert.ok(/AssertionError/.test(result.stderr)&&!/SyntaxError|mutation text must occur/.test(result.stderr),'the mutant "'+name+'" does not fail by assertion: '+result.stderr.slice(-800));
}
assert.deepEqual(survivors,[],'surviving mutants');
console.log('admin-live-film-queues-mutation: ok ('+MUTANTS.length+' mutants killed)');
