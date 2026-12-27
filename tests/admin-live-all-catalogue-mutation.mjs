// AIR-1026: mutation check of the all-catalogue Admin reads. Each mutant is the built bundle with ONE rule removed or inverted; tests/admin-live-all-catalogue.mjs must FAIL with an assertion.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';

const MUTANTS=[
 ['a retired Film is not counted',"const ALL_LIVE_FILM='NOT EXISTS (SELECT 1 FROM film_redirect r WHERE r.from_id=f.id) AND '+notRemoved('f.id');","const ALL_LIVE_FILM=notRemoved('f.id');",'src/admin-live-reader.js'],
 ['a conflicting claim proves nothing',"') AND c.trusted=1 AND c.conflicting=0)\"","') AND c.trusted=1)\"",'src/admin-live-reader.js'],
 ['a verified TV identity is resolved in the all-catalogue count',"PROVEN('tmdb','tmdb_tv')","PROVEN('tmdb')",'src/admin-live-reader.js'],
 ['metadata-failed counts only core and credits that need attention',"AND f.status='needs_attention' THEN","THEN",'src/admin-live-reader.js'],
 ['a title queue has no number over all catalogue',"if(!ADMIN_LIVE_ALL_COUNTED.includes(code))return film(code,{count:null,uncounted:true});","",'src/admin/read.js'],
 ['all catalogue People are read in batches of 500',"size=all?ADMIN_LIVE_BATCH:ADMIN_LIVE_PERSON_BATCH","size=ADMIN_LIVE_PERSON_BATCH",'src/admin-live-reader.js'],
 ['a Person cursor is bound to its population',"const bound={v:ADMIN_LIVE_PERSON_CURSOR,route:'people',population,","const bound={v:ADMIN_LIVE_PERSON_CURSOR,route:'people',",'src/admin/read.js'],
 ['a Film cursor is bound to its population',"const bound={v:ADMIN_LIVE_FILM_CURSOR,route:'films',population,","const bound={v:ADMIN_LIVE_FILM_CURSOR,route:'films',",'src/admin/read.js'],
 ['a search match outside the queue is not a row',"const found=AdminQuery.filmQueueMatches(adminLiveDistinct(facts.items),queue,searched?null:query);","const found=searched?adminLiveDistinct(facts.items):AdminQuery.filmQueueMatches(adminLiveDistinct(facts.items),queue,query);",'src/admin/read.js'],
 ['a closed Person index is typed unavailable',"if(body.state==='unavailable')return {unavailable:body.reason};","if(body.state==='unavailable')return {ids:[],next:null};",'src/admin/read.js'],
 ['AIR-1053: punctuation only is not a browse of the whole catalogue'," if(!AdminQuery.queryHasText(query))return {ids:[],next:null,typed:[]};","",'src/admin/read.js'],
 ['AIR-1053: a verdict that names no Film is typed, not nothing',"const typed=kind!=='film'?[]:","const typed=true?[]:",'src/admin/read.js'],
 ['AIR-1053: a proven absence is not a typed row',"const ADMIN_LIVE_EMPTY_VERDICTS=['absent','invalid'];","const ADMIN_LIVE_EMPTY_VERDICTS=[];",'src/admin/read.js'],
 ['AIR-1053: a cut Film page counts up to its cursor',"const examined=cut?members.items.findIndex(member=>member.key===next)+1:members.items.length;","const examined=members.items.length;",'src/admin/read.js'],
];
// The anchor is checked in the source; the test itself refuses a text that is not exactly once in the built bundle.
for(const [name,from,,file] of MUTANTS)assert.equal(fs.readFileSync(file,'utf8').split(from).length,2,'the mutation text of "'+name+'" must occur exactly once in '+file);
const run=env=>spawnSync(process.execPath,['--import','./tests/tmp-scope.mjs','tests/admin-live-all-catalogue.mjs'],{env:{...process.env,...env},encoding:'utf8',maxBuffer:1<<28});
const base=run({});
assert.equal(base.status,0,'the unmutated bundle passes: '+base.stderr.slice(-800));
const survivors=[];
for(const [name,from,to] of MUTANTS){
 const result=run({ADMIN_LIVE_ALL_MUTATION:JSON.stringify([from,to])});
 if(result.status===0)survivors.push(name);
 else assert.ok(/AssertionError/.test(result.stderr)&&!/SyntaxError|mutation text must occur/.test(result.stderr),'the mutant "'+name+'" does not fail by assertion: '+result.stderr.slice(-800));
}
assert.deepEqual(survivors,[],'surviving mutants');
console.log('admin-live-all-catalogue-mutation: ok ('+MUTANTS.length+' mutants killed)');
