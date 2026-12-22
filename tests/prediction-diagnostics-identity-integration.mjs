// AIR-657: the prediction_film_diagnostics MCP handler over the REAL scoped resolver, G1 coverage (src/film-aggregate*.js), queue builder and Worker code, on the sqlite D1 stand-in of the prediction flow
// world. The only substituted inputs are the recovery-intent overlay storage (covered by tests/prediction-recovery-intent.mjs) and fault injections that move a source during a read. Nothing calls Cloudflare, TMDB or production.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import * as FilmAggregateResolver from '../src/film-aggregate-resolver.js';
import * as FilmAggregate from '../src/film-aggregate.js';
import * as FilmPersonAuthority from '../src/film-person-authority.js';
import {flowWorld,sql} from './prediction-d1-flow-lib.mjs';

const AT='2026-11-25T10:00:00.000Z',HOUR=3600000;
globalThis.fetch=()=>{throw new Error('network must not be touched');};
const w=await flowWorld({films:6,extra:()=>({shows:[{start:Date.now()-10*86400000}]})});
const {records,env,ctx,hooks,stats,file}=w;
vm.runInContext(fs.readFileSync('src/prediction-diagnostics.js','utf8'),ctx);
vm.runInContext(fs.readFileSync('src/mcp.js','utf8').replace(/^export /gm,''),ctx);
Object.assign(ctx,{FilmAggregateResolver,FilmAggregate,FilmPersonAuthority});
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
sql(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1");

// ---- fixtures (test-only SQL, as tests/film-aggregate.mjs) ----
const film=(id,claims)=>sql(file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)});`+claims.map(([scheme,value])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},1,0);`).join(''));
const document=(key,value)=>{const text=JSON.stringify(value),etag=crypto.createHash('sha256').update(text).digest('hex');sql(file,`DELETE FROM ratings_document WHERE key=${q(key)};INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(key)},0,${q(text)},${q(etag)},${q(AT)})`);};
const putRecord=(factKey,links)=>document('letterboxd/facts/films/'+factKey+'.json',{schemaVersion:1,factKey,links:{letterboxd:links.letterboxd??null,tmdb:links.tmdb??null},redirectTo:null,migrating:null});
const ratingsView=(alias,factKey)=>sql(file,`INSERT OR REPLACE INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES (${q(alias)},${q(factKey)},1,4,NULL,1,${q(AT)})`);
const canonical=(tmdb,lids)=>{
 film('film:tmdb:'+tmdb,[['tmdb',String(tmdb)],...lids.map(l=>['letterboxd',l])]);
 document('letterboxd/facts/links.json',Object.fromEntries([['tmdb:'+tmdb,'tmdb-'+tmdb],...lids.map(l=>['letterboxd:'+l,'tmdb-'+tmdb])]));
 putRecord('tmdb-'+tmdb,{letterboxd:lids[0],tmdb:String(tmdb)});
 for(const alias of ['tmdb_'+tmdb,...lids])ratingsView(alias,'tmdb-'+tmdb);
};
const clone=value=>structuredClone(value);
const filmKey=id=>'enrichment/films/'+encodeURIComponent(id)+'/';
const PredictionD1=await import('../src/prediction-d1.js');
const FINGERPRINT={...w.fingerprint,fingerprintHash:'fp-hash-1',fingerprintPromptVersion:1};
const put=async(id,value=FINGERPRINT)=>{records.set(PredictionD1.fingerprintKey(id,value.fingerprintHash),value);await PredictionD1.saveMutable(env,filmKey(id)+'fingerprint.json',value);};
const drop=id=>sql(file,`DELETE FROM prediction_fingerprint WHERE film_id=${q(id)}`);

// Every statement of every read below is observed: a write statement, an R2 put or a network call fails the test.
let writes=[],puts=0;hooks.query=text=>{if(!/^\s*(SELECT|WITH|PRAGMA)/i.test(text))writes.push(text.slice(0,80));};
const bucketPut=env.BUCKET.put;env.BUCKET.put=async(...args)=>{puts++;return bucketPut(...args);};
const plain=value=>JSON.parse(JSON.stringify(value));
const invoke=async(args,{membership=false,writer=false}={})=>{
 const snapshotBefore=JSON.stringify([...records.entries()]),q0=stats.queries+stats.batches,putsBefore=puts;writes=[];
 // The registered handler itself: argument validation, the snapshot loader and the film diagnostic exactly as the MCP route calls them.
 const reply=await ctx.mcpCallTool({name:'prediction_film_diagnostics',arguments:{filmId:args,...(membership?{queueMembership:true}:{})}},'2025-11-25',env,{});
 assert.ok(!reply.result.isError,JSON.stringify(reply.result).slice(0,300));
 const out=JSON.parse(reply.result.content[0].text);
 if(writer)assert.ok(writes.every(text=>/prediction_(queue|domain_authority|domain_cas|migration_control|change_commit|change_journal)/.test(text)),'only the injected concurrent queue writer writes');
 else{
  assert.deepEqual(writes,[],'a diagnostic read issues no write statement');
  assert.equal(puts,putsBefore,'and no R2 put');
  assert.equal(JSON.stringify([...records.entries()]),snapshotBefore,'and leaves every stored object byte-identical');
 }
 out.reads=stats.queries+stats.batches-q0;
 return out;
};

// The published generation p1 (the stand-in of the hot-parity world): completed programme with one past show per film, a stable shows signature.
const farPast=Date.now()-10*86400000,generation={authority:'d1',programmeRunId:'p1',phase:'published',fence:'d1:1:p1',generation:1};
ctx.PublishedEpg={
 currentGeneration:async()=>generation,
 readDocumentAt:async(e,run,kind)=>records.get(kind==='watchlist'?'watchlist.json':'programme.json')??null,
 assignedShowsSignature:async()=>'s0',
};
records.set('programme.json',{runId:'p1',films:[],catalogFilms:Array.from({length:6},(_,i)=>({tmdbId:String(i+1),shows:[{channelId:'c',channel:'C',start:farPast,end:farPast+7200000,basis:'discovery'}]}))});
// Base world: the queue is built by the real reconcile over the six Discovery admissions tmdb_1..tmdb_6.
const reconcile=async()=>{const r=await w.api('queue/reconcile',{});assert.equal(r.status,200,JSON.stringify(r.data).slice(0,300));return (await ctx.readQueueHead(env)).current;};
await reconcile();

// 1. The defect: tmdb_<n> asked while the Prediction sits under the Letterboxd id. Real resolver, complete G1 coverage.
canonical(1,['lid1']);
await put('lid1');
let out=await invoke('tmdb_1');
assert.equal(out.identity.status,'present',JSON.stringify(out.identity));
assert.equal(out.identity.attribution,'canonical');
assert.equal(out.identity.coverage.status,'complete');
assert.equal(out.storageId,'lid1');
assert.equal(out.fingerprint.presence,'recorded');
assert.deepEqual(out.identity.storageIds,['lid1','tmdb_1']);
const defaultReads=out.reads;
assert.ok(defaultReads<=60,'bounded default cost: '+defaultReads);
// The same Film asked by its lid answers the same pointer.
out=await invoke('lid1');
assert.equal(out.identity.status,'present');assert.equal(out.fingerprint.presence,'recorded');
drop('lid1');

// 2. A Film nobody stored anything for, complete coverage: absence is a canonical `not_recorded`.
out=await invoke('tmdb_1');
assert.equal(out.identity.status,'present');assert.equal(out.fingerprint.presence,'not_recorded');

// 3. G1 unresolved candidate: another alias reaches the same fact key. The identity is partial and absence is NOT established.
document('letterboxd/facts/links.json',{'tmdb:1':'tmdb-1','letterboxd:lid1':'tmdb-1','letterboxd:ghost':'tmdb-1'});
for(const asked of ['tmdb_1','lid1']){
 out=await invoke(asked);
 assert.equal(out.identity.status,'partial',asked+JSON.stringify(out.identity));
 assert.equal(out.identity.reason,'unresolved_candidate');
 assert.equal(out.identity.attribution,'canonical_partial');
 assert.equal(out.fingerprint.presence,'unknown','no holder under incomplete coverage is unknown, never not_recorded');
 assert.equal(out.prediction.presence,'unknown');
}
// a single known pointer stays visible, labelled partial.
await put('lid1');
out=await invoke('tmdb_1');
assert.equal(out.identity.status,'partial');assert.equal(out.fingerprint.presence,'recorded');assert.equal(out.storageId,'lid1');
drop('lid1');
// The candidate settled elsewhere: its own canonical Film owns it.
film('film:other',[['letterboxd','ghost']]);
out=await invoke('tmdb_1');
assert.equal(out.identity.status,'present','a candidate settled by another Film closes the coverage');
sql(file,"DELETE FROM film_external_id WHERE film_id='film:other';DELETE FROM canonical_revision WHERE id='film:other';DELETE FROM film WHERE id='film:other'");

// 4. Absent seed, held ratings and an unreadable link document are unavailable evidence, never complete.
document('letterboxd/facts/links.json',{'tmdb:1':'tmdb-1'});
out=await invoke('tmdb_1');
assert.equal(out.identity.status,'partial');assert.equal(out.identity.reason,'seed_absent_unproved');
document('letterboxd/facts/links.json',{'tmdb:1':'tmdb-1','letterboxd:lid1':'tmdb-1'});
sql(file,"UPDATE ratings_domain_authority SET cutover='held' WHERE id=1");
out=await invoke('tmdb_1');
assert.equal(out.identity.status,'partial');assert.equal(out.identity.reason,'ratings_held');assert.equal(out.fingerprint.presence,'unknown');
sql(file,"UPDATE ratings_domain_authority SET cutover='open' WHERE id=1");

// 4b. AIR-996: with the Stage A flip recorded the frozen link document is not consulted, whatever it says or lacks; a held or unreadable stage does not bring it back.
document('letterboxd/facts/links.json',{'tmdb:1':'tmdb-1','letterboxd:ghost':'tmdb-1'});
for(const authority of ['d1','unavailable']){
 ctx.PersonalStageA={stageAMarker:async()=>({authority})};
 const before=hooks.query,frozen=[];hooks.query=text=>{if(/ratings_view|ratings_document/.test(text))frozen.push(text);return before(text);};
 out=await invoke('tmdb_1');
 hooks.query=before;
 assert.deepEqual([out.identity.status,out.identity.attribution,out.identity.coverage.status,out.fingerprint.presence],['present','canonical','complete','not_recorded'],authority);
 assert.deepEqual(frozen,[],authority+': no frozen ratings read');
}
ctx.PersonalStageA={stageAMarker:async()=>({authority:'legacy'})};
assert.equal((await invoke('tmdb_1')).identity.status,'partial','before the flip the link document still decides');
delete ctx.PersonalStageA;
document('letterboxd/facts/links.json',{'tmdb:1':'tmdb-1','letterboxd:lid1':'tmdb-1'});

// 5. The alias cap (15 historical bridge keys, 8 read): partial, and a requested spelling beyond the cap is never canonical evidence.
const many=Array.from({length:15},(_,i)=>'hb'+String(i).padStart(2,'0'));
film('film:tmdb:2',[['tmdb','2'],...many.map(l=>['letterboxd',l])]);
document('letterboxd/facts/links.json',{'tmdb:2':'tmdb-2',...Object.fromEntries(many.map(l=>['letterboxd:'+l,'tmdb-2']))});
putRecord('tmdb-2',{letterboxd:many[0],tmdb:'2'});
out=await invoke('tmdb_2');
assert.equal(out.identity.status,'partial');assert.equal(out.identity.reason,'alias_set_capped');
assert.ok(out.identity.storageIds.length<=FilmAggregateResolver.AUTHORIZED_ALIASES_PER_SCHEME*2);
const beyond=many.find(l=>!out.identity.storageIds.includes(l));
out=await invoke(beyond);
assert.equal(out.identity.status,'partial');assert.equal(out.identity.reason,'requested_outside_read_alias_set');assert.equal(out.identity.attribution,'raw_spelling');
assert.deepEqual(out.identity.storageIds,[beyond],'only the raw spelling is observed');

// 6. Resolver verdicts that are not a Film: raw observations of the requested key, labelled so.
out=await invoke('tmdb_999');
assert.equal(out.identity.status,'none');assert.equal(out.identity.attribution,'raw_spelling');assert.equal(out.identity.reason,'absent');
document('letterboxd/facts/links.json',{'tmdb:1':'tmdb-1','letterboxd:lid1':'tmdb-1'});
out=await invoke('tmdb_1');
assert.equal(out.identity.attribution,'canonical');

film('film:c1',[['tmdb','3']]);film('film:c2',[]);sql(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:c2','tmdb','3',0,1)");
out=await invoke('tmdb_3');
assert.equal(out.identity.status,'conflict');assert.equal(out.identity.attribution,'raw_spelling');assert.deepEqual(out.identity.storageIds,['tmdb_3']);assert.equal(out.identity.survivor,null);

// 7. Two storage ids holding records are never merged by picking one.
await put('lid1');await put('tmdb_1',{...FINGERPRINT,fingerprintHash:'fp-other'});
out=await invoke('tmdb_1');
assert.equal(out.identity.status,'conflict');assert.equal(out.identity.reason,'multiple_pointers');assert.equal(out.fingerprint.presence,'unknown');
drop('lid1');drop('tmdb_1');

// 8. Fault: the identity read-set moves during the read (a claim of the Film changes after the first reads): the whole answer drops to a raw observation.
{
 let armed=true;
 const old=hooks.query;
 hooks.query=text=>{old(text);if(armed&&/FROM film_external_id/i.test(text)&&/film_redirect|SELECT/i.test(text)&&stats.queries>0&&globalThis.__moveAt===true){armed=false;sql(file,"UPDATE canonical_revision SET revision=revision+1 WHERE id='film:tmdb:1'");}};
 globalThis.__moveAt=false;
 const real=ctx.FilmAggregate.readRatings;
 ctx.FilmAggregate={...FilmAggregate,readRatings:async(...args)=>{const result=await real(...args);sql(file,"UPDATE canonical_revision SET revision=revision+1 WHERE id='film:tmdb:1'");return result;}};
 out=await invoke('tmdb_1');
 assert.equal(out.identity.status,'unavailable');assert.equal(out.identity.reason,'identity_moved');assert.equal(out.identity.attribution,'raw_spelling');
 assert.deepEqual(out.identity.storageIds,['tmdb_1']);assert.equal(out.identity.survivor,null);assert.equal(out.storageId,undefined);
 ctx.FilmAggregate=FilmAggregate;hooks.query=old;
 sql(file,"UPDATE canonical_revision SET revision=1 WHERE id='film:tmdb:1'");
}
// ... and a ratings document moving during the read is `coverage_moved`.
{
 const real=FilmAggregate.readRatings;
 ctx.FilmAggregate={...FilmAggregate,readRatings:async(...args)=>{const result=await real(...args);document('letterboxd/facts/links.json',{'tmdb:1':'tmdb-1','letterboxd:lid1':'tmdb-1','letterboxd:late':'tmdb-1'});return result;}};
 out=await invoke('tmdb_1');
 assert.equal(out.identity.reason,'coverage_moved');assert.equal(out.identity.status,'unavailable');
 ctx.FilmAggregate=FilmAggregate;
 document('letterboxd/facts/links.json',{'tmdb:1':'tmdb-1','letterboxd:lid1':'tmdb-1'});
}

// 9. Queue membership by the real rebuild. tmdb_1 is canonical (lid1) and admitted by Discovery under tmdb_1; the stored queue was built by the same rebuild.
const base=await reconcile();
out=await invoke('tmdb_1',{membership:true});
assert.equal(out.membership.status,'evaluated',JSON.stringify(out.membership));
assert.equal(out.membership.filmContext,'present');
assert.equal(out.membership.expectedLane,out.lane==='none'?'none':out.lane,'the rebuild and the stored queue agree');
assert.equal(out.membership.parity,'match',JSON.stringify(out.membership));
const membershipReads=out.reads;
assert.ok(membershipReads>defaultReads,'the rebuild read is explicit cost');
assert.ok(membershipReads<=600,'bounded membership cost: '+membershipReads);
// Not requested: the rebuild is not run (the default path reads far less).
out=await invoke('tmdb_1');
assert.equal(out.membership,undefined);

// 10. Missing film context: a canonical Film that Discovery does not carry is explicit, never a negative.
canonical(777,['lid777']);
out=await invoke('tmdb_777',{membership:true});
assert.equal(out.membership.filmContext,'film_context_missing');assert.equal(out.membership.reason,'film_context_missing');
assert.equal(out.membership.parity,'not_comparable');assert.equal(out.membership.expectedLane,null);

// 11. Partial or conflicting identity never certifies parity.
document('letterboxd/facts/links.json',{'tmdb:1':'tmdb-1','letterboxd:lid1':'tmdb-1','letterboxd:ghost':'tmdb-1'});
out=await invoke('tmdb_1',{membership:true});
assert.equal(out.membership.parity,'not_comparable');assert.equal(out.membership.notComparableReason,'identity_partial');
document('letterboxd/facts/links.json',{'tmdb:1':'tmdb-1','letterboxd:lid1':'tmdb-1'});

// 12. A queue that holds the Film under both of its storage ids is a conflict, and retry/eligibility say unknown.
{
 const opened=await ctx.readQueueHead(env),head=opened.head,stored=clone(opened.current);
 const id=stored.hotPending[0]||stored.coldPending[0];
 const next=clone(stored);(next.coldPending).push('lid1');next.pending=[...next.pending,'lid1'];
 assert.notEqual(await PredictionD1.writeQueue(env,head,next),null);
 out=await invoke('tmdb_1',{membership:true});
 assert.equal(out.identity.status,'conflict');assert.equal(out.identity.reason,'multiple_queue_entries');
 assert.equal(out.lane,'unknown');assert.equal(out.eligibleNow,null);assert.equal(out.retry.classification,'unknown');
 assert.equal(out.membership.parity,'not_comparable');assert.equal(out.membership.notComparableReason,'multiple_queue_entries');
 const again=(await ctx.readQueueHead(env)).head;assert.notEqual(await PredictionD1.writeQueue(env,again,stored),null);
 assert.ok(id);
}

// 13. Recovery overlay: a confirmed intent denies the current prediction of a Film. The real builder (fed only the overlay's answer) re-queues it; the stored queue is older, so the difference is reported with its reason.
{
 const first=await w.reconcileAndStart();assert.equal(first.start.status,200,JSON.stringify(first.start.data).slice(0,200));
 const paired=await w.pair(first.start.data.runId);assert.equal(paired.submit.status,200,JSON.stringify(paired.submit.data).slice(0,200));
 const settled=paired.filmId;
 await reconcile();
 const realOverlay=ctx.predictionRecoveryOverlay;
 ctx.predictionRecoveryOverlay=async()=>({ready:true,revision:7,size:1,deniesPrediction:id=>id===settled,deniesFingerprint:()=>false,modeOf:()=>'prediction_only',activeIds:()=>[settled],confirmedAtOf:()=>null});
 const n=settled.replace('tmdb_','');
 if(!['1','2'].includes(n))canonical(Number(n),['lid'+n]);
 out=await invoke(settled,{membership:true});
 assert.equal(out.membership.status,'evaluated',JSON.stringify(out.membership));
 assert.equal(out.membership.reason,'recovery_intent','the denied fingerprint is named by the rebuild');
 assert.equal(out.membership.expectedLane!=='none',true,'the rebuild re-queues the denied Film');
 assert.equal(out.membership.parity,'not_comparable');assert.equal(out.membership.notComparableReason,'recovery_changed');
 assert.equal(out.membership.work.reason,'recovery_intent');
 // The overlay revision moving during the evaluation is reported, not compared.
 let reads=0;ctx.predictionRecoveryOverlay=async()=>({ready:true,revision:7+(++reads>2?1:0),size:1,deniesPrediction:id=>id===settled,deniesFingerprint:()=>false,modeOf:()=>'prediction_only',activeIds:()=>[settled],confirmedAtOf:()=>null});
 out=await invoke(settled,{membership:true});
 assert.equal(out.membership.status,'not_comparable');assert.equal(out.membership.reason,'recovery_changed_during_read');
 ctx.predictionRecoveryOverlay=realOverlay;
}

// 14. The queue revision, the live generation and the assigned shows move during the read: not_comparable.
{
 const real=ctx.buildPredictionQueue;
 ctx.buildPredictionQueue=async(...args)=>{const out=await real(...args);const opened=await ctx.readQueueHead(env);await PredictionD1.writeQueue(env,opened.head,{...clone(opened.current),trigger:'batch_complete'});return out;};
 out=await invoke('tmdb_1',{membership:true,writer:true});
 assert.equal(out.membership.reason,'queue_changed_during_read');assert.equal(out.membership.parity,'not_comparable');
 ctx.buildPredictionQueue=real;await reconcile();
 const rebuilt=ctx.buildPredictionQueue;let moved=false;
 ctx.buildPredictionQueue=async(...args)=>{const built=await rebuilt(...args);moved=true;return built;};
 const liveGeneration=ctx.PublishedEpg.currentGeneration;
 ctx.PublishedEpg.currentGeneration=async(...args)=>{const g=await liveGeneration(...args);return moved?{...g,fence:g.fence+':moved'}:g;};
 out=await invoke('tmdb_1',{membership:true});
 assert.equal(out.membership.reason,'generation_changed_during_read');
 ctx.PublishedEpg.currentGeneration=liveGeneration;ctx.buildPredictionQueue=rebuilt;
 const liveSignature=ctx.PublishedEpg.assignedShowsSignature;moved=false;
 ctx.buildPredictionQueue=async(...args)=>{const built=await rebuilt(...args);moved=true;return built;};
 ctx.PublishedEpg.assignedShowsSignature=async()=>moved?'s2':'s0';
 out=await invoke('tmdb_1',{membership:true});
 assert.equal(out.membership.reason,'shows_changed_during_read');
 ctx.PublishedEpg.assignedShowsSignature=liveSignature;ctx.buildPredictionQueue=rebuilt;
}

// 15. Unreadable record: unknown, not absent.
{
 const old=ctx.readFilmState;ctx.readFilmState=async(e,id)=>{if(id==='lid1')throw new Error('r2 down');return old(e,id);};
 // A readable holder stays visible, labelled partial; an unreadable alias is not a holder and not an absence.
 out=await invoke('tmdb_1');
 assert.equal(out.identity.status,'partial');assert.equal(out.identity.reason,'unreadable_record');
 assert.notEqual(out.fingerprint.presence,'not_recorded');
 ctx.readFilmState=async(e,id)=>{if(id==='lid777')throw new Error('r2 down');return old(e,id);};
 out=await invoke('tmdb_777');
 assert.equal(out.identity.status,'partial');assert.equal(out.fingerprint.presence,'unknown');assert.equal(out.prediction.presence,'unknown');
 ctx.readFilmState=old;
}

// 16a. A real prediction pointer (the settled film, written by the real submit) under the Letterboxd id, requested by tmdb_<n>, and under both ids (a known conflict, with membership asked).
{
 const settledId=(sql(file,'SELECT film_id FROM prediction_pointer LIMIT 1')[0]||{}).film_id;
 assert.ok(settledId,'the real submit left a prediction pointer');
 const n=settledId.replace('tmdb_',''),lid='lidp'+n;
 if(!['1','2'].includes(n))canonical(Number(n),[lid]);
 const lidOf=['1','2'].includes(n)?(n==='1'?'lid1':'hb00'):lid;
 const tables=['prediction_fingerprint','prediction_pointer'];
 const move=(from,to)=>{for(const t of tables)sql(file,`UPDATE ${t} SET film_id=${q(to)} WHERE film_id=${q(from)}`);};
 move(settledId,lidOf);
 out=await invoke(settledId);
 assert.equal(out.identity.status,'present');assert.equal(out.storageId,lidOf);assert.equal(out.prediction.presence,'recorded');assert.equal(out.fingerprint.presence,'recorded');
 move(lidOf,settledId);
}

// 16b. Partial coverage never states an unproved negative (canonical Film 777 is not in the queue); a positive observation stays visible.
{
 document('letterboxd/facts/links.json',{'tmdb:777':'tmdb-777','letterboxd:lid777':'tmdb-777','letterboxd:ghost':'tmdb-777'});
 await put('lid777');
 out=await invoke('tmdb_777');
 assert.equal(out.index,'unknown','no index row is not proved absent under incomplete coverage');assert.equal(out.identity.pointer.record,'lid777');
 assert.equal(out.identity.status,'partial');assert.equal(out.fingerprint.presence,'recorded');assert.equal(out.storageId,'lid777');
 assert.equal(out.prediction.presence,'unknown','a missing prediction is not proved under incomplete coverage');
 assert.equal(out.lane,'unknown');assert.equal(out.eligibleNow,null);assert.equal(out.cause,'identity_partial');assert.equal(out.retry.classification,'unknown');assert.equal(out.identity.pointer.queue,'unknown');
 drop('lid777');
 out=await invoke('tmdb_777');
 assert.equal(out.index,'unknown');assert.equal(out.identity.pointer.record,'unknown','no proved holder is unproved, not none');
 // an observed lane with no retry record: the retry absence is unproved too
 out=await invoke('tmdb_1');
 assert.equal(out.identity.pointer.record==='none',false);
 document('letterboxd/facts/links.json',{'tmdb:1':'tmdb-1','letterboxd:lid1':'tmdb-1','letterboxd:ghost':'tmdb-1','tmdb:777':'tmdb-777','letterboxd:lid777':'tmdb-777','letterboxd:ghost7':'tmdb-777'});
 out=await invoke('tmdb_1');
 assert.equal(out.identity.status,'partial');assert.notEqual(out.lane,'none');assert.equal(out.retry.classification,'unknown');
 document('letterboxd/facts/links.json',{'tmdb:777':'tmdb-777','letterboxd:lid777':'tmdb-777','letterboxd:ghost':'tmdb-777'});
 document('letterboxd/facts/links.json',{'tmdb:777':'tmdb-777','letterboxd:lid777':'tmdb-777'});
 out=await invoke('tmdb_777');
 assert.equal(out.identity.status,'present');assert.equal(out.lane,'none');assert.equal(out.cause,'not_in_queue','under complete coverage the negatives are proved');
}

// 16c. A retry-only holder (exhausted retries are absent from the pending lanes) under an authorized LID is found for a tmdb_<n> request, and no lane is invented.
{
 const opened=await ctx.readQueueHead(env),stored=clone(opened.current);
 const next=clone(stored);next.retries={...(stored.retries||{}),lid777:{attempts:10,kind:'validation_error',scope:'item'}};
 assert.notEqual(await PredictionD1.writeQueue(env,opened.head,next),null);
 out=await invoke('tmdb_777');
 assert.equal(out.identity.status,'present');assert.equal(out.lane,'none','no pending lane is invented');
 assert.equal(out.cause,'prediction_retry_exhausted');assert.equal(out.eligibleNow,false);assert.equal(out.retry.attempts,10);assert.equal(out.identity.pointer.queue,'lid777');
 // The same retry under both spellings is a queue conflict, not a pick.
 const both=clone(next);both.retries.tmdb_777={attempts:2,kind:'validation_error',scope:'item'};
 const head2=(await ctx.readQueueHead(env)).head;assert.notEqual(await PredictionD1.writeQueue(env,head2,both),null);
 out=await invoke('tmdb_777');
 assert.equal(out.identity.status,'conflict');assert.equal(out.identity.reason,'multiple_queue_entries');assert.equal(out.eligibleNow,null);
 const head3=(await ctx.readQueueHead(env)).head;assert.notEqual(await PredictionD1.writeQueue(env,head3,stored),null);
}

// 16d. Two authorized record holders with complete coverage and a stable lane: the conflict is settled before the comparison, so membership never matches.
{
 await put('lid777');await put('tmdb_777',{...FINGERPRINT,fingerprintHash:'fp-two'});
 out=await invoke('tmdb_777',{membership:true});
 assert.equal(out.identity.status,'conflict');assert.equal(out.identity.reason,'multiple_pointers');
 assert.equal(out.membership.parity,'not_comparable');assert.equal(out.membership.notComparableReason,'identity_conflict');
 drop('lid777');drop('tmdb_777');
}

// 16e. Fences bound to the pin the rebuild actually used.
{
 document('letterboxd/facts/links.json',{'tmdb:1':'tmdb-1','letterboxd:lid1':'tmdb-1','tmdb:777':'tmdb-777','letterboxd:lid777':'tmdb-777'});
 const real=ctx.PublishedEpg.currentGeneration;
 // the generation moved between the pin and the first snapshot
 const realPin=ctx.queuePin;let armed=false;ctx.queuePin=async(...args)=>{const pinned=await realPin(...args);armed=true;return pinned;};
 ctx.PublishedEpg.currentGeneration=async(...args)=>{const g=await real(...args);return armed?{...g,fence:g.fence+':moved'}:g;};
 out=await invoke('tmdb_1',{membership:true});
 assert.equal(out.membership.status,'not_comparable');assert.equal(out.membership.reason,'generation_changed_during_read');
 // the live generation unreadable on both samples after the pin
 armed=false;ctx.PublishedEpg.currentGeneration=async(...args)=>armed?null:real(...args);
 out=await invoke('tmdb_1',{membership:true});
 assert.equal(out.membership.status,'not_comparable');assert.notEqual(out.membership.parity,'match');assert.equal(out.membership.reason,'generation_unreadable');
 ctx.PublishedEpg.currentGeneration=real;ctx.queuePin=realPin;
 // the shows signature is not applicable
 const sig=ctx.PublishedEpg.assignedShowsSignature;ctx.PublishedEpg.assignedShowsSignature=async()=>null;
 out=await invoke('tmdb_1',{membership:true});
 assert.notEqual(out.membership.parity,'match');
 ctx.PublishedEpg.assignedShowsSignature=sig;
 // the same refreshedAt and a different queue revision, written after the diagnostic read the queue
 const oldRead=ctx.readFilmState;let once=true;
 ctx.readFilmState=async(e,id)=>{if(once){once=false;const opened=await ctx.readQueueHead(env);await PredictionD1.writeQueue(env,opened.head,{...clone(opened.current),trigger:'same_instant_other_revision'});}return oldRead(e,id);};
 out=await invoke('tmdb_1',{membership:true,writer:true});
 assert.equal(out.membership.reason,'queue_changed_during_read');
 ctx.readFilmState=oldRead;await reconcile();
 // a malformed lane (an id in both)
 {const opened=await ctx.readQueueHead(env),stored=clone(opened.current),bad=clone(stored);bad.hotPending=['tmdb_1'];bad.coldPending=['tmdb_1',...stored.coldPending.filter(id=>id!=='tmdb_1')];
  assert.notEqual(await PredictionD1.writeQueue(env,opened.head,bad),null);
  out=await invoke('tmdb_1',{membership:true});
  assert.notEqual(out.membership.parity,'match');assert.ok(['queue_shape_invalid'].includes(out.membership.reason),JSON.stringify(out.membership));
  assert.notEqual(await PredictionD1.writeQueue(env,(await ctx.readQueueHead(env)).head,stored),null);}
 // the rebuild's own basis is not completed
 const realBuild=ctx.buildPredictionQueue;ctx.buildPredictionQueue=async(...args)=>({...(await realBuild(...args)),priorityBasis:'neutral'});
 out=await invoke('tmdb_1',{membership:true});
 assert.equal(out.membership.status,'evaluated');assert.equal(out.membership.parity,'not_comparable');assert.equal(out.membership.notComparableReason,'rebuild_basis_not_completed');
 ctx.buildPredictionQueue=realBuild;
}

// 16f. A Watchlist film outside the programme with a confirmed recovery intent of both fingerprint and prediction: the real builder names the work. The Watchlist membership adapter is substituted (as tests/prediction-recovery-intent.mjs does;
// its own D1 behaviour is covered by tests/watchlist-worker.mjs); the builder, admission and the recovery branch are the real code.
{
 const settledId=(sql(file,'SELECT film_id FROM prediction_pointer LIMIT 1')[0]||{}).film_id;
 const realWatchlist=ctx.watchlistQueueMembership,realOverlay=ctx.predictionRecoveryOverlay;
 ctx.watchlistQueueMembership=async()=>({films:[{id:settledId,title:settledId,year:2020,tmdbId:settledId.replace('tmdb_',''),shows:[]}]});
 ctx.predictionRecoveryOverlay=async()=>({ready:true,revision:9,size:1,deniesPrediction:id=>id===settledId,deniesFingerprint:id=>id===settledId,modeOf:()=>'fingerprint_and_prediction',activeIds:()=>[settledId],confirmedAtOf:()=>null});
 out=await invoke(settledId,{membership:true});
 assert.equal(out.membership.status,'evaluated',JSON.stringify(out.membership));
 assert.equal(out.membership.filmContext,'present');assert.equal(out.membership.reason,'recovery_intent');
 assert.equal(out.membership.work.requiredWork,'fingerprint_and_prediction');assert.equal(out.membership.expectedLane!=='none',true);
 ctx.watchlistQueueMembership=realWatchlist;ctx.predictionRecoveryOverlay=realOverlay;
}

// 16g. Film/Person held: the resolver is unavailable and the answer is a raw observation of the requested key; reopened, the same request is canonical again.
{
 sql(file,"UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1");
 out=await invoke('tmdb_1');
 assert.equal(out.identity.status,'unavailable');assert.equal(out.identity.attribution,'raw_spelling');assert.deepEqual(out.identity.storageIds,['tmdb_1']);
 sql(file,"UPDATE film_person_authority SET cutover='open',generation=generation+1 WHERE id=1");
 out=await invoke('tmdb_1');
 assert.equal(out.identity.status,'present');
}

// 16h. A merged Film: the redirect is followed to the survivor and the old spelling is not authorized evidence of it.
{
 film('film:old:9',[['letterboxd','old9']]);film('film:new:9',[['tmdb','9'],['letterboxd','new9']]);
 sql(file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:old:9','film:new:9','"+AT+"')");
 document('letterboxd/facts/links.json',{'tmdb:9':'tmdb-9','letterboxd:new9':'tmdb-9','letterboxd:old9':'tmdb-9'});putRecord('tmdb-9',{letterboxd:'new9',tmdb:'9'});
 out=await invoke('tmdb_9');
 assert.equal(out.identity.survivor,'film:new:9');assert.deepEqual(out.identity.storageIds,['new9','tmdb_9']);
 out=await invoke('old9');
 assert.equal(out.identity.survivor,'film:new:9',JSON.stringify(out.identity));assert.ok(out.identity.redirectedFrom.includes('film:old:9')||out.identity.status!=='present',JSON.stringify(out.identity));
}

// 16i. Output projection corners: a partial record with both facts proved and no index row is unknown; an unreadable queue never reports a retry absence.
{
 const profile={version:1,profileHash:'p'};
 const index=ctx.predictionDiagnosticIndex({indexStatus:'recorded',profileStatus:'recorded',profile,index:{}},'tmdb_1',{status:'recorded',partial:true,fingerprint:{},predictions:{current:{}}});
 assert.equal(index,'unknown');
 const whole=ctx.predictionDiagnosticIndex({indexStatus:'recorded',profileStatus:'recorded',profile,index:{}},'tmdb_1',{status:'recorded',fingerprint:{},predictions:{current:{}}});
 assert.equal(whole,'not_recorded','a complete identity still proves the absence');
 const snapshot=await ctx.loadPredictionDiagnosticSnapshot(env,'tmdb_1',null);
 const view=plain(ctx.predictionFilmDiagnostic({...snapshot,queue:null,queueStatus:'unavailable'},'tmdb_1',Date.now()));
 assert.equal(view.retry.classification,'unknown');assert.equal(view.identity.pointer.queue,'unknown');
}

// 16. The handler rejects a non-boolean flag and an unknown field before any read.
{
 const q0=stats.queries+stats.batches;
 for(const bad of [{filmId:'tmdb_1',queueMembership:'yes'},{filmId:'tmdb_1',path:'x'},{filmId:'../x'}]){
  const reply=await ctx.mcpCallTool({name:'prediction_film_diagnostics',arguments:bad},'2025-11-25',env,{});
  assert.equal(reply.result.isError,true);
 }
 assert.equal(stats.queries+stats.batches,q0,'rejected arguments read nothing');
}
console.log('prediction-diagnostics-identity-integration ok');
