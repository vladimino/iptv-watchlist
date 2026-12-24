// AIR-1004. With Personal Stage A open the slice fence (ADR 0246 decision 6.2(b)) refuses every write of `letterboxd/facts/links.json`. The Letterboxd writers take identity from the Film claims
// instead and never write that document; a Diary film without a Film claim is kept as a source observation and does not cost the rest of the page.
// Real built Worker bundle, scratch SQLite on the active migration chain, synthetic data only.
import assert from 'node:assert/strict';
import {tmdbOf} from './letterboxd-feed-fixture.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {d1Standin} from './d1-standin.mjs';
import {workerBundle} from './worker-bundle.mjs';
import {ALL_ACTIVE} from './personal-g1-numbered.mjs';
import {filmSql,claimSql,markerSql} from './personal-facts-support.mjs';
import {diaryPage,diaryRow,RUN,QUEUE,CURSOR} from './ratings-harness.mjs';

const source=fs.readFileSync(workerBundle().index,'utf8')
 .replace(/^export default /m,'globalThis.__default=').replace(/^export \{[^}]*\};?/gm,'')
 .replace(/^export (const|async function|function|class) /gm,'$1 ').replace(/^import .*$/gm,'');
let network=()=>{throw new Error('no network');};
const context=vm.createContext({URL,URLSearchParams,TextEncoder,TextDecoder,Uint8Array,AbortSignal,AbortController,crypto:webcrypto,structuredClone,
 console:{log(){},warn(){},error(){}},Response,Request,Headers,setTimeout,clearTimeout,atob,btoa,fetch:url=>network(url)});
vm.runInContext(source,context);
const Facts=vm.runInContext('LetterboxdFacts',context),Ratings=vm.runInContext('RatingsD1',context);

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-stage-a-link-'));
process.on('exit',()=>fs.rmSync(root,{recursive:true,force:true}));
// The migration chain is applied once; every world is a copy of that file.
const template=path.join(root,'template.sqlite');
{const DB=d1Standin(template);for(const name of ALL_ACTIVE)DB.sql(fs.readFileSync('migrations/'+name,'utf8'));}
let counter=0;
// `old1` is linked before the flip and has a trusted Film claim; `bare` is linked before the flip and has no Film claim.
// `new1` has a Film claim and no alias yet.
async function world({flipped,marker=markerSql('A')}){
 const file=path.join(root,'w'+(counter++)+'.sqlite');fs.copyFileSync(template,file);
 const DB=d1Standin(file);
 DB.sql("UPDATE ratings_domain_authority SET mode='d1',cutover='open',generation=1;UPDATE prediction_domain_authority SET mode='d1',writes='open' WHERE id=1;"
  +filmSql('film:old')+filmSql('film:new')+claimSql('film:old','letterboxd','old1')+claimSql('film:old','tmdb','101')+claimSql('film:new','letterboxd','new1'));
 const env={DB,RATINGS_DB_REQUIRED:'on',BUCKET:{get:async()=>null,put:async()=>{throw new Error('unexpected R2 write');}}};
 await Facts.linkFilm(env,{letterboxd:'old1'});
 await Facts.linkFilm(env,{letterboxd:'bare'});
 if(flipped)DB.sql(marker);
 return env;
}
// The stored index is read from the fixture table itself: after the flip the domain answers it as absent (AIR-1039).
const aliases=async env=>Object.keys(JSON.parse((await env.DB.prepare("SELECT body FROM ratings_document WHERE key='letterboxd/facts/links.json' ORDER BY part").all()).results.map(row=>row.body).join(''))).sort();
const facts=async env=>(await env.DB.prepare('SELECT film_id,kind FROM personal_fact ORDER BY film_id,kind').all()).results.map(row=>row.film_id+':'+row.kind);
const item=lid=>({lid,watchedDate:'2026-12-20',rating:4,readAt:'2026-12-21T10:00:00.000Z'});
const writers={
 linkFilm:env=>Facts.linkFilm(env,{letterboxd:'new1'}),
 linkLidOnly:env=>Facts.linkLidOnly(env,'new1'),
 linkTmdbOnly:env=>Facts.linkTmdbOnly(env,'555'),
 bridgeDiaryFilm:env=>Facts.bridgeDiaryFilm(env,{lid:'old1',tmdb:'101'}),
 applyDiaryEvidence:env=>Facts.applyDiaryEvidence(env,[item('old1'),item('new1')]),
};

// Control: before the flip every one of these writers succeeds, except the lid-only key, which exists only after it (AIR-1039).
for(const [name,write] of Object.entries(writers)){
 const env=await world({flipped:false});
 if(name==='linkLidOnly')await assert.rejects(write(env),{code:'stage_a_unavailable'},name+' before the flip');
 else await assert.doesNotReject(write(env),name+' before the flip');
}

const rowsOf=async(env,sql)=>(await env.DB.prepare(sql).all()).results;
const kept=async env=>(await rowsOf(env,'SELECT claimed_value,kind,status,film_id FROM personal_source_observation ORDER BY claimed_value,kind')).map(row=>[row.claimed_value,row.kind,row.status,row.film_id].join(':'));
const FROZEN=['letterboxd:bare','letterboxd:old1'];
const FILM_PERSON_D1="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;"
 +"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const plain=value=>JSON.parse(JSON.stringify(value));

// After the flip every one succeeds too, and the frozen index is not touched.
for(const [name,write] of Object.entries(writers)){
 const env=await world({flipped:true});
 await assert.doesNotReject(write(env),name+' after the flip');
 assert.deepEqual(await aliases(env),FROZEN,name+': the index stays frozen');
}
// A recorded flip that is not open fails closed: no document and no relational write.
for(const [name,write] of Object.entries(writers)){
 const env=await world({flipped:true,marker:markerSql('A',{state:'held'})});
 await assert.rejects(write(env),{code:'stage_a_unavailable'},name+' while the stage is held');
 assert.deepEqual(await facts(env),[],name);assert.deepEqual(await kept(env),[],name);
}

// One page with a known film, a new claimed film, a linked film without a claim and an unknown film.
{
 const env=await world({flipped:true}),page=[item('bare'),item('old1'),item('new1'),item('none')];
 assert.deepEqual(plain(await Facts.planDiaryChanges(env,page)).map(change=>change.kind),['added','added','added','added']);
 const first=plain(await Facts.applyDiaryEvidence(env,page));
 assert.deepEqual(await facts(env),['film:new:rating','film:new:watched','film:old:rating','film:old:watched']);
 assert.deepEqual(first.unresolved,['bare','none']);
 assert.deepEqual(first.changes.map(change=>change.lid),['old1','new1'],'a kept observation is not a change');
 assert.deepEqual(first.ratings,{old1:4,new1:4});assert.equal(first.written,2);
 const pending=['bare:rating:pending:','bare:watched:pending:','none:rating:pending:','none:watched:pending:'];
 assert.deepEqual(await kept(env),pending);
 assert.deepEqual(await aliases(env),FROZEN);

 // The same page again: written films are neither due nor planned, the kept observations are not duplicated.
 assert.deepEqual(plain(await Facts.planDiaryChanges(env,page)).map(change=>change.lid),['bare','none']);
 const again=plain(await Facts.applyDiaryEvidence(env,page));
 assert.equal(again.skipped,2);assert.equal(again.written,0);assert.deepEqual(again.changes,[]);assert.deepEqual(again.ratings,{old1:4,new1:4});
 assert.deepEqual(await kept(env),pending);
 // Replay confirmation reads the facts.
 const shown=plain(await Facts.confirmDiaryEffects(env,{added:[{id:'old1'},{id:'none'}],updated:[{id:'new1',rating:4},{id:'old1',rating:3}]}));
 assert.deepEqual(shown,{added:[{id:'old1'}],updated:[{id:'new1',rating:4}]});
 // A changed rating is an update with the stored previous value.
 const edit={...item('old1'),rating:4.5,readAt:'2026-12-21T12:00:00.000Z'};
 const changed=plain(await Facts.planDiaryChanges(env,[edit]));
 assert.equal(changed[0].kind,'updated');assert.equal(changed[0].from,4);
 assert.equal((await Facts.applyDiaryEvidence(env,[edit])).written,1);

 // Admission claims `none`: its kept observations become facts, without the page, and are closed once.
 env.DB.sql(filmSql('film:none')+claimSql('film:none','letterboxd','none'));
 assert.deepEqual(plain(await Facts.attributeDiaryObservations(env)),{settled:{none:4},changes:[{lid:'none',kind:'added',rating:4}]});
 assert.deepEqual((await facts(env)).filter(fact=>fact.startsWith('film:none')),['film:none:rating','film:none:watched']);
 assert.deepEqual(await kept(env),['bare:rating:pending:','bare:watched:pending:','none:rating:attributed:film:none','none:watched:attributed:film:none']);
 assert.deepEqual(plain(await Facts.attributeDiaryObservations(env)),{settled:{},changes:[]});
}
// A kept observation never overrides a newer fact.
{
 const env=await world({flipped:true});
 await Facts.applyDiaryEvidence(env,[item('none')]);
 env.DB.sql(filmSql('film:none')+claimSql('film:none','letterboxd','none'));
 await Facts.applyDiaryEvidence(env,[{...item('none'),rating:2,readAt:'2026-12-22T10:00:00.000Z'}]);
 assert.equal((await rowsOf(env,"SELECT value FROM personal_fact WHERE film_id='film:none' AND kind='rating'"))[0].value,2);
 assert.ok((await kept(env)).every(row=>row.endsWith(':attributed:film:none')));
}
// A contested claim is kept as a conflict and is not attributed.
{
 const env=await world({flipped:true});
 env.DB.sql(filmSql('film:x')+claimSql('film:x','letterboxd','none',{conflicting:1}));
 assert.deepEqual(plain((await Facts.applyDiaryEvidence(env,[item('none'),item('old1')])).unresolved),['none']);
 assert.deepEqual(await kept(env),['none:rating:conflict:','none:watched:conflict:']);
}
// The bridge judges by the claims: another Film's movie is a conflict, an unclaimed movie is retried, a claimed pair is linked.
{
 const env=await world({flipped:true});
 env.DB.sql(claimSql('film:new','tmdb','202'));
 assert.equal((await Facts.bridgeDiaryFilm(env,{lid:'old1',tmdb:'202'})).state,'conflict');
 await assert.rejects(Facts.bridgeDiaryFilm(env,{lid:'old1',tmdb:'999'}),{code:'stage_a_film_unresolved'});
 assert.equal((await Facts.bridgeDiaryFilm(env,{lid:'new1',tmdb:'202'})).state,'linked');
}
// The identity check goes on for an id without a claim (it is what creates the claim), and names no movie for it.
{
 const env=await world({flipped:true}),links=await Facts.diaryLinks(env,['none','old1']);
 assert.deepEqual(plain(links.get('none')),{factKey:'lb-none',tmdb:null});
 assert.equal(links.get('old1').tmdb,'101');
}
// The guards of an attached-pair link still commit in one batch, and a guard that does not hold refuses it.
{
 const env=await world({flipped:true}),guard=ok=>["UPDATE ratings_domain_cas SET ok=CASE WHEN "+ok+" THEN 1 ELSE 0 END WHERE id=1",[]];
 let states=[];
 const link=ok=>Facts.linkAttachedPair(env,{lid:'old1',tmdb:'101',extra:[guard('1')],statementsFor:state=>{states.push(state);return [["UPDATE film SET original_title='settled' WHERE id='film:old'",[]],guard(ok)];},blocked:false});
 await assert.rejects(link('0'),{code:'write_contention'});
 const title=async()=>(await rowsOf(env,"SELECT original_title AS t FROM film WHERE id='film:old'"))[0].t;
 assert.notEqual(await title(),'settled');
 await link('1');assert.equal(await title(),'settled');assert.deepEqual(states,['linked','linked']);
 assert.deepEqual(await aliases(env),FROZEN);
}

// A frozen alias that names a movie never decides the Film: half a claim pair or a corrected movie costs neither the page nor the film.
for(const [name,claims,owner] of [
 ['only the movie is claimed',filmSql('film:a')+claimSql('film:a','tmdb','303'),null],
 ['only the id is claimed',filmSql('film:a')+claimSql('film:a','letterboxd','a1'),'film:a'],
 ['the id belongs to another Film than the frozen movie',filmSql('film:x')+claimSql('film:x','tmdb','303')+filmSql('film:a')+claimSql('film:a','letterboxd','a1')+claimSql('film:a','tmdb','404'),'film:a'],
]){
 const env=await world({flipped:false});await Facts.linkFilm(env,{letterboxd:'a1',tmdb:'303'});env.DB.sql(markerSql('A')+claims);
 const out=plain(await Facts.applyDiaryEvidence(env,[item('a1'),item('old1')]));
 assert.deepEqual(out.unresolved,owner?[]:['a1'],name);assert.deepEqual(out.changes.map(change=>change.lid),owner?['a1','old1']:['old1'],name);
 assert.deepEqual((await facts(env)).filter(fact=>!fact.startsWith('film:old')),owner?[owner+':rating',owner+':watched']:[],name);
 assert.deepEqual(plain(await Facts.planDiaryChanges(env,[item('a1')])).length,owner?0:1,name);
}
// A rating changed A, B, A while no Film claims the id ends as A.
{
 const env=await world({flipped:true});
 for(const [rating,hour] of [[4,'10'],[2,'11'],[4,'12']])await Facts.applyDiaryEvidence(env,[{...item('none'),rating,readAt:'2026-12-21T'+hour+':00:00.000Z'}]);
 env.DB.sql(filmSql('film:none')+claimSql('film:none','letterboxd','none'));
 assert.deepEqual(plain((await Facts.attributeDiaryObservations(env)).settled),{none:4});
}
// Attribution reports what changed by value: nothing for the same rating at a newer date, the stored rating when that one is newer.
for(const [name,stored,at,expected] of [
 ['same values',{watched:true,rating:4},'2025-12-01T00:00:00.000Z',{settled:{none:4},changes:[]}],
 ['newer stored rating',{rating:2},'2026-12-22T00:00:00.000Z',{settled:{none:2},changes:[{lid:'none',kind:'added',rating:2}]}],
 ['older stored rating',{watched:true,rating:2},'2025-12-01T00:00:00.000Z',{settled:{none:4},changes:[{lid:'none',kind:'updated',from:2,rating:4}]}],
]){
 const env=await world({flipped:true});await Facts.applyDiaryEvidence(env,[item('none')]);
 env.DB.sql(filmSql('film:none')+claimSql('film:none','tmdb','707'));
 const observations=[];for(const [fact,value] of Object.entries(stored))observations.push({fact,observation:await Facts.observation({factKey:'tmdb-707',fact,value,observedAt:at,source:'letterboxd_export'})});
 await Facts.recordObservations(env,'tmdb-707',{tmdb:'707'},observations);
 env.DB.sql(claimSql('film:none','letterboxd','none'));
 assert.deepEqual(plain(await Facts.attributeDiaryObservations(env)),expected,name);
}
// A film admitted between two runs that has left the page is reported by the next page.
{
 const env=await world({flipped:true});await Facts.applyDiaryEvidence(env,[item('none')]);
 env.DB.sql(filmSql('film:none')+claimSql('film:none','letterboxd','none'));
 const out=plain(await Facts.applyDiaryEvidence(env,[item('old1')]));
 assert.deepEqual(out.changes.map(change=>change.lid),['old1']);assert.deepEqual(out.attributed,[{lid:'none',kind:'added',rating:4}]);
}
// A kill between the fact and the settlement repeats a no-op and closes the observation.
{
 const env=await world({flipped:true});await Facts.applyDiaryEvidence(env,[item('none')]);
 env.DB.sql(filmSql('film:none')+claimSql('film:none','letterboxd','none'));await Facts.attributeDiaryObservations(env);
 env.DB.sql("UPDATE personal_source_observation SET status='pending',film_id=NULL WHERE claimed_value='none';");
 assert.deepEqual(plain(await Facts.attributeDiaryObservations(env)),{settled:{none:4},changes:[]});
 assert.ok((await kept(env)).every(row=>row.endsWith(':attributed:film:none')));
}
// A backlog longer than one call is taken in whole films: none is reported without its rating, and none twice.
{
 const env=await world({flipped:true}),lids=Array.from({length:21},(_,i)=>'q'+String(i).padStart(2,'0'));
 await Facts.applyDiaryEvidence(env,[{...item('q00'),rating:null},...lids.slice(1).map(item)]);
 env.DB.sql(lids.map(lid=>filmSql('film:'+lid)+claimSql('film:'+lid,'letterboxd',lid)).join(''));
 const calls=[plain(await Facts.attributeDiaryObservations(env)),plain(await Facts.attributeDiaryObservations(env))];
 assert.deepEqual(calls.map(call=>call.changes.length),[20,1]);
 const all=calls.flatMap(call=>call.changes);
 assert.deepEqual(all.map(change=>[change.lid,change.kind,change.rating]),lids.map(lid=>[lid,'added',lid==='q00'?null:4]));
}
// An observation that cannot be written does not hold back the films after it.
{
 const env=await world({flipped:true});
 await Facts.applyDiaryEvidence(env,[item('none'),item('zz')]);
 env.DB.sql(['none','zz'].map(lid=>filmSql('film:'+lid)+claimSql('film:'+lid,'letterboxd',lid)).join('')+"CREATE TRIGGER refuse_none BEFORE INSERT ON personal_fact WHEN NEW.film_id='film:none' BEGIN SELECT RAISE(ABORT,'refused'); END;");
 const out=plain(await Facts.attributeDiaryObservations(env));
 assert.deepEqual(out,{settled:{zz:4},changes:[{lid:'zz',kind:'added',rating:4}]});
 assert.deepEqual((await kept(env)).filter(row=>row.startsWith('none')),['none:rating:pending:','none:watched:pending:']);
}
// The settlement carries the guards of a fact. Here a newer fact already stands, so no fact batch runs and only the settlement can notice them: a lost lease, a stage that is not open any more, or an id that
// moved to another Film between the read and the settlement leaves the observation open, and the next call gives it to the current owner.
{
 const ready=async()=>{
  const env=await world({flipped:true});await Facts.applyDiaryEvidence(env,[item('none')]);
  env.DB.sql(filmSql('film:none')+filmSql('film:next')+claimSql('film:none','letterboxd','none'));
  await Facts.applyDiaryEvidence(env,[{...item('none'),rating:2,readAt:'2026-12-22T10:00:00.000Z'}]);
  env.DB.sql("UPDATE personal_source_observation SET status='pending',film_id=NULL;");
  return env;
 };
 // `sql` lands in front of the first settlement batch.
 const moving=(env,sql)=>{
  let done=false;
  const DB=new Proxy(env.DB,{get(target,key){
   if(key!=='prepare'){const value=target[key];return typeof value==='function'?value.bind(target):value;}
   return text=>{if(!done&&text.startsWith('UPDATE personal_source_observation SET status=')){done=true;env.DB.sql(sql);}return target.prepare(text);};
  }});
  return {...env,DB};
 };
 const open=rows=>rows.length>=2&&rows.every(row=>row.includes(':pending:')),nothing={settled:{},changes:[]};
 {
  const env=await ready(),guard=vm.runInContext('PersonalGuards',context).syncEpochStatement(77);
  assert.deepEqual(plain(await Facts.attributeDiaryObservations({...env,ratingsFence:{guard}})),nothing);
  assert.ok(open(await kept(env)));
 }
 {
  const env=await ready();
  await assert.rejects(Facts.attributeDiaryObservations(moving(env,"UPDATE personal_stage SET generation=generation+1 WHERE stage='A';")),{code:'stage_a_unavailable'});
  assert.ok(open(await kept(env)));
 }
 {
  const env=await ready();
  assert.deepEqual(plain(await Facts.attributeDiaryObservations(moving(env,"UPDATE film_external_id SET film_id='film:next' WHERE scheme='letterboxd' AND value='none';"))),nothing);
  assert.ok(open(await kept(env)));
  assert.equal(plain(await Facts.attributeDiaryObservations(env)).changes[0].kind,'added');
  assert.ok((await kept(env)).every(row=>row.endsWith(':attributed:film:next')));
  assert.equal((await facts(env)).filter(fact=>fact.startsWith('film:next')).length,2);
 }
}
// A step that lost its lease keeps no observation either.
{
 const env=await world({flipped:true}),guard=vm.runInContext('PersonalGuards',context).syncEpochStatement(77);
 for(const lid of ['none','old1'])await assert.rejects(Facts.applyDiaryEvidence({...env,ratingsFence:{guard}},[item(lid)]),{code:'write_contention'},lid);
 assert.deepEqual(await kept(env),[]);assert.deepEqual(await facts(env),[]);
}
// An attached pair is judged by the caller's ownership guards, not by a frozen alias; a link entry of a claimed id needs no projection repair.
{
 const env=await world({flipped:false});await Facts.linkTmdbOnly(env,'101');env.DB.sql(markerSql('A'));
 const guard=["UPDATE ratings_domain_cas SET ok=1 WHERE id=1",[]];
 assert.equal((await Facts.linkAttachedPair(env,{lid:'old1',tmdb:'101',extra:[guard],statementsFor:()=>[]})).state,'linked');
 assert.equal((await Facts.reprojectDiaryFilm(env,'old1')).state,'projected');assert.equal((await Facts.reprojectDiaryFilm(env,'new1')).state,'absent');
}
// The real identity check clears the entries of claimed ids, so they do not hold the off-page places of the step.
{
 const env=await world({flipped:true}),past='2026-12-01T00:00:00.000Z',Identity=vm.runInContext('LetterboxdDiaryIdentity',context);
 env.DB.sql(FILM_PERSON_D1);
 await Facts.updateDiaryIdentity(env,{set:{old1:{reason:'deferred',class:'not_now',slug:'old-one',attempts:0,streak:0,queuedAt:past,lastAttemptAt:past,nextAttemptAt:past}}});
 assert.equal((await Identity.resolve(env,[],{clock:()=>Date.now(),remaining:()=>300000})).counts.repaired,1);
 assert.deepEqual(plain((await Facts.readDiaryIdentity(env)).films),{});
 // So are a link intent and a waiting claim of an id whose Film already holds both claims: there is nothing left to claim.
 for(const reason of ['link_failed','claim_pending']){
  await Facts.updateDiaryIdentity(env,{set:{old1:{reason,class:'intent',slug:null,tmdb:'101',attempts:0,streak:0,queuedAt:past,lastAttemptAt:past,nextAttemptAt:past}}});
  await Identity.resolve(env,[],{clock:()=>Date.now(),remaining:()=>300000});
  assert.deepEqual(plain((await Facts.readDiaryIdentity(env)).films),{},reason);
 }
 // An entry that still owes the evidence of its check is not dropped with it: the coordinator has to record it.
 env.DB.sql("UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='2026-11-25T10:00:00.000Z';");
 const pendingEvidence={lid:'old1',tmdb:'101',kind:'page_check',digest:'a'.repeat(64)};
 await Facts.updateDiaryIdentity(env,{set:{old1:{reason:'linking',class:'intent',slug:'old-one',tmdb:'101',evidenceDue:true,pendingEvidence,attempts:0,streak:0,queuedAt:past,lastAttemptAt:past,nextAttemptAt:past}}});
 await Identity.resolve(env,[],{clock:()=>Date.now(),remaining:()=>300000});
 const owed=plain((await Facts.readDiaryIdentity(env)).films).old1;
 assert.deepEqual(owed.pendingEvidence,pendingEvidence);
}

// The Diary step end to end (ADR 0275): the feed names each movie by its TMDB id. A Film without a Letterboxd id gets its facts by film id, without a lid; only lids are offered to the identity check.
{
 const env=await world({flipped:true}),Runs=vm.runInContext('LetterboxdRatings',context),Identity=vm.runInContext('LetterboxdDiaryIdentity',context),resolve=Identity.resolve;
 env.DB.sql(FILM_PERSON_D1);
 const at=new Date().toISOString();
 await Ratings.casOwned(env,QUEUE,null,()=>({schemaVersion:2,films:{},droppedRefs:0,migratedAt:at}));
 await Ratings.casOwned(env,CURSOR,null,()=>({schemaVersion:2,coverage:{newestWatchedDate:null,oldestWatchedDate:null,reachedEnd:false},resumePage:null,writer:{runId:'ratings-storage-migrate',step:'migrate'}}));
 const now=new Date(),day=new Date(now-86400000).toISOString().slice(0,10);
 // ADR 0275: the step reads the feed. The resolver seam gives each item a Film and the lid the claims below are about.

 env.DB.sql(`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:old','tmdb','${tmdbOf('old1')}',1,0);`+['none','bare'].map(lid=>filmSql('film:'+lid)+claimSql('film:'+lid,'tmdb',tmdbOf(lid))).join(''));
 network=async url=>new Response(diaryPage([diaryRow('old1',8,day,'901'),diaryRow('none',7,day,'902'),diaryRow('bare',6,day,'903')]),{status:200,headers:{'content-type':'application/rss+xml'}});
 await Facts.applyDiaryEvidence(env,[item('earlier')]);env.DB.sql(filmSql('film:earlier')+claimSql('film:earlier','letterboxd','earlier'));
 let offered=null;
 Identity.resolve=async(_env,items)=>{offered=items.map(item=>item.lid);return {labels:new Map(),counts:{}};};
 try{
  const started=await Runs.start(env,{trigger:'scheduled',slotKey:'2026-12-22T1630'});assert.equal(started.created,true,JSON.stringify(started));
  const reply=await Runs.step({...env,LETTERBOXD_USERNAME:'example',EPG_XML_URL:'https://epg.example/x.xml'},{runId:started.runId});
  const run=plain((await Ratings.readOwned(env,RUN)).value);
  assert.equal(reply.step.phase,'diary');assert.deepEqual([...offered],['old1']);
  assert.deepEqual(await facts(env),['film:bare:rating','film:bare:watched','film:earlier:rating','film:earlier:watched','film:none:rating','film:none:watched','film:old:rating','film:old:watched']);
  assert.equal(run.diary.facts.written,4);assert.equal(run.diary.counts.unresolved,0);
  const page1=run.diary.pageChanges['1'];
  assert.equal(page1.state,'applied');assert.equal(page1.incomplete,undefined);
  assert.deepEqual(page1.added.map(film=>[film.id,film.rating]).sort(),[['earlier',4],['old1',4],['tmdb_'+tmdbOf('bare'),3],['tmdb_'+tmdbOf('none'),3.5]]);
  assert.deepEqual(await aliases(env),FROZEN);
 }finally{Identity.resolve=resolve;network=()=>{throw new Error('no network');};}
}

// AIR-996: after the flip these writers and readers do not read the frozen link index, the fact records or the scan documents either.
const watching=env=>{
 const frozen=[],inner=env.DB;
 const DB={...inner,batch:list=>inner.batch(list),prepare:text=>{const made=inner.prepare(text),bind=made.bind.bind(made);made.bind=(...params)=>{if(/letterboxd\/facts\/(links|films|scans\/(films-list|watchlist))/.test(text+JSON.stringify(params)))frozen.push(params);return bind(...params);};return made;}};
 return {env:{...env,DB},frozen};
};
{
 const {env:control,frozen:before}=watching(await world({flipped:false}));
 await Facts.applyDiaryEvidence(control,[item('old1')]);
 assert.ok(before.length>0,'the probe sees a document read before the flip');
}
for(const [name,write] of Object.entries({...writers,
 recordFilmFacts:env=>Facts.recordFilmFacts(env,'old1',{watched:true,rating:3},{observedAt:'2026-12-20T00:00:00.000Z',source:'letterboxd_film_page'}),
 confirmedFilmRating:env=>Facts.confirmedFilmRating(env,'old1',{}),
 commitBaselineChunk:env=>Facts.commitBaselineChunk(env,{origin:{archiveSha256:'a'.repeat(64),generatedAt:'2026-12-01T00:00:00.000Z',generatedAtSource:'archive_name'},chunk:0,items:[{lid:'old1',tmdb:'101',facts:{watched:true,rating:4}},{lid:'none',tmdb:'999',facts:{watched:true}}]}),
})){
 const {env,frozen}=watching(await world({flipped:true})),objects=new Map();
 // The chunk intent and receipt are import objects, not facts documents.
 env.BUCKET={get:async key=>objects.has(key)?{etag:'e'+key,json:async()=>JSON.parse(objects.get(key)),text:async()=>objects.get(key)}:null,put:async(key,body)=>{assert.match(key,/^letterboxd\/imports\//);objects.set(key,body);return {etag:'e'+key};}};
 await write(env);
 assert.deepEqual(frozen,[],name+' reads no frozen document');
}
// A fact imported under its frozen key and read again on a Diary page is the same observation, whatever key its id was made from: no write and no news.
{
 const env=await world({flipped:true}),date='2026-12-20T00:00:00.000Z';
 const seen=await Facts.observation({factKey:'tmdb-101',fact:'watched',value:true,observedAt:date,source:'letterboxd_diary'});
 await Facts.recordObservations(env,'tmdb-101',{letterboxd:'old1'},[{fact:'watched',observation:seen}]);
 await Facts.recordFilmFacts(env,'old1',{rating:3},{observedAt:'2026-12-21T00:00:00.000Z',source:'letterboxd_film_page'});
 const stored=()=>rowsOf(env,"SELECT kind,value,observation_id,rev FROM personal_fact ORDER BY kind"),held=plain(await stored());
 const out=plain(await Facts.applyDiaryEvidence(env,[item('old1')]));
 assert.deepEqual([out.written,out.older,out.changes],[0,1,[]],'the older rating loses and nothing is reported');
 assert.deepEqual(plain(await stored()),held);
}
// One archive film: the claim of its Letterboxd id, else the TMDB claim of a Film without another Letterboxd id. The preview answers the same.
{
 const env=await world({flipped:true}),StageA=vm.runInContext('PersonalStageA',context);
 env.DB.sql(filmSql('film:movie')+claimSql('film:movie','tmdb','303')+filmSql('film:bad')+claimSql('film:bad','tmdb','404')+claimSql('film:bad','letterboxd','bad1',{trusted:0,conflicting:1}));
 const cases=[
  [{letterboxd:'old1',tmdb:'101'},'film:old',{letterboxd:'old1',tmdb:'101'}],
  [{letterboxd:'fresh',tmdb:'303'},'film:movie',{tmdb:'303'}],
  [{letterboxd:'fresh',tmdb:'101'},'conflict'],
  [{letterboxd:'new1',tmdb:'101'},'conflict'],
  [{letterboxd:'bad1',tmdb:'404'},'conflict'],
  [{letterboxd:'fresh',tmdb:'999'},'unresolved']];
 const {byKey}=await StageA.previewArchiveFacts(env,cases.map(([links])=>links));
 for(const [links,expected,used] of cases){
  const got=plain(await StageA.archiveTarget(env,links)),shown=byKey[links.letterboxd+'\0'+links.tmdb],owned=!!used;
  assert.equal(owned?got.filmId:got.state,expected,JSON.stringify(links));
  if(owned)assert.deepEqual(got.links,used);
  assert.deepEqual([shown.filmId||null,shown.reason==='stage_a_identity_conflict'],[owned?expected:null,expected==='conflict'],JSON.stringify([links,shown]));
 }
}

// AIR-996 / ADR 0274, AIR-1039: the lid-only admission's observation. Before the flip it refuses; after it the document is not read, so an alias in it names no movie; a held stage fails closed.
{
 const before=await world({flipped:false});await Facts.linkFilm(before,{letterboxd:'a9',tmdb:'909'});
 await assert.rejects(Facts.linksObservation(before,'a9'),{code:'stage_a_unavailable'});
 before.DB.sql(markerSql('A'));
 const after=await Facts.linksObservation(before,'a9');
 assert.deepEqual(JSON.parse(JSON.stringify(after)),{fence:{key:'letterboxd/facts/links.json',flipped:true},tmdbAlias:null,factKey:'lb-a9'});
 const held=await world({flipped:true,marker:markerSql('A',{state:'held'})});
 await assert.rejects(Facts.linksObservation(held,'old1'),error=>error.code==='stage_a_unavailable');
 // AIR-996: no reader with a pre-flip path falls back to the frozen documents for a held flipped stage.
 for(const read of [()=>Facts.resolveAlias(held,'letterboxd:old1'),()=>Facts.confirmedFilmRating(held,'old1'),()=>Facts.knownMovieIds(held),()=>Ratings.overlayFactView(held,{})])
  await assert.rejects(read(),error=>['stage_a_unavailable','ratings_domain_unavailable'].includes(error.code));
}

console.log('personal stage A link fence: ok');

// The callers of one rating write compare `record.rating` with what they sent. After the flip it is the Film's current fact.
{
 const env=await world({flipped:true});
 const write=async(rating,observedAt)=>{const result=await Facts.recordFilmFacts(env,'old1',{rating},{observedAt,source:'owner'});return [result.accepted,result.record.rating?.value];};
 assert.deepEqual(await write(4.5,'2026-12-20T10:00:00.000Z'),[true,4.5],'saved');
 assert.deepEqual(await write(4.5,'2026-12-20T10:00:00.000Z'),[true,4.5],'the same observation again');
 assert.deepEqual(await write(2,'2026-12-19T10:00:00.000Z'),[false,4.5],'an older observation reports the newer rating');
 assert.deepEqual(await write(null,'2026-12-21T10:00:00.000Z'),[true,null],'cleared');
}
{
 const env=await world({flipped:true}),worker=vm.runInContext('__default',context);
 // Stage C is not flipped in this world, so the route still writes the legacy mirror.
 env.BUCKET.put=async()=>({etag:'mirror'});
 const put=async rating=>(async body=>{assert.ok(body.results,JSON.stringify(body));return plain(body.results);})((await (await worker.fetch(new Request('https://site.example/api/enrichment/actual-ratings',{method:'PUT',headers:{'Content-Type':'application/json',Origin:'https://site.example'},body:JSON.stringify({items:[{filmId:'old1',rating}]})}),env,{waitUntil(){}})).json()));
 assert.deepEqual(await put(4.5),[{filmId:'old1',status:'saved'}]);
 env.DB.sql("UPDATE personal_fact SET observed_at='2099-01-01T00:00:00.000Z' WHERE film_id='film:old' AND kind='rating'");
 assert.deepEqual(await put(2),[{filmId:'old1',status:'older',rating:4.5}]);
}

// AIR-1039: once flipped, the attach link step and its completion need no documents table (and so no `links.json` document fence).
{
 const env=await world({flipped:true});
 env.DB.sql('DROP TABLE ratings_document;');
 const extra=[['UPDATE ratings_domain_cas SET ok=1 WHERE id=1',[]]];
 const linked=await Facts.linkAttachedPair(env,{lid:'old1',tmdb:'101',extra,statementsFor:()=>[]});
 assert.deepEqual(plain(linked),{factKey:'lb-old1',changed:false,state:'linked'});
 assert.deepEqual(plain(await Facts.completeAttachedLink(env,{lid:'old1',tmdb:'101'})),{state:'complete'});
 assert.deepEqual(plain(await Facts.linksObservation(env,'old1')),{fence:{key:'letterboxd/facts/links.json',flipped:true},tmdbAlias:null,factKey:'lb-old1'});
}
