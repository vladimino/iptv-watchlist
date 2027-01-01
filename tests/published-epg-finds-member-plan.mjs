// AIR-993 (P1 503 incident, 2026-12-21): the Finds page statement read about 11.3M rows for one page. Its correlated
// "a Letterboxd list member already carries this TMDB film" check joined tmdb -> member -> lid, so without table statistics
// (D1 does not always have them) the planner read every member of the generation for every show (about 650 rows per show), and
// the one statement blocked the single-threaded D1 for seconds (d1_overloaded on Finds/view). The check must go tmdb -> lid ->
// member and use the member index on (programme_run_id, kind, film_id). A plan is checked, not a timing; the table has NO statistics.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as PublishedEpg from '../src/published-epg.js';
import {sqliteSync} from './sqlite-session.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-finds-member-plan-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const file=path.join(root,'w.sqlite');
const run=(text,args=[file])=>{const r=sqliteSync(args,{input:text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);return r.stdout;};
run(fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
assert.equal(run("SELECT COUNT(*) FROM sqlite_master WHERE name='sqlite_stat1';").trim(),'0','the schema has no statistics table: the plan below is the one a database without statistics gets');

const lit=value=>typeof value==='number'?String(value):"'"+String(value).replaceAll("'","''")+"'";
const plansOf=query=>{
 let at=0;
 const sql=query.sql.replace(/\?/g,()=>lit(query.params[at++]));
 assert.equal(at,query.params.length,'every parameter is bound');
 return run('EXPLAIN QUERY PLAN '+sql+';',['-bail',file]).split('\n');
};
for(const personalFacts of [false,true]){
 const query=PublishedEpg.findsPageQuery({programmeRunId:'R',from:0,to:99999999,now:1,minRating:0,minProbability:0,limit:16,personalFacts});
 const plan=plansOf(query);
 const member=plan.filter(line=>/SEARCH m /.test(line));
 assert.ok(member.length>=1,'the member lookup is in the plan');
 for(const line of member)assert.match(line,/published_epg_member_film \(programme_run_id=\? AND kind=\? AND film_id=\?\)/,'the member is found by film_id through the member index, not by reading the generation: '+line);
 const order=plan.map(line=>(/SEARCH (tmdb|lid|m) /.exec(line)||[])[1]).filter(Boolean);
 const first=order.findIndex(name=>name==='m');
 assert.ok(first>=2&&order[first-1]==='lid'&&order[first-2]==='tmdb','the member is joined after its Letterboxd id: '+order.join(','));
}
// 2027-01-01 (d1_overloaded with a collection filter): the collections condition must stay a filter. `pe` is sought by the show's Film (the redirect subquery is its key, so it is the next plan line),
// never by the listed ids, which tries every show against every listed Film.
for(const carryRunId of [null,'Q']){
 const query=PublishedEpg.findsPageQuery({programmeRunId:'R',carryRunId,from:0,to:99999999,now:1,minRating:0,minProbability:0,limit:16,predictionAuthority:'film_id',candidates:['a','b'],filmPredicate:PublishedEpg.findsFilmIdsPredicate(['a'])});
 const plan=plansOf(query),at=plan.findIndex(line=>/SEARCH pe /.test(line));
 assert.ok(at>=0,'the Film of the show is sought');
 assert.match(plan[at+1],/CORRELATED SCALAR SUBQUERY/,'the seek key of `pe` is the show Film: '+plan.slice(at,at+3).join(' / '));
}
console.log('published-epg-finds-member-plan: ok');
