// AIR-1039. The frozen Ratings tables are empty and will be dropped: the parts that already no longer depend on them must keep working without them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {casOwned,observeOwned,overlayFactView,overlayView,projectView,putOwned,readOwned,readRatingsAuthority,viewItems} from '../src/ratings-d1.js';
import {combinedFenceStatements,readHandoverStatus} from '../src/personal-consumer-exits.js';
import {planLetterboxdClaim} from '../src/canonical-letterboxd-claim.js';
import {readFilmAggregate} from '../src/film-aggregate.js';
import {currentGeneration,readFindsPage} from '../src/published-epg.js';
import {installLocalD1} from '../scripts/local-d1.mjs';
import {loadLocalCatalog} from '../scripts/local-fixtures.mjs';
import {importFixtures} from '../scripts/local-store.mjs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {workerBundle} from './worker-bundle.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'retired-tables-')),file=path.join(dir,'d1.sqlite');
const run=text=>{const result=sqliteSync(['-bail',file],{input:text});assert.equal(result.status,0,result.stderr);};
for(const name of fs.readdirSync(new URL('../migrations/',import.meta.url)).filter(item=>item.endsWith('.sql')).sort())run(fs.readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
run("UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1;");
const d1=d1Standin(file),env={RATINGS_DB_REQUIRED:'on'};
assert.equal((await readRatingsAuthority(d1,env)).ready,true);
run('DROP TABLE IF EXISTS ratings_view;DROP TABLE IF EXISTS ratings_document;');
assert.equal((await readRatingsAuthority(d1,env)).ready,true,'the Ratings domain does not depend on the retired tables');
// The handover proof and its fence run without the tables: only an open Stage C proves anything.
run("INSERT INTO watchlist_authority VALUES (1,'d1',1,'open') ON CONFLICT(id) DO UPDATE SET mode='d1',generation=1,writes='open';");
assert.deepEqual([(await readHandoverStatus({DB:d1})).ok,(await readHandoverStatus({DB:d1})).evidence],[false,null]);
run("INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('C','open',1,1,'2026-12-01T00:00:00.000Z');");
{
 const proof=await readHandoverStatus({DB:d1});
 assert.equal(proof.ok,true);
 await d1.batch(combinedFenceStatements(proof.evidence).map(([sql,params])=>d1.prepare(sql).bind(...params)));
}
run('DELETE FROM personal_stage;');
run('DROP TABLE ratings_domain_cas;');
await assert.rejects(readRatingsAuthority(d1,env),error=>error.code==='ratings_domain_unavailable','a missing CAS table is still a partial schema');

// The changed read paths of a flipped store (Stage A open, as production) work with the view table gone: the facts come from `personal_fact`.
{
 const catalog=await loadLocalCatalog(),bucket=new MemoryBucket();
 await importFixtures(bucket,catalog);
 const store=path.join(dir,'local.sqlite'),db=d1Standin(store),local={BUCKET:bucket,DB:db,RATINGS_DB_REQUIRED:'on'};
 await installLocalD1(local,{catalog});
 await db.prepare('DROP TABLE IF EXISTS ratings_view').run();
 const frozen={'movie-1':{actualRating:1,watched:false,watchlist:false,fingerprintHash:'h'}};
 assert.deepEqual(await overlayView(local,frozen),{'movie-1':{fingerprintHash:'h'}},'the frozen personal fields are dropped');
 assert.deepEqual(await viewItems(local,['movie-1'],frozen),{'movie-1':{fingerprintHash:'h'}});
 const facts=await overlayFactView(local,{});
 assert.deepEqual([facts['movie-1'],facts.tmdb_900001],[{watched:true,actualRating:4.5},{watched:true,actualRating:4.5}],'the relational facts under both claim aliases');
 assert.deepEqual(await projectView(local,[{factKey:'k',links:{letterboxd:'movie-1'}}]),{owned:true,changed:0});
 const pin=await currentGeneration(local),now=Date.now();
 const page=await readFindsPage(local,{programmeRunId:pin.programmeRunId,generation:pin.generation,from:now-96*3600000,to:now+96*3600000,now,predictionAuthority:'film_id'});
 assert.ok(Array.isArray(page.tmdbIds));
 const claim=await planLetterboxdClaim(local,{lid:'movie-1',tmdb:'900001'});
 assert.deepEqual([claim.verdict,claim.reason],['not_proved','lineage_absent'],'the relational planner answered from the Personal rows');
 // The Film aggregate without the view table: identity and sections are served, and the unflipped Personal path (this module has no Worker scope) refuses.
 const aggregate=await readFilmAggregate(local,'movie-1');
 assert.equal(aggregate.http,200);
 assert.deepEqual([aggregate.body.personal.status,aggregate.body.personal.reason],['unavailable','personal_unavailable']);
 assert.equal(aggregate.body.predictions.coverage.status!==undefined,true,'the coverage read did not need the view table');
 assert.notEqual(aggregate.body.predictions.status,'unavailable');
 // AIR-1039: with the flip recorded the aggregate reads neither table. The Personal scope is absent from this module import, so a stand-in names the relational answer.
 await db.prepare('DROP TABLE IF EXISTS ratings_document').run();
 globalThis.PersonalStageA={aggregatePersonal:async()=>({status:'present',source:'d1:personal',token:null})};
 try{
  const flipped=await readFilmAggregate(local,'movie-1');
  assert.equal(flipped.http,200);
  assert.deepEqual([flipped.body.personal.status,flipped.body.predictions.coverage.status,flipped.body.predictions.coverage.basis],['present','complete','film_claims']);
  assert.notEqual(flipped.body.predictions.status,'unavailable');
 }finally{delete globalThis.PersonalStageA;}
 // AIR-1039: the lid-only and attached-pair link writers neither read nor write the Ratings tables after the flip.
 // These writers are Worker-scope modules without exports: run them from the built bundle.
 const context=vm.createContext({URL,URLSearchParams,TextEncoder,TextDecoder,Uint8Array,AbortSignal,AbortController,crypto:webcrypto,structuredClone,console:{log(){},warn(){},error(){}},Response,Request,Headers,setTimeout,clearTimeout,atob,btoa});
 vm.runInContext(fs.readFileSync(workerBundle().index,'utf8').replace(/^export default /m,'globalThis.__default=').replace(/^export \{[^}]*\};?/gm,'').replace(/^export (const|async function|function|class) /gm,'$1 ').replace(/^import .*$/gm,''),context);
 const Facts=vm.runInContext('LetterboxdFacts',context);
 const linkCalls=()=>[
  ()=>Facts.linksObservation(local,'Zz9'),
  ()=>Facts.linkLidOnly(local,'Zz9'),
  ()=>Facts.linkAttachedPair(local,{lid:'Zz9',tmdb:'900009',extra:[['SELECT ?',[1]]],statementsFor:()=>[]}),
  ()=>Facts.completeAttachedLink(local,{lid:'Zz9',tmdb:'900009'}),
 ];
 const answers=[];for(const call of linkCalls())answers.push(await call());
 assert.deepEqual([answers[0].fence.flipped,answers[0].tmdbAlias,answers[1],answers[2].state,answers[3].state],[true,null,'lb-Zz9','linked','complete']);
 // AIR-1039: the fact keys of the flipped Stage A are absent documents that refuse writes, without either table.
 const factKeys=['letterboxd/facts/links.json','letterboxd/facts/films/lb-Zz9.json','letterboxd/facts/scans/watchlist.json'];
 for(const key of factKeys){
  assert.deepEqual(await readOwned(local,key),{owned:true,value:null,etag:null},key);
  assert.deepEqual(await observeOwned(local,key),{owned:true,value:null,fence:{key,parts:0,etag:null}},key);
  assert.deepEqual(await putOwned(local,key,null,{a:1}),{owned:true,saved:null,refused:true},key);
  await assert.rejects(casOwned(local,key,{},value=>({...value,a:1})),{code:'write_contention'},key);
 }
 // A held Stage A refuses the read and the projection; neither falls back to a table.
 await db.prepare("UPDATE personal_stage SET state='held',generation=generation+1 WHERE stage='A'").run();
 await assert.rejects(readOwned(local,factKeys[0]),{code:'ratings_domain_unavailable'});
 await assert.rejects(projectView(local,[{factKey:'k',links:{letterboxd:'movie-1'}}]),{code:'ratings_domain_fence'});
 assert.deepEqual(await putOwned(local,factKeys[0],null,{a:1}),{owned:true,saved:null,refused:true});
 await db.prepare("UPDATE personal_stage SET state='open',generation=flip_generation WHERE stage='A'").run();
 // Without the flip the Finds page has no source of consumed facts: a typed refusal, never a page that treats every Film as unconsumed.
 await db.prepare("DELETE FROM personal_stage WHERE stage='A'").run();
 for(const call of linkCalls())await assert.rejects(call(),{code:'stage_a_unavailable'},'before the flip the link writers refuse rather than treat the absent document as empty');
 await assert.rejects(readFindsPage(local,{programmeRunId:pin.programmeRunId,generation:pin.generation,from:0,to:now,now,predictionAuthority:'film_id'}),error=>error.code==='published_epg_unavailable');
}
fs.rmSync(dir,{recursive:true,force:true});
console.log('personal-retired-tables OK');
