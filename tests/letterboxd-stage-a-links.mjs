// AIR-996 (ADR 0246 decision 4): after the Stage A flip the Letterboxd writers take the Film from its claims. `links.json`, the fact documents and `ratings_view` are frozen: never written, and not needed.
// Real migration chain through the sqlite D1 stand-in, the real facts module and the real Ratings slice fence. The admission of a new Film end to end is in letterboxd-diary-unified-wiring.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as RatingsD1 from '../src/ratings-d1.js';
import * as PersonalStageA from '../src/personal-stage-a-route.js';
import * as PersonalStageB from '../src/personal-stage-b-route.js';
import * as PersonalStageC from '../src/personal-stage-c-route.js';
import * as PersonalControl from '../src/personal-control.js';
import {EPOCH_GUARD_SQL} from '../src/personal-guards.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-stage-a-links-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
globalThis.fetch=()=>{throw new Error('network must not be touched');};
const run=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim()?JSON.parse(r.stdout):[];};
const plain=value=>JSON.parse(JSON.stringify(value));
const AT='2026-12-01T00:00:00.000Z',SHA='a'.repeat(64);
const template=path.join(root,'template.sqlite');
run(template,fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort().map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
run(template,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1;");
const ctx=vm.createContext({URL,Date,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,AbortSignal,crypto:webcrypto,structuredClone,console,PersonalStageA,PersonalStageB,PersonalStageC,PersonalControl,RatingsD1});
vm.runInContext(fs.readFileSync('src/letterboxd-facts.js','utf8'),ctx);
ctx.derivedViewIndex=()=>{throw new Error('the view index is not read after the flip');};ctx.viewIndexD1Version=ctx.derivedViewIndex;
const F=vm.runInContext('LetterboxdFacts',ctx);
const claims=(id,list)=>`INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('${id}',2,'Synthetic','${AT}');`+list.map(([scheme,value,trusted=1,conflicting=0])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${id}','${scheme}','${value}',${trusted},${conflicting});`).join('');
const FROZEN='letterboxd/facts/links.json';
let n=0;
async function world({stage="'open',1,1",documents=true}={}){
 const file=path.join(root,'w'+(n++)+'.sqlite');fs.copyFileSync(template,file);
 run(file,claims('film:one',[['tmdb','101'],['letterboxd','lidOne']])+claims('film:two',[['tmdb','202'],['letterboxd','lidTwo']])+claims('film:movie',[['tmdb','303']])
  +claims('film:tv',[['tmdb_tv','77'],['letterboxd','lidTv']])+claims('film:bad',[['tmdb','404'],['letterboxd','lidBad',1,1]])+claims('film:lidonly',[['letterboxd','lidOnly']]));
 const DB=d1Standin(file),env={DB,BUCKET:{get:async()=>null,put:async()=>{throw new Error('unexpected R2 put');}}};
 // The frozen index knows one film only, under its historical key.
 if(documents)assert.ok((await RatingsD1.putOwned(env,FROZEN,null,{'letterboxd:lidOne':'tmdb-101','tmdb:101':'tmdb-101'})).saved);
 run(file,['A','B','C'].map(name=>`INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('${name}',${name==='A'?stage:"'open',1,1"},'${AT}');`).join(''));
 const frozen=JSON.stringify(rows(file,'SELECT key,part,etag FROM ratings_document ORDER BY key,part'));
 return {file,env,unfrozen:()=>JSON.stringify(rows(file,'SELECT key,part,etag FROM ratings_document ORDER BY key,part'))!==frozen||rows(file,'SELECT COUNT(*) AS n FROM ratings_view')[0].n!==0};
}
const facts=w=>rows(w.file,'SELECT film_id,kind,value FROM personal_fact ORDER BY film_id,kind').map(r=>r.film_id+' '+r.kind+' '+r.value);
const held=w=>rows(w.file,'SELECT source_key,kind,status,film_id FROM personal_source_observation ORDER BY source_key,kind').map(r=>[r.source_key,r.kind,r.status,r.film_id??null].join(' '));
const row=(lid,rating,date='2026-12-20',readAt='2026-12-21T08:00:00.000Z')=>({lid,rating,watchedDate:date,readAt});

// 1. One page: a known alias, a Film the frozen index never knew, an id without a Film and a contested id. Every row has its own outcome.
for(const documents of [true,false]){
 const w=await world({documents});
 const page=[row('lidOne',4),row('lidNone',5),row('lidBad',2),row('lidTwo',3),row('lidTv',null)];
 assert.deepEqual(plain(await F.planDiaryChanges(w.env,page)),[{lid:'lidOne',kind:'added',rating:4},{lid:'lidNone',kind:'added',rating:5},{lid:'lidTwo',kind:'added',rating:3},{lid:'lidTv',kind:'added',rating:null}]);
 const out=plain(await F.applyDiaryEvidence(w.env,page));
 assert.deepEqual(out,{films:5,written:3,unchanged:0,older:0,skipped:0,conflicts:1,unresolved:1,ratings:{lidOne:4,lidTwo:3},changes:[{lid:'lidOne',kind:'added',rating:4},{lid:'lidTwo',kind:'added',rating:3},{lid:'lidTv',kind:'added',rating:null}]});
 assert.deepEqual(facts(w),['film:one rating 4','film:one watched 1','film:tv watched 1','film:two rating 3','film:two watched 1']);
 assert.deepEqual(held(w),['letterboxd:lidNone rating pending ','letterboxd:lidNone watched pending ']);
 // The confirmation of a replayed plan reads the same facts.
 assert.deepEqual(plain(await F.confirmDiaryEffects(w.env,{added:[{id:'lidOne'},{id:'lidNone'}],updated:[{id:'lidTwo',rating:3},{id:'lidOne',rating:5}]})),{added:[{id:'lidOne'}],updated:[{id:'lidTwo',rating:3}]});
 // The same page again changes nothing and holds nothing twice.
 const again=plain(await F.applyDiaryEvidence(w.env,page.map(item=>({...item,readAt:'2026-12-22T08:00:00.000Z'}))));
 assert.deepEqual([again.written,again.skipped,again.unresolved,again.conflicts,again.changes],[0,3,1,1,[]]);
 assert.equal(held(w).length,2);
 // A changed rating is an update with its previous value; an older viewing loses.
 const change=[row('lidOne',4.5,'2026-12-21')];
 assert.deepEqual(plain(await F.planDiaryChanges(w.env,change)),[{lid:'lidOne',kind:'updated',from:4,rating:4.5}]);
 assert.deepEqual(plain((await F.applyDiaryEvidence(w.env,change)).changes),[{lid:'lidOne',kind:'updated',from:4,rating:4.5}]);
 const older=plain(await F.applyDiaryEvidence(w.env,[row('lidOne',1,'2026-01-01')]));
 assert.deepEqual([older.older,older.written,older.ratings],[1,0,{lidOne:4.5}]);
 assert.deepEqual(rows(w.file,"SELECT entry_kind,value FROM personal_rating_history WHERE film_id='film:one' ORDER BY rowid"),[{entry_kind:'first_observed',value:4},{entry_kind:'changed',value:4.5}]);
 assert.equal(w.unfrozen(),false);
}
// 2. Held evidence goes to the Film that owns the id later: once, also after a cut between the fact and its settlement, and never while the owner is contested.
{
 const w=await world();
 await F.applyDiaryEvidence(w.env,[row('lidNone',5)]);
 assert.deepEqual(plain(await F.attributeHeldFacts(w.env)),{written:0,changes:[]});
 run(w.file,claims('film:late',[['tmdb','505'],['letterboxd','lidNone',1,1]]));
 assert.deepEqual(plain(await F.attributeHeldFacts(w.env)),{written:0,changes:[]},'a conflicting claim owns nothing');
 run(w.file,"UPDATE film_external_id SET conflicting=0 WHERE value='lidNone';");
 const cut=await world();fs.copyFileSync(w.file,cut.file);
 assert.deepEqual(plain(await F.attributeHeldFacts(w.env)),{written:1,changes:[{lid:'lidNone',kind:'added',rating:5}]});
 assert.deepEqual(facts(w),['film:late rating 5','film:late watched 1']);
 assert.deepEqual(held(w),['letterboxd:lidNone rating attributed film:late','letterboxd:lidNone watched attributed film:late']);
 assert.deepEqual(plain(await F.attributeHeldFacts(w.env)),{written:0,changes:[]});
 const broken=d1Standin(cut.file,{onQuery:text=>{if(/UPDATE personal_source_observation/.test(text))throw new Error('cut');},onBatch:list=>{if(list.some(item=>/UPDATE personal_source_observation/.test(item.text)))throw new Error('cut');}});
 await assert.rejects(()=>F.attributeHeldFacts({...cut.env,DB:broken}));
 await F.attributeHeldFacts({...cut.env,DB:d1Standin(cut.file)});
 assert.deepEqual(facts(cut),facts(w));assert.deepEqual(held(cut),held(w));
 assert.equal(rows(cut.file,'SELECT COUNT(*) AS n FROM personal_rating_history')[0].n,1);
 // The id moves to another Film after the lookup: the fact is refused inside its batch and the evidence keeps waiting.
 const moved=await world();await F.applyDiaryEvidence(moved.env,[row('lidNone',5)]);run(moved.file,claims('film:late',[['letterboxd','lidNone']]));
 let once=false;
 const moving=d1Standin(moved.file,{onBatch:()=>{if(once)return;once=true;run(moved.file,"UPDATE film_external_id SET film_id='film:movie' WHERE value='lidNone';");}});
 assert.deepEqual(plain(await F.attributeHeldFacts({...moved.env,DB:moving})),{written:0,changes:[]},'one moved id does not stop the call');
 assert.deepEqual([facts(moved),held(moved)],[[],['letterboxd:lidNone rating pending ','letterboxd:lidNone watched pending ']]);
 await F.attributeHeldFacts(moved.env);
 assert.deepEqual(facts(moved),['film:movie rating 5','film:movie watched 1']);
 // A newer value of the Film is not overwritten by evidence that waited.
 const newer=await world();await F.applyDiaryEvidence(newer.env,[row('lidNone',5)]);run(newer.file,claims('film:late',[['letterboxd','lidNone']]));
 await F.recordFilmFacts(newer.env,'lidNone',{watched:true,rating:2},{observedAt:'2026-12-22T09:00:00.000Z',source:'owner'});
 assert.deepEqual(plain(await F.attributeHeldFacts(newer.env)),{written:0,changes:[]});
 assert.deepEqual(facts(newer),['film:late rating 2','film:late watched 1']);
}
// 2b. The same move when the first Film already holds a newer fact: no fact batch runs, and the settlement itself refuses. The evidence is not lost to the wrong Film.
{
 const w=await world();await F.applyDiaryEvidence(w.env,[row('lidNone',5)]);run(w.file,claims('film:late',[['letterboxd','lidNone']]));
 await F.recordFilmFacts(w.env,'lidNone',{watched:true,rating:2},{observedAt:'2026-12-22T09:00:00.000Z',source:'owner'});
 let once=false;
 const DB=d1Standin(w.file,{onBatch:()=>{if(once)return;once=true;run(w.file,"UPDATE film_external_id SET film_id='film:movie' WHERE value='lidNone';");}});
 await F.attributeHeldFacts({...w.env,DB});
 assert.ok(once);assert.deepEqual(held(w),['letterboxd:lidNone rating pending ','letterboxd:lidNone watched pending ']);
 await F.attributeHeldFacts(w.env);
 assert.deepEqual(facts(w),['film:late rating 2','film:late watched 1','film:movie rating 5','film:movie watched 1']);
}
// 2c. Evidence carries the guards of a fact: a stale sync epoch or a stage that closed after it was read writes and settles nothing.
{
 const stale=env=>({...env,ratingsFence:{guard:[EPOCH_GUARD_SQL,[999]],hard:true}}),refused=error=>error.code==='write_contention';
 const w=await world();
 await assert.rejects(()=>F.applyDiaryEvidence(stale(w.env),[row('lidNone',5)]),refused);
 assert.deepEqual(held(w),[]);
 const closing=()=>{let once=false;return d1Standin(w.file,{onBatch:list=>{if(once||!list.some(item=>/INTO personal_source_observation/.test(item.text)))return;once=true;run(w.file,"UPDATE personal_stage SET state='held' WHERE stage='A';");}});};
 await assert.rejects(()=>F.applyDiaryEvidence({...w.env,DB:closing()},[row('lidNone',5)]),refused);
 run(w.file,"UPDATE personal_stage SET state='open' WHERE stage='A';");assert.deepEqual(held(w),[]);
 await F.applyDiaryEvidence(w.env,[row('lidNone',5)]);run(w.file,claims('film:late',[['letterboxd','lidNone']]));
 await F.recordFilmFacts(w.env,'lidNone',{watched:true,rating:2},{observedAt:'2026-12-22T09:00:00.000Z',source:'owner'});
 const waiting=['letterboxd:lidNone rating pending ','letterboxd:lidNone watched pending '];
 await assert.rejects(()=>F.attributeHeldFacts(stale(w.env)),refused);
 assert.deepEqual(held(w),waiting);
}
// 2d. What an attribution reports: a changed rating with its previous value, no repeat of the same value, and the last of several readings (5, 4, then 5 again).
{
 const w=await world(),page=(rating,hour)=>F.applyDiaryEvidence(w.env,[row('lidNone',rating,'2026-12-20','2026-12-21T0'+hour+':00:00.000Z')]);
 await page(5,1);await page(4,2);await page(5,3);
 run(w.file,claims('film:late',[['letterboxd','lidNone']])+"UPDATE personal_source_observation SET source='letterboxd_diary';");
 await F.recordFilmFacts(w.env,'lidNone',{watched:true,rating:3},{observedAt:'2026-12-01T00:00:00.000Z',source:'letterboxd_film_page'});
 assert.deepEqual(plain(await F.attributeHeldFacts(w.env)),{written:1,changes:[{lid:'lidNone',kind:'updated',from:3,rating:5}]});
 assert.deepEqual(facts(w),['film:late rating 5','film:late watched 1']);
 const same=await world();await F.applyDiaryEvidence(same.env,[row('lidNone',3)]);run(same.file,claims('film:late',[['letterboxd','lidNone']]));
 await F.recordFilmFacts(same.env,'lidNone',{watched:true,rating:3},{observedAt:'2026-12-01T00:00:00.000Z',source:'letterboxd_film_page'});
 assert.deepEqual(plain(await F.attributeHeldFacts(same.env)),{written:0,changes:[]});
}
// 2e. The page read uses the partial index of open evidence, not a scan of the settled rows.
{
 const w=await world(),seen=[];await F.attributeHeldFacts({...w.env,DB:d1Standin(w.file,{onQuery:text=>seen.push(text)})});
 const text=seen.find(item=>/FROM personal_source_observation o JOIN/.test(item));assert.ok(text);
 const plan=sqliteSync(['-bail',w.file],{input:'EXPLAIN QUERY PLAN '+text.replace('LIMIT ?','LIMIT 100')+';',encoding:'utf8'}).stdout;
 assert.match(plan,/o USING INDEX personal_source_observation_open/);assert.doesNotMatch(plan,/SCAN o\s*$/m);
}
// 3. The links are answers about claims: nothing is written, a contested or different owner is a conflict, a missing one is typed.
{
 const w=await world();
 assert.equal(await F.linkFilm(w.env,{letterboxd:'lidTwo',tmdb:'202'}),'film:two');
 assert.equal(await F.linkTmdbOnly(w.env,'303'),'film:movie');
 assert.equal(await F.linkLidOnly(w.env,'lidTv'),'film:tv');
 for(const [name,call,code] of [
  ['two Films',()=>F.linkFilm(w.env,{letterboxd:'lidOne',tmdb:'202'}),'alias_conflict'],
  ['contested',()=>F.linkFilm(w.env,{letterboxd:'lidBad'}),'alias_conflict'],
  ['lid-only with a movie',()=>F.linkLidOnly(w.env,'lidTwo'),'alias_conflict'],
  ['unknown movie',()=>F.linkTmdbOnly(w.env,'999'),'stage_a_film_unresolved'],
  ['no id',()=>F.linkFilm(w.env,{}),'invalid_identity']])await assert.rejects(call,error=>error.code===code,name);
 const bridge=(lid,tmdb)=>F.bridgeDiaryFilm(w.env,{lid,tmdb}).then(plain);
 assert.deepEqual(await bridge('lidTwo','202'),{state:'linked',factKey:'film:two'});
 assert.deepEqual(await bridge('lidFresh','303'),{state:'linked',factKey:'film:movie'},'an unclaimed lid is proved by the claim step');
 assert.deepEqual(await bridge('lidFresh','202'),{state:'conflict'},'the movie already has another Letterboxd id');
 assert.deepEqual(await bridge('lidOne','202'),{state:'conflict'});
 assert.deepEqual(await bridge('lidOnly','303'),{state:'conflict'});
 assert.deepEqual(await bridge('lidBad','404'),{state:'conflict'});
 assert.deepEqual(await bridge('lidFresh','999'),{state:'absent'});
 assert.deepEqual(plain(await F.reprojectDiaryFilm(w.env,'lidTwo')),{state:'projected'});
 assert.deepEqual(plain(await F.reprojectDiaryFilm(w.env,'lidFresh')),{state:'absent'});
 const seen=async lid=>{const {factKey,tmdbAlias,fence}=await F.linksObservation(w.env,lid);assert.ok(fence);return [factKey,tmdbAlias];};
 assert.deepEqual([await seen('lidTwo'),await seen('lidOnly'),await seen('lidFresh')],[['film:two','202'],['film:lidonly',null],[null,null]]);
 assert.equal(w.unfrozen(),false);assert.deepEqual(facts(w),[]);
}
// 4. A flip that is not open refuses every one of these writes; the documents are never the fallback.
for(const stage of ["'held',1,1","'open',2,1"]){
 const w=await world({stage});
 for(const call of [()=>F.applyDiaryEvidence(w.env,[row('lidOne',4)]),()=>F.planDiaryChanges(w.env,[row('lidOne',4)]),()=>F.confirmDiaryEffects(w.env,{added:[{id:'lidOne'}],updated:[]}),()=>F.attributeHeldFacts(w.env),()=>F.linkFilm(w.env,{letterboxd:'lidTwo'}),()=>F.linkTmdbOnly(w.env,'202'),()=>F.bridgeDiaryFilm(w.env,{lid:'lidTwo',tmdb:'202'})])
  await assert.rejects(call,error=>error.code==='stage_a_unavailable');
 assert.equal(w.unfrozen(),false);assert.deepEqual([facts(w),held(w)],[[],[]]);
}
// 5. The rated archive writes a movie row through the TMDB claim and a TV row through the lid. Exactly one lid-only writer keeps its name.
{
 const source=fs.readFileSync('src/letterboxd-rated-candidates.js','utf8');
 assert.equal(source.split('async function writeLidRating(').length,2);
 const w=await world(),scope=vm.createContext({LetterboxdFacts:F});
 const body=name=>{const start=source.indexOf('  async function '+name+'(');return source.slice(start,source.indexOf('\n  }\n',start)+4);};
 vm.runInContext(body('writeRating')+body('writeTvRating')+'globalThis.w={writeRating,writeTvRating};',scope);
 await scope.w.writeRating(w.env,'303',{rating:4},'2026-12-01T00:00:00.000Z',SHA);
 await scope.w.writeTvRating(w.env,'lidTv',{rating:3.5},'2026-12-01T00:00:00.000Z',SHA);
 assert.deepEqual(facts(w),['film:movie rating 4','film:movie watched 1','film:tv rating 3.5','film:tv watched 1']);
 assert.equal(w.unfrozen(),false);
}
// 6. One archive item: the Letterboxd claim, else the TMDB claim of a Film without another Letterboxd id. The preview answers the same.
{
 const w=await world({documents:false}),target=async links=>plain(await PersonalStageA.archiveTarget(w.env,links));
 const cases=[
  [{letterboxd:'lidTwo',tmdb:'202'},{state:'owned',filmId:'film:two',links:{letterboxd:'lidTwo',tmdb:'202'}}],
  [{letterboxd:'lidFresh',tmdb:'303'},{state:'owned',filmId:'film:movie',links:{tmdb:'303'}}],
  [{letterboxd:'lidFresh',tmdb:'202'},{state:'conflict'}],
  [{letterboxd:'lidOne',tmdb:'202'},{state:'conflict'}],
  [{letterboxd:'lidBad',tmdb:'404'},{state:'conflict'}]];
 for(const [links,expected] of cases){const got=await target(links);if(expected.state==='conflict')assert.equal(got.state,'conflict',JSON.stringify(links));else assert.deepEqual(got,expected);}
 assert.equal((await target({letterboxd:'lidFresh',tmdb:'999'})).state,'unresolved');
 const preview=await PersonalStageA.previewArchiveFacts(w.env,cases.map(([links])=>links));
 assert.deepEqual(Object.values(preview.byKey).map(item=>item.filmId||item.reason),['film:two','film:movie','stage_a_identity_conflict','stage_a_identity_conflict','stage_a_identity_conflict']);
 const observations=[{fact:'rating',observation:await F.observation({factKey:'film:movie',fact:'rating',value:4,observedAt:AT,source:'letterboxd_export',sourceRef:SHA})}];
 await F.recordObservations(w.env,'tmdb-303',(await target(cases[1][0])).links,observations,{archive:true});
 assert.deepEqual(facts(w),['film:movie rating 4']);
}
// 7. The lifecycle readers of a rating read no frozen document, with or without the shared cache.
{
 const w=await world();await F.recordFilmFacts(w.env,'lidTwo',{watched:true,rating:3},{observedAt:AT,source:'letterboxd_film_page'});
 const read=[],env={...w.env,DB:d1Standin(w.file,{onQuery:(text,...rest)=>{read.push(text+JSON.stringify(rest));}})};
 assert.deepEqual([await F.confirmedFilmRating(env,'lidTwo',{}),await F.confirmedFilmRating(env,'lidTwo'),await F.confirmedFilmRating(env,'lidNone',{})],[3,3,null]);
 await F.recordFilmFacts(env,'lidTwo',{watched:true,rating:2},{observedAt:'2026-12-02T00:00:00.000Z',source:'letterboxd_film_page'});
 assert.ok(read.length>0);assert.deepEqual(read.filter(text=>/letterboxd\/facts\//.test(text)),[]);
}
console.log('letterboxd-stage-a-links: ok');
