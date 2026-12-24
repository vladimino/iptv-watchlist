// AIR-1025: mutation check of the live Person queue reads. Each mutant is the built bundle with ONE rule removed or inverted; tests/admin-live-person-queues.mjs must FAIL with an assertion.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';

const MUTANTS=[
 ['an empty batch is not the end of the queue',"rest.length>batch.length?batch[batch.length-1]:null","null",'src/admin-live-reader.js'],
 ['a Film whose head is short of ten people is read whole',"found.size<PROGRAMME_ACTOR_LIMIT).map","found.size<1).map",'src/admin-live-reader.js'],
 ['the programme name stands in for a missing accepted name',"const copy=!all&&(!byKeys||query!==null)?await programmeCopy(env,runId):null;","const copy=null;",'src/admin-live-reader.js'],
 ['a search reads every match of the batch, not one page of it',"wanted=query===null?chosen.slice(0,limit):chosen","wanted=chosen.slice(0,limit)",'src/admin-live-reader.js'],
 ['a cursor is bound to its limit',"const bound={v:ADMIN_LIVE_PERSON_CURSOR,route:'people',population,queue,query,limit};","const bound={v:ADMIN_LIVE_PERSON_CURSOR,route:'people',population,queue,query};",'src/admin/read.js'],
 ['an unreadable predicate is not an empty page',"if(page.unavailable[queue])return unavailable(page.unavailable[queue]);","",'src/admin/read.js'],
 ['legacy authority is a typed queue state',"if(error?.code==='person_authority_legacy')return unavailable(error.code);","",'src/admin/read.js'],
 ['legacy authority is a typed overview state',"if(error?.code==='person_authority_legacy')return none(error.code);","",'src/admin/read.js'],
 ['AIR-1053: a cut page counts the People up to its cursor',"const examined=judged.more||items.length>limit?batch.indexOf(next)+1:batch.length;","const examined=batch.length;",'src/admin-live-reader.js'],
 ['AIR-1053: punctuation only matches nobody',"if (query !== null && query !== undefined && !queryHasText(query)) return [];","",'src/domain/admin-query.js'],
 ['AIR-1037: every batch of People is counted',"const items=answers.flatMap(answer=>answer.items)","const items=answers.slice(0,1).flatMap(answer=>answer.items)",'src/admin-live-reader.js'],
 ['AIR-1037: the programme inputs are read once a request',"return ()=>pending??=load();","return ()=>load();",'src/admin-live-reader.js'],
];
// The anchor is checked in the source; the test itself refuses a text that is not exactly once in the built bundle.
for(const [name,from,,file] of MUTANTS)assert.equal(fs.readFileSync(file,'utf8').split(from).length,2,'the mutation text of "'+name+'" must occur exactly once in '+file);
const run=env=>spawnSync(process.execPath,['--import','./tests/tmp-scope.mjs','tests/admin-live-person-queues.mjs'],{env:{...process.env,...env},encoding:'utf8',maxBuffer:1<<28});
const base=run({});
assert.equal(base.status,0,'the unmutated bundle passes: '+base.stderr.slice(-800));
const survivors=[];
for(const [name,from,to] of MUTANTS){
 const result=run({ADMIN_LIVE_PEOPLE_MUTATION:JSON.stringify([from,to])});
 if(result.status===0)survivors.push(name);
 else assert.ok(/AssertionError/.test(result.stderr)&&!/SyntaxError|mutation text must occur/.test(result.stderr),'the mutant "'+name+'" does not fail by assertion: '+result.stderr.slice(-800));
}
assert.deepEqual(survivors,[],'surviving mutants');
console.log('admin-live-person-queues-mutation: ok ('+MUTANTS.length+' mutants killed)');
