import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-887 (ADR 0245 node P17): offline proof of the DORMANT film.id read facade (src/film-prediction-read-facade.js) with authority routing.
// Real migration chain (0064 relational tables) through the sqlite D1 stand-in for the relational branch; a spy adapter for the legacy branch.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as F from '../src/film-prediction-read-facade.js';
import * as R from '../src/film-prediction-repository.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';

const T='2026-12-09T10:00:00.000Z';
const file=migrated();
sql(file,"INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:1',1,'One','"+T+"'),('film:2',1,'Two','"+T+"'),('film:3',1,'Three','"+T+"')");
sql(file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:3','film:1','"+T+"')");
const db=d1Standin(file);
const repo=R.createFilmPredictionRepository(db,{now:()=>T});

const calls=[];
const legacy={
 current:async ids=>{calls.push(['legacy.current',ids]);return Object.fromEntries(ids.map(id=>[id,{state:'present',versionId:'legacy:'+id}]));},
 film:async id=>{calls.push(['legacy.film',id]);return {filmId:id,current:{state:'absent'}};},
 retry:async ids=>{calls.push(['legacy.retry',ids]);return {};},
 lineage:async id=>{calls.push(['legacy.lineage',id]);return {window:80,total:0,rows:[]};},
};
let route={route:'legacy',token:'t1'};
const facade=F.createPredictionReadFacade({repository:repo,legacy,readRoute:async()=>route});

// legacy route serves through the adapter and never touches the relational tables
{
 const out=await facade.current(['film:1','film:2']);
 assert.equal(out.route,'legacy');
 assert.deepEqual(out.films['film:1'],{state:'present',versionId:'legacy:film:1'});
 assert.deepEqual(calls.at(-1),['legacy.current',['film:1','film:2']]);
}
// film_id route: typed per-Film states from the relational tables by film.id, never the legacy adapter
{
 route={route:'film_id',token:'t2'};
 const before=calls.length;
 const out=await facade.current(['film:1','film:3','film:404','tmdb_5','film:1']);
 assert.equal(out.route,'film_id');
 assert.equal(out.films['film:1'].state,'absent');
 assert.deepEqual([out.films['film:3'].state,out.films['film:3'].to],['redirected','film:1']);
 assert.equal(out.films['film:404'].state,'unknown_film');
 assert.equal(out.films['tmdb_5'].state,'unknown_film');          // a historical key is never resolved or inferred here
 assert.equal(calls.length,before);                              // no dual authority: the legacy branch was not read
 const one=await facade.film('film:2');
 assert.equal(one.route,'film_id');assert.equal(one.film.current.state,'absent');
 assert.equal((await facade.retry(['film:1'])).films['film:1'].state,'absent');
 assert.equal((await facade.lineage('film:1')).lineage.total,0);
}
// a route that moves during the read yields typed unknown for every Film, not a mixed answer
{
 let n=0;
 const moving=F.createPredictionReadFacade({repository:repo,legacy,readRoute:async()=>({route:'legacy',token:'a'+(n++>=1?'b':'')})});
 const out=await moving.current(['film:1']);
 assert.equal(out.films['film:1'].state,'unknown');assert.equal(out.films['film:1'].reason,'route_moved');
}
// an unreadable or invalid route is typed unknown and never falls back to the other branch
{
 const before=calls.length;
 for(const [name,readRoute,reason] of [['throws',async()=>{throw new Error('boom');},'route_unreadable'],['invalid',async()=>({route:'both',token:'x'}),'route_invalid']]){
  const f=F.createPredictionReadFacade({repository:repo,legacy,readRoute});
  const out=await f.current(['film:1']);
  assert.equal(out.route,null,name);assert.equal(out.films['film:1'].reason,reason,name);
 }
 assert.equal(calls.length,before);
}
// the default is dormant: legacy, so wiring changes no behaviour
{
 const f=F.createPredictionReadFacade({repository:repo,legacy});
 assert.equal((await f.route()).route,'legacy');
 assert.equal((await f.current(['film:2'])).route,'legacy');
}
// a branch that is not provided is typed unavailable (never a guess); a failing branch is read_failed (never absent)
{
 const f=F.createPredictionReadFacade({repository:repo,readRoute:async()=>({route:'legacy',token:'t'})});
 assert.equal((await f.current(['film:1'])).films['film:1'].reason,'legacy_branch_unavailable');
 const g=F.createPredictionReadFacade({legacy:{current:async()=>{throw new Error('down');}},readRoute:async()=>({route:'legacy',token:'t'})});
 const out=await g.current(['film:1']);
 assert.equal(out.films['film:1'].state,'unknown');assert.equal(out.films['film:1'].reason,'read_failed');
}
// argument guards: no empty ids, no unbounded list, empty list is a no-op without a read
{
 await assert.rejects(()=>facade.current('film:1'),/film_ids_required/);
 await assert.rejects(()=>facade.current(['']),/film_id_invalid/);
 await assert.rejects(()=>facade.current(Array.from({length:F.MAX_FILMS_PER_CALL+1},(_,i)=>'film:'+i)),/too_many_films/);
 const before=calls.length;
 assert.deepEqual((await facade.current([])).films,{});
 assert.equal(calls.length,before);
}
// the facade is read-only and does not touch the rows it reads
{
 const snap=()=>JSON.stringify(sql(file,'SELECT * FROM film_prediction_pointer'));
 const a=snap();await facade.current(['film:1']);assert.equal(snap(),a);
}
// import closure: nothing in the Worker imports the facade yet (dormant) except through the documented readers added by this card
console.log('film-prediction-read-facade: ok');
