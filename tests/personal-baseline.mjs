// AIR-838 (ADR 0246 node I3): the manifest-bound baseline dry run over frozen fixtures. Pure planner, no database:
// every bundle below is synthetic JSON pinned by the same section digest the planner verifies. Sections:
//  A manifest integrity refusals        D rating history: occurrence, rolled_back, duplicate/conflict identity
//  B identity: attributed/pending/conflict by claims only, diary correction vs contradiction, floors and parity
//  C watchlist keyed seed inventory     E viewings, reassignments, per-Film planned coverage
//  F digest/replay, CLI read-only, dormancy, measured-size smoke
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {planPersonalBaseline,sectionDigest} from '../src/personal-baseline.js';
import {observe,readFilms} from '../src/personal-facts.js';
import {world,claimSql,sql,before,rows as dbRows,root as supportRoot} from './personal-facts-support.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as ListingEvidence from '../src/watchlist-listing-evidence.js';

const T=(day,second=0)=>new Date(Date.UTC(2026,0,day,10,0,second)).toISOString();
const SCAN_AT=T(3);
const hex=ch=>ch.repeat(64);
const obs=async(factKey,fact,value,observedAt,source,{sourceRef=null,ingestedAt=null,effectiveOn=null}={})=>{const o=await observe({factKey,fact,value,observedAt,source,sourceRef,effectiveOn});return ingestedAt?{...o,ingestedAt}:o;};
const claim=(filmId,scheme,value,extra={})=>({filmId,scheme,value,trusted:1,conflicting:0,...extra});

async function bundle(documents,{id='freeze-1',complete=true}={}){
 const pins=[];
 for(const [key,value] of Object.entries(documents))pins.push({key,sha256:await sectionDigest(value??null)});
 return {manifest:{id,complete,frozenAt:T(7),documents:pins},documents};
}
async function refusalsWith(documents,code){
 const frozen=await bundle(documents);
 await assert.rejects(planPersonalBaseline(frozen),error=>error.code===code,code);
}
const identityOf=p=>p.accounting.personal.input===p.accounting.personal.attributed+p.accounting.personal.duplicate+p.accounting.personal.pending+p.accounting.personal.conflict+p.accounting.personal.excluded;

async function richDocuments(){
 const aRating=await obs('tmdb-101','rating',4,SCAN_AT,'letterboxd_films_list',{sourceRef:'scan1'});
 const aWatched=await obs('tmdb-101','watched',true,SCAN_AT,'letterboxd_films_list',{sourceRef:'scan1'});
 const bHistFirst={kind:'first_observed',recordedAt:T(2),value:2.5,observedAt:T(2),source:'owner',sourceRef:null,observationId:hex('b'),previous:null};
 const records=[
  {factKey:'tmdb-101',record:{schemaVersion:1,factKey:'tmdb-101',links:{letterboxd:'aaa',tmdb:'101'},rating:aRating,watched:aWatched,
   watchlist:await obs('tmdb-101','watchlist',true,T(1),'letterboxd_watchlist',{sourceRef:'wscan'}),
   ratingHistory:[{kind:'first_observed',recordedAt:T(3),value:4,observedAt:SCAN_AT,source:'letterboxd_films_list',sourceRef:'scan1',observationId:aRating.observationId,previous:null}]}},
  {factKey:'lb-bbb',record:{schemaVersion:1,factKey:'lb-bbb',links:{letterboxd:'bbb',tmdb:null},
   rating:await obs('lb-bbb','rating',2.5,T(4),'owner'),watched:await obs('lb-bbb','watched',false,T(4),'owner'),
   watchlist:await obs('lb-bbb','watchlist',false,T(1),'letterboxd_watchlist',{sourceRef:'wscan'}),ratingHistory:[bHistFirst]}},
  {factKey:'tmdb-202',record:{schemaVersion:1,factKey:'tmdb-202',links:{letterboxd:'bbb',tmdb:'202'},
   rating:await obs('tmdb-202','rating',2,T(1),'owner'),
   ratingHistory:[JSON.parse(JSON.stringify(bHistFirst)),{kind:'rolled_back',recordedAt:T(2,30),value:5,observedAt:T(1),source:'owner',sourceRef:null,observationId:hex('c'),previous:{value:2,observedAt:T(1),source:'owner',observationId:hex('d')}}]}},
  {factKey:'lb-ccc',record:{schemaVersion:1,factKey:'lb-ccc',links:{letterboxd:'ccc',tmdb:null},
   rating:await obs('lb-ccc','rating',1.5,T(4),'letterboxd_diary',{sourceRef:'entry-c',ingestedAt:T(4,10)}),
   watchlist:await obs('lb-ccc','watchlist',true,T(1),'letterboxd_watchlist',{sourceRef:'wscan'})}},
  {factKey:'tmdb-404',record:{schemaVersion:1,factKey:'tmdb-404',links:{letterboxd:'ddd',tmdb:'404'},
   rating:await obs('tmdb-404','rating',2.5,T(4),'owner')}},
  {factKey:'lb-ccc2',record:{schemaVersion:1,factKey:'lb-ccc2',links:{letterboxd:'ccc2',tmdb:null},
   rating:{value:99,observedAt:T(4),source:'owner',sourceRef:null,observationId:hex('e')},
   watchlist:{value:true,observedAt:'not-a-date',source:'letterboxd_watchlist',sourceRef:'wscan',observationId:hex('f')}}},
  {factKey:'lb-ggg',record:{schemaVersion:1,factKey:'lb-ggg',links:{letterboxd:'ggg',tmdb:null},
   rating:await obs('lb-ggg','rating',1.5,T(5),'letterboxd_diary',{sourceRef:'entry-1',ingestedAt:T(5,10)})}},
  {factKey:'tmdb-606',record:{schemaVersion:1,factKey:'tmdb-606',links:{letterboxd:'ggg',tmdb:'606'},
   rating:await obs('tmdb-606','rating',2,T(5),'letterboxd_diary',{sourceRef:'entry-1',ingestedAt:T(5,20),effectiveOn:'2026-01-05'})}},
  {factKey:'lb-hhh',record:{schemaVersion:1,factKey:'lb-hhh',links:{letterboxd:'hhh',tmdb:null},
   rating:await obs('lb-hhh','rating',1.5,T(6),'letterboxd_export',{sourceRef:'row-17'})}},
  {factKey:'tmdb-707',record:{schemaVersion:1,factKey:'tmdb-707',links:{letterboxd:'hhh',tmdb:'707'},
   rating:await obs('tmdb-707','rating',2,T(6),'letterboxd_export',{sourceRef:'row-17'})}},
  {factKey:'lb-iii',record:{schemaVersion:1,factKey:'lb-iii',links:{letterboxd:'iii',tmdb:null},
   rating:await obs('lb-iii','rating',1,T(6),'letterboxd_diary',{sourceRef:'entry-9'})}},
  {factKey:'tmdb-808',record:{schemaVersion:1,factKey:'tmdb-808',links:{letterboxd:'iii',tmdb:'808'},
   rating:await obs('tmdb-808','rating',1.5,T(6),'letterboxd_diary',{sourceRef:'entry-9'})}},
  {factKey:'lb-jjj',record:{schemaVersion:1,factKey:'lb-jjj',links:{letterboxd:'jjj',tmdb:null},
   rating:await obs('lb-jjj','rating',1,T(6),'letterboxd_diary',{sourceRef:'entry-5'})}},
  {factKey:'tmdb-909',record:{schemaVersion:1,factKey:'tmdb-909',links:{letterboxd:'jjj',tmdb:'909'},
   rating:await obs('tmdb-909','rating',2,T(6),'letterboxd_diary',{sourceRef:'entry-5',ingestedAt:T(6,5)})}},
  {factKey:'tmdb-111',record:{schemaVersion:1,factKey:'tmdb-111',links:{letterboxd:null,tmdb:'111'},
   watchlist:await obs('tmdb-111','watchlist',true,T(1),'letterboxd_watchlist',{sourceRef:'wscan'})}},
  {factKey:'lb-nnn',record:{schemaVersion:1,factKey:'lb-nnn',links:{letterboxd:'nnn',tmdb:'222'},identity:{kind:'inferred',basis:'title_year_search',sourceRef:'arch1'},
   inferredPairs:[{kind:'inferred',basis:'title_year_search',sourceRef:'arch1',letterboxd:'nnn',tmdb:'222'}],
   rating:await obs('lb-nnn','rating',1.5,T(2),'letterboxd_export',{sourceRef:'arch1'})}},
  {factKey:'lb-old1',record:{schemaVersion:1,factKey:'lb-old1',links:{letterboxd:'old1',tmdb:null},
   watchlist:{value:true,observedAt:'garbage',source:'letterboxd_watchlist',sourceRef:'wscan',observationId:hex('9')}}},
 ];
 const snapshot=(mode,sourceKey,after)=>JSON.stringify({mode,row:{source_key:sourceKey},after});
 return {
  links:{'letterboxd:aaa':'tmdb-101','tmdb:101':'tmdb-101','letterboxd:bbb':'lb-bbb','tmdb:202':'tmdb-202','letterboxd:ccc':'lb-ccc','letterboxd:ghost':'lb-ghost','tmdb:999':'lb-ccc'},
  records,
  claims:[
   claim('film:a','letterboxd','aaa'),claim('film:a','tmdb','101'),
   claim('film:b','letterboxd','bbb'),claim('film:b','tmdb','202'),
   claim('film:d','letterboxd','ddd'),claim('film:x','tmdb','404'),
   claim('film:e','letterboxd','eee'),claim('film:e','tmdb','505'),
   claim('film:g','letterboxd','ggg'),claim('film:g','tmdb','606'),
   claim('film:h','letterboxd','hhh'),claim('film:h','tmdb','707'),
   claim('film:i','letterboxd','iii'),claim('film:i','tmdb','808'),
   claim('film:j','letterboxd','jjj'),claim('film:j','tmdb','909'),
   claim('film:n','tmdb','222'),
  ],
  filmsListScan:{schemaVersion:1,scanId:'scan1',observedAt:SCAN_AT,total:5,films:{aaa:4,bbb:2.5,eee:4.5,fff:1.5,nnn:3.5}},
  diaryHistory:{schemaVersion:1,entries:{
   'viewing:1':{key:'viewing:1',keyBasis:'viewing_id',viewingId:'1',identity:{type:'letterboxd_lid',value:'aaa'},watchedDate:'2026-01-05',viewings:1,viewingsCertain:true,ratingAtEntry:4,rewatch:false},
   'day:lid:ccc|2026-01-06':{key:'day:lid:ccc|2026-01-06',keyBasis:'identity_date',identity:{type:'letterboxd_lid',value:'ccc'},watchedDate:'2026-01-06',viewings:2,viewingsCertain:false,ratingAtEntry:null,rewatch:'unknown'},
   'viewing:2':{key:'viewing:2',keyBasis:'viewing_id',identity:null,aliases:[{type:'letterboxd_slug',value:'some-slug'}],watchedDate:'2026-01-06',viewings:1,viewingsCertain:true,ratingAtEntry:null,rewatch:'unknown'},
   'viewing:3':{key:'viewing:3',keyBasis:'viewing_id',identity:{type:'letterboxd_lid',value:'aaa'},viewings:1,viewingsCertain:true,ratingAtEntry:null,rewatch:'unknown'},
  }},
  conflicts:{'letterboxd:zzz':{links:{letterboxd:'zzz'},reason:'alias_conflict',count:2}},
  watchlist:{
   pointer:{snapshotId:'s2',version:2},
   snapshots:[{snapshotId:'s1',version:1,observedAt:T(1,1)},{snapshotId:'s2',version:2,observedAt:T(2,1)},{snapshotId:'s3',version:3,observedAt:T(3,1)}],
   members:[{snapshotId:'s1',lid:'old1'},{snapshotId:'s1',lid:'aaa'},{snapshotId:'s2',lid:'aaa'},{snapshotId:'s2',lid:'cur1'},{snapshotId:'s2',lid:'back1'},{snapshotId:'s3',lid:'new1'}],
   changes:[{snapshotId:'s1',kind:'added',lid:'old1'},{snapshotId:'s2',kind:'removed',lid:'old1'},{snapshotId:'s2',kind:'added',lid:'cur1'},{snapshotId:'gone',kind:'added',lid:'ghost1'},{snapshotId:'s3',kind:'added',lid:'new1'}],
   ledger:[{lid:'old1',state:'resolved',firstSeenVersion:1},{lid:'gone1',state:'terminal',firstSeenVersion:1},{lid:'back1',state:'superseded',firstSeenVersion:2},{lid:'cur1',state:'pending',firstSeenVersion:2},{lid:'late1',state:'pending',firstSeenVersion:3}],
  },
  reassignments:{
   ledger:[
    {reassignmentId:'m1',kind:'merge',fromFilmId:'film:b',toFilmId:'film:a',reverses:null,state:'reversed'},
    {reassignmentId:'sp1',kind:'split',fromFilmId:'film:a',toFilmId:'film:b',reverses:'m1',state:'applied'},
    {reassignmentId:'m2',kind:'merge',fromFilmId:'film:c',toFilmId:'film:a',reverses:null,state:'applied'},
   ],
   items:[
    {reassignmentId:'m1',itemKind:'fact',itemKey:'rating',movedRev:3,snapshotJson:snapshot('moved','letterboxd:bbb','obs-rating-b')},
    {reassignmentId:'m1',itemKind:'fact',itemKey:'watched',movedRev:2,snapshotJson:snapshot('moved','letterboxd:bbb','obs-watched-b')},
    {reassignmentId:'m1',itemKind:'floor',itemKey:'watched',movedRev:null,snapshotJson:snapshot('moved','letterboxd:bbb','obs-floor-b')},
    {reassignmentId:'m1',itemKind:'history',itemKey:'film:b|a|x|0',movedRev:null,snapshotJson:null},
    {reassignmentId:'m1',itemKind:'lineage',itemKey:'lb-bbb',movedRev:null,snapshotJson:null},
    {reassignmentId:'sp1',itemKind:'fact',itemKey:'rating',movedRev:null,snapshotJson:null},
    {reassignmentId:'sp1',itemKind:'fact',itemKey:'watched',movedRev:null,snapshotJson:null},
    {reassignmentId:'sp1',itemKind:'floor',itemKey:'watched',movedRev:null,snapshotJson:null},
    {reassignmentId:'sp1',itemKind:'history',itemKey:'film:b|a|x|0',movedRev:null,snapshotJson:null},
    {reassignmentId:'sp1',itemKind:'lineage',itemKey:'lb-bbb',movedRev:null,snapshotJson:null},
    {reassignmentId:'m2',itemKind:'fact',itemKey:'rating',movedRev:1,snapshotJson:snapshot('moved','letterboxd:ccc','obs-m2-rating')},
    {reassignmentId:'nope',itemKind:'fact',itemKey:'rating',movedRev:null,snapshotJson:null},
   ],
   displaced:[
    {reassignmentId:'m1',itemKind:'fact',itemKey:'rating',filmId:'film:a',rowJson:'{}'},
    {reassignmentId:'nope',itemKind:'fact',itemKey:'watched',filmId:'film:a',rowJson:'{}'},
   ],
   currentFacts:[
    {filmId:'film:a',table:'fact',kind:'rating',sourceKey:'letterboxd:bbb',observationId:'obs-rating-b',rev:3},
    {filmId:'film:a',table:'fact',kind:'watched',sourceKey:'letterboxd:aaa',observationId:'obs-new-a',rev:5},
    {filmId:'film:a',table:'floor',kind:'watched',sourceKey:'letterboxd:bbb',observationId:'obs-other',rev:null},
    {filmId:'film:a',table:'floor',kind:'rating',sourceKey:'letterboxd:ccc',observationId:'obs-c-floor-rating',rev:null},
    {filmId:'film:c',table:'fact',kind:'rating',sourceKey:'letterboxd:ccc',observationId:'obs-c-current',rev:2},
   ],
  },
 };
}

// ---------- A: manifest integrity ----------
{
 const docs=await richDocuments();
 const good=await bundle(docs);
 const plan=await planPersonalBaseline(good);
 assert.equal(plan.readOnly,true);assert.equal(plan.liveExecution,false);
 assert.match(plan.digest,/^[0-9a-f]{64}$/);

 const incomplete=structuredClone(good);incomplete.manifest.complete=false;
 await assert.rejects(planPersonalBaseline(incomplete),e=>e.code==='manifest_incomplete');

 const unpinned=structuredClone(good);unpinned.manifest.documents=unpinned.manifest.documents.filter(p=>p.key!=='claims');
 await assert.rejects(planPersonalBaseline(unpinned),e=>e.code==='manifest_unpinned');

 const absent=structuredClone(good);delete absent.documents.claims;
 await assert.rejects(planPersonalBaseline(absent),e=>e.code==='manifest_incomplete');

 const tampered=structuredClone(good);tampered.documents.records[0].record.rating.value=1;
 await assert.rejects(planPersonalBaseline(tampered),e=>e.code==='manifest_digest_mismatch');

 const badTotal=structuredClone(docs);badTotal.filmsListScan.total=99;
 await refusalsWith(badTotal,'manifest_inconsistent');

 const dupRecord=structuredClone(docs);dupRecord.records.push(dupRecord.records[0]);
 await refusalsWith(dupRecord,'manifest_inconsistent');

 const noScanKey=structuredClone(docs);delete noScanKey.filmsListScan;
 await refusalsWith(noScanKey,'manifest_incomplete');
 await refusalsWith({...structuredClone(docs),records:null},'manifest_incomplete');
 const emptyWatchlist=structuredClone(docs);emptyWatchlist.watchlist={};
 await refusalsWith(emptyWatchlist,'manifest_incomplete');
 const missingLedger=structuredClone(docs);delete missingLedger.watchlist.ledger;
 await refusalsWith(missingLedger,'manifest_incomplete');
 const badRecord=structuredClone(docs);badRecord.records[0].record='broken';
 await refusalsWith(badRecord,'manifest_inconsistent');
 const hugeDiary={entries:Object.fromEntries(Array.from({length:250001},(_,i)=>['k'+i,null]))};
 await refusalsWith({...structuredClone(docs),diaryHistory:hugeDiary},'input_too_large');
 await refusalsWith({...structuredClone(docs),diaryHistory:{}},'manifest_inconsistent');
 await refusalsWith({...structuredClone(docs),reassignments:{}},'manifest_incomplete');
 console.log('A manifest refusals ok');
}

// ---------- B: identity, classification, floors ----------
{
 const plan=await planPersonalBaseline(await bundle(await richDocuments()));
 assert.ok(identityOf(plan),JSON.stringify(plan.accounting.personal));
 assert.ok(plan.accounting.personal.excluded>=1); // the value-99 record is excluded with a reason, never guessed
 assert.ok(plan.excluded.some(e=>e.reason==='invalid_observation'));
 const byFilm=id=>plan.plannedFacts.filter(f=>f.filmId===id);
 // film:a facts are the scan-floor observations themselves (record and floor are one observation, counted duplicate)
 assert.equal(byFilm('film:a').length,2);
 assert.ok(plan.accounting.personal.duplicate>=2);
 // film:b: explicit watched:false survives beside a known rating; the newer owner rating wins over the older record
 const b=Object.fromEntries(byFilm('film:b').map(f=>[f.kind,f]));
 assert.equal(b.watched.value,false);assert.equal(b.rating.value,2.5);assert.equal(b.rating.origin,'record');
 // film:e exists only as floors: both kinds materialized from the scan alone
 const e=Object.fromEntries(byFilm('film:e').map(f=>[f.kind,f]));
 assert.equal(e.rating.value,4.5);assert.equal(e.rating.origin,'floor');assert.equal(e.watched.value,true);
 assert.equal(plan.floorParity.missingFact,0);assert.equal(plan.floorParity.olderThanFloor,0);
 assert.ok(plan.floorParity.floorOnlyKinds>=2);
 assert.ok(plan.plannedFloors.some(f=>f.filmId==='film:e'&&f.kind==='rating'));
 // pending: ccc record (no claim) and the fff floors are pending source observations, never facts
 assert.ok(plan.sourceObservations.some(o=>o.sourceKey==='letterboxd:ccc'&&o.status==='pending'));
 assert.ok(plan.sourceObservations.some(o=>o.sourceKey==='letterboxd:fff'&&o.status==='pending'));
 assert.equal(byFilm('film:c').length,0);
 // competing claims: film:d record is conflict-held, no planned fact for either claimant film
 assert.equal(byFilm('film:d').length,0);assert.equal(byFilm('film:x').length,0);
 assert.ok(plan.sourceObservations.some(o=>o.sourceKey==='letterboxd:ddd'&&o.status==='conflict'));
 // inferred pair never bridges: the lb-nnn record and its scan floor stay pending, lineage pending with reason
 assert.ok(plan.sourceObservations.some(o=>o.sourceKey==='letterboxd:nnn'&&o.status==='pending'&&o.reason==='inferred_pair_unverified'));
 assert.ok(plan.lineagePending.some(l=>l.legacyKey==='lb-nnn'&&l.reason==='inferred_pair_unverified'));
 assert.equal(byFilm('film:n').length,0);
 // effectiveOn survives into the planned fact and the disposition payload; older observations keep their own row
 assert.equal(byFilm('film:g')[0].effectiveOn,'2026-01-05');
 const gDisp=plan.dispositions.find(d=>d.factKey==='tmdb-606');
 assert.equal(gDisp.disposition,'attributed');assert.equal(gDisp.effective,true);assert.equal(gDisp.payload.effectiveOn,'2026-01-05');
 const bRatings=plan.dispositions.filter(d=>d.disposition==='attributed'&&d.filmId==='film:b'&&d.kind==='rating');
 assert.ok(bRatings.length>=2);assert.ok(bRatings.some(d=>d.effective===false&&d.payload.value===2));
 assert.ok(plan.dispositions.some(d=>d.disposition==='duplicate'&&d.canonical.sourceKey==='letterboxd:aaa'));
 assert.equal(plan.dispositions.length,plan.accounting.personal.input);
 // diary correction ordered by read time (film:g), known read time beats missing (film:j)
 assert.equal(byFilm('film:g')[0].value,2);assert.equal(byFilm('film:g')[0].ingestedAt,T(5,20));
 assert.equal(byFilm('film:j')[0].value,2);
 // contradictory immutable records conflict with no guessed winner (film:h archive row, film:i diary without read times)
 assert.equal(byFilm('film:h').length,0);assert.equal(byFilm('film:i').length,0);
 assert.ok(plan.films.find(f=>f.filmId==='film:h').coverage.state==='conflict');
 assert.ok(plan.films.find(f=>f.filmId==='film:g').coverage.state==='complete');
 assert.ok(plan.films.find(f=>f.filmId==='film:e').coverage.state==='complete');
 // aliases and lineage
 assert.ok(plan.excluded.some(e=>e.reason==='alias_without_record'));
 assert.ok(plan.lineage.some(l=>l.legacyKey==='tmdb-101'&&l.filmId==='film:a'));
 assert.ok(plan.lineagePending.some(l=>l.legacyKey==='lb-ccc'));
 console.log('B identity/floors ok',JSON.stringify(plan.accounting.personal),JSON.stringify(plan.floorParity));
}

// ---------- D: history ----------
{
 const plan=await planPersonalBaseline(await bundle(await richDocuments()));
 const bHistory=plan.plannedHistory.filter(h=>h.filmId==='film:b');
 assert.equal(bHistory.length,2); // first_observed once (duplicate across the two records), rolled_back kept
 assert.equal(plan.accounting.history.duplicate,1);
 assert.ok(bHistory.some(h=>h.kind==='rolled_back'&&h.eventId.startsWith('film:b|r|')));
 assert.ok(bHistory.some(h=>h.kind==='first_observed'&&h.eventId.startsWith('film:b|a|')));
 assert.ok(plan.plannedHistory.every(h=>h.originFilmId===h.filmId));
 console.log('D history ok',JSON.stringify(plan.accounting.history));
}

// ---------- C: watchlist seed ----------
{
 const plan=await planPersonalBaseline(await bundle(await richDocuments()));
 const wl=plan.accounting.watchlist;
 assert.equal(wl.occurrences,wl.seeded+wl.duplicate+wl.excluded);
 const seed=Object.fromEntries(plan.watchlist.seed.map(s=>[s.key,s]));
 assert.deepEqual(seed['letterboxd:aaa'],{key:'letterboxd:aaa',witnessKind:'legacy_fact',witnessedAt:T(1),sourceRef:'tmdb-101'});
 assert.equal(seed['letterboxd:bbb'].witnessKind,'legacy_fact'); // the false legacy fact still proves listing
 assert.equal(seed['tmdb:111'].witnessKind,'legacy_fact');       // TMDB-only legacy key, keyed tmdb:<n>
 assert.equal(seed['letterboxd:old1'].witnessKind,'retained_member');
 assert.equal(seed['letterboxd:back1'].witnessKind,'retained_member'); // a real-time witness beats the ledger's unknown time
 assert.equal(seed['letterboxd:back1'].witnessedAt,T(2,1));
 assert.equal(seed['letterboxd:gone1'].witnessKind,'ledger');
 assert.equal(seed['letterboxd:gone1'].witnessedAt,null); // honestly unknown, no ledger field invented as a time
 assert.equal(seed['letterboxd:cur1'].witnessKind,'retained_member'); // unresolved current member, no Film needed
 assert.ok(plan.watchlist.unresolvedKeys.includes('letterboxd:cur1'));
 assert.ok(plan.watchlist.unresolvedKeys.includes('letterboxd:gone1'));
 assert.ok(plan.watchlist.excluded.some(x=>x.reason==='snapshot_absent'&&x.key==='letterboxd:ghost1'));
 assert.equal(plan.watchlist.prehistory.unobservedPrehistory,'not_counted');
 // independent keyed parity: newer-than-pointer snapshot is out of bound, no known key is missing
 const parity=plan.watchlist.parity;
 assert.equal(parity.pinnedPointerVersion,2);assert.deepEqual(parity.missingKeys,[]);
 assert.ok(parity.unseededKnownKeys.some(u=>u.key==='letterboxd:new1'&&u.reasons.includes('snapshot_out_of_bound')));
 assert.ok(parity.unseededKnownKeys.some(u=>u.key==='letterboxd:ghost1'&&u.reasons.includes('snapshot_absent')));
 assert.ok(plan.watchlist.excluded.some(x=>x.reason==='snapshot_out_of_bound'&&x.key==='letterboxd:new1'));
 // timed-first I7 semantics: malformed legacy times keep their key as untimed NULL witnesses, and a timed
 // retained witness beats an untimed legacy one for the same key.
 assert.deepEqual(plan.watchlist.seed.find(s=>s.key==='letterboxd:ccc2'),{key:'letterboxd:ccc2',witnessKind:'legacy_fact',witnessedAt:null,sourceRef:'lb-ccc2'});
 assert.deepEqual(plan.watchlist.seed.find(s=>s.key==='letterboxd:old1'),{key:'letterboxd:old1',witnessKind:'retained_member',witnessedAt:T(1,1),sourceRef:'s1'});
 assert.ok(plan.watchlist.excluded.some(x=>x.reason==='ledger_after_pointer'&&x.key==='letterboxd:late1'));
 assert.ok(plan.watchlist.parity.unseededKnownKeys.some(u=>u.key==='letterboxd:late1'&&u.reasons.includes('ledger_after_pointer')));
 assert.equal(plan.accounting.watchlist.occurrences,25);assert.equal(plan.accounting.watchlist.seeded,9);assert.equal(plan.accounting.watchlist.excluded,4);
 // pointer consistency refusals with recomputed valid pins
 const badMembers=structuredClone(await richDocuments());badMembers.watchlist.pointer.memberLids=['aaa'];
 await refusalsWith(badMembers,'manifest_inconsistent');
 const badVersion=structuredClone(await richDocuments());badVersion.watchlist.pointer.version=99;
 await refusalsWith(badVersion,'manifest_inconsistent');
 console.log('C watchlist seed ok',JSON.stringify(wl));
}

// ---------- E: viewings, reassignments, coverage ----------
{
 const plan=await planPersonalBaseline(await bundle(await richDocuments()));
 assert.equal(plan.accounting.viewings.entries,plan.accounting.viewings.attributed+plan.accounting.viewings.pending+plan.accounting.viewings.conflict+plan.accounting.viewings.excluded);
 assert.equal(plan.viewings.planned.length,1);assert.equal(plan.viewings.planned[0].filmId,'film:a');
 assert.equal(plan.viewings.pending.length,2); // lid without a claim, and the slug-only entry
 assert.equal(plan.viewings.excluded.length,1); // no watched date
 const r=plan.accounting.reassignments;
 assert.equal(r.items.total,r.items.wouldRestore+r.items.keptSurvivorWrite+r.items.needsOwner+r.items.excluded);
 // m1 is reversed (executed audit only); the proposed classification covers only the genuinely applied m2.
 assert.equal(r.items.wouldRestore,0);assert.equal(r.items.keptSurvivorWrite,2);assert.equal(r.items.needsOwner,2);assert.equal(r.items.excluded,1);
 const needs=plan.reassignments.proposed.needsOwner;
 assert.ok(needs.some(n=>n.item==='m2|fact|rating'&&n.reason==='occupied_restore_slot'));
 assert.ok(needs.some(n=>n.item==='current:m2:floor:rating'&&n.reason==='moved_source_identity'));
 assert.ok(!needs.some(n=>n.item.startsWith('m1|')),'reversed merge is never proposed');
 const audit=plan.reassignments.executedSplits.find(s=>s.reassignmentId==='sp1');
 assert.equal(audit.mirroredItems,5);assert.equal(audit.consistent,true);assert.equal(audit.mergeState,'reversed');assert.equal(audit.missingItems.length,0);
 assert.equal(r.displaced.orphan,1);assert.equal(r.displaced.accounted,1);
 assert.ok(r.items.excluded>=1); // the orphan item is accounted, not dropped
 assert.equal(plan.films.find(f=>f.filmId==='film:a').historyState,'inventoried');
 console.log('E viewings/reassignments ok',JSON.stringify(plan.accounting.viewings),JSON.stringify(r.items));
}

// ---------- S9/S10 consumption and alias mismatch (small bundles) ----------
{
 const rating=await obs('lb-ccc','rating',1.5,T(4),'owner');
 const mini=claims=>({links:{},records:[{factKey:'lb-ccc',record:{links:{letterboxd:'ccc',tmdb:null},rating}}],claims,
  filmsListScan:null,diaryHistory:null,conflicts:null,reassignments:null,
  watchlist:{pointer:null,snapshots:[],members:[],changes:[],ledger:[]}});
 const noClaim=await planPersonalBaseline(await bundle(mini([])));
 assert.equal(noClaim.accounting.personal.pending,1);assert.equal(noClaim.plannedFacts.length,0);
 assert.equal(noClaim.films.length,0);assert.equal(noClaim.viewings.present,false);
 const withClaim=await planPersonalBaseline(await bundle(mini([claim('film:c','letterboxd','ccc')])));
 assert.equal(withClaim.accounting.personal.attributed,1);assert.equal(withClaim.plannedFacts[0].filmId,'film:c');
 assert.equal(withClaim.films[0].historyState,'migration_pending');

 const mismatch=await planPersonalBaseline(await bundle({links:{'letterboxd:mm2':'lb-mm1'},
  records:[{factKey:'lb-mm1',record:{links:{letterboxd:'mm1',tmdb:null},rating:await obs('lb-mm1','rating',2,T(4),'owner')}}],
  claims:[claim('film:m','letterboxd','mm1')],filmsListScan:null,diaryHistory:null,conflicts:null,reassignments:null,watchlist:{pointer:null,snapshots:[],members:[],changes:[],ledger:[]}}));
 assert.equal(mismatch.accounting.personal.excluded,1);
 assert.ok(mismatch.excluded.some(e=>e.reason==='alias_record_mismatch'));

 // Inferred pair: bridged attribution is refused, direct later-verified attribution stands, and an id supplied
 // only by the alias index never bridges. A pair the record itself states (unmarked) still bridges.
 const nullSections={filmsListScan:null,diaryHistory:null,conflicts:null,reassignments:null,watchlist:{pointer:null,snapshots:[],members:[],changes:[],ledger:[]}};
 const inferredRecord={links:{letterboxd:'nnn',tmdb:'222'},identity:{kind:'inferred'},inferredPairs:[{kind:'inferred',letterboxd:'nnn',tmdb:'222'}],rating:await obs('lb-nnn','rating',1.5,T(2),'letterboxd_export',{sourceRef:'arch1'})};
 const bridged=await planPersonalBaseline(await bundle({links:{},records:[{factKey:'lb-nnn',record:inferredRecord}],claims:[claim('film:n','tmdb','222')],...nullSections}));
 assert.equal(bridged.accounting.personal.pending,1);assert.equal(bridged.plannedFacts.length,0);
 assert.equal(bridged.dispositions[0].reason,'inferred_pair_unverified');
 const verified=await planPersonalBaseline(await bundle({links:{},records:[{factKey:'lb-nnn',record:inferredRecord}],claims:[claim('film:n','letterboxd','nnn'),claim('film:n','tmdb','222')],...nullSections}));
 assert.equal(verified.accounting.personal.attributed,1);assert.equal(verified.plannedFacts[0].filmId,'film:n');
 const aliasOnly=await planPersonalBaseline(await bundle({links:{'tmdb:101':'lb-aaa'},records:[{factKey:'lb-aaa',record:{links:{letterboxd:'aaa',tmdb:null},rating:await obs('lb-aaa','rating',1.5,T(2),'owner')}}],claims:[claim('film:a','tmdb','101')],...nullSections}));
 assert.equal(aliasOnly.accounting.personal.pending,1);assert.equal(aliasOnly.dispositions[0].reason,'alias_only_bridge_unverified');
 const statedBridge=await planPersonalBaseline(await bundle({links:{},records:[{factKey:'lb-aaa',record:{links:{letterboxd:'aaa',tmdb:'101'},rating:await obs('lb-aaa','rating',1.5,T(2),'owner')}}],claims:[claim('film:a','tmdb','101')],...nullSections}));
 assert.equal(statedBridge.accounting.personal.pending,1);assert.equal(statedBridge.dispositions[0].reason,'bridge_index_disagreement');
 const agreeingBridge=await planPersonalBaseline(await bundle({links:{'letterboxd:aaa':'lb-aaa','tmdb:101':'lb-aaa'},records:[{factKey:'lb-aaa',record:{links:{letterboxd:'aaa',tmdb:'101'},rating:await obs('lb-aaa','rating',1.5,T(2),'owner')}}],claims:[claim('film:a','tmdb','101')],...nullSections}));
 assert.equal(agreeingBridge.accounting.personal.attributed,1);
 const aliasSource=await planPersonalBaseline(await bundle({links:{'letterboxd:aaa':'tmdb-101'},records:[{factKey:'tmdb-101',record:{links:{letterboxd:null,tmdb:'101'},rating:await obs('tmdb-101','rating',1.5,T(2),'owner')}}],claims:[claim('film:a','letterboxd','aaa')],...nullSections}));
 assert.equal(aliasSource.accounting.personal.pending,1);assert.equal(aliasSource.dispositions[0].reason,'alias_only_bridge_unverified');
 // Same observation id under distinct source keys stays two attributed dispositions under the storage identity.
 const sharedObs=await obs('tmdb-101','rating',1.5,T(2),'owner');
 const distinctSources=await planPersonalBaseline(await bundle({links:{},records:[
  {factKey:'lb-aaa',record:{links:{letterboxd:'aaa',tmdb:null},rating:sharedObs}},
  {factKey:'tmdb-101',record:{links:{letterboxd:null,tmdb:'101'},rating:sharedObs}}],
  claims:[claim('film:a','letterboxd','aaa'),claim('film:a','tmdb','101')],...nullSections}));
 const sharedDispositions=distinctSources.dispositions.filter(d=>d.disposition==='attributed');
 assert.equal(sharedDispositions.length,2);
 assert.equal(new Set(sharedDispositions.map(d=>d.sourceKey)).size,2);
 assert.equal(sharedDispositions.filter(d=>d.effective).length,1);
 assert.equal(distinctSources.plannedFacts.length,1);
 // An applied merge with a committed reversing split is an inconsistent ledger, never a proposal.
 const inconsistent=await planPersonalBaseline(await bundle({links:{},records:[],claims:[],filmsListScan:null,diaryHistory:null,conflicts:null,
  reassignments:{ledger:[{reassignmentId:'mx',kind:'merge',fromFilmId:'film:b',toFilmId:'film:a',reverses:null,state:'applied'},{reassignmentId:'sx',kind:'split',fromFilmId:'film:a',toFilmId:'film:b',reverses:'mx',state:'applied'}],
   items:[{reassignmentId:'mx',itemKind:'fact',itemKey:'rating',movedRev:1,snapshotJson:JSON.stringify({mode:'moved',row:{source_key:'letterboxd:bbb'},after:'o1'})},{reassignmentId:'sx',itemKind:'fact',itemKey:'rating',movedRev:null,snapshotJson:null}],
   displaced:[],currentFacts:[]},
  watchlist:{pointer:null,snapshots:[],members:[],changes:[],ledger:[]}}));
 assert.equal(inconsistent.accounting.reassignments.items.total,0);
 assert.equal(inconsistent.reassignments.executedSplits[0].inconsistentReason,'merge_applied_with_committed_split');
 assert.equal(inconsistent.reassignments.executedSplits[0].consistent,false);
 console.log('inferred/bridge/source-tuple fixtures ok');
 console.log('S9/S10 + alias mismatch ok');
}

// ---------- G: planned coverage parity with the real I1 reader on the staged schema ----------
{
 const docs=await richDocuments();
 const plan=await planPersonalBaseline(await bundle(docs));
 const filmIds=[...new Set([...plan.films.map(f=>f.filmId),...docs.claims.map(c=>c.filmId)])].sort();
 const {file,env}=world({films:filmIds});
 const q=v=>v===null||v===undefined?'NULL':typeof v==='boolean'?(v?'1':'0'):typeof v==='number'?String(v):`'${String(v).replaceAll("'","''")}'`;
 const statements=[];
 for(const c of docs.claims.filter(c=>c.trusted===1&&c.conflicting===0))statements.push(claimSql(c.filmId,c.scheme,c.value));
 for(const f of plan.plannedFacts)statements.push(`INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_ref,source_key,ingested_at,observation_id,effective_on,rev,updated_at) VALUES (${q(f.filmId)},${q(f.kind)},${q(f.value)},${q(f.observedAt)},${q(f.source)},${q(f.sourceRef)},${q(f.sourceKey)},${q(f.ingestedAt)},${q(f.observationId)},${q(f.effectiveOn)},1,${q(T(7))});`);
 for(const o of plan.sourceObservations)statements.push(`INSERT INTO personal_source_observation (source_key,kind,observation_id,claimed_scheme,claimed_value,status,reason,film_id,manifest_id,value,observed_at,source,source_ref,ingested_at,recorded_at) VALUES (${q(o.sourceKey)},${q(o.kind)},${q(o.observationId)},${q(o.claimedScheme)},${q(o.claimedValue)},${q(o.status)},${q(o.reason)},NULL,${q(plan.manifestId)},${q(o.value)},${q(o.observedAt)},${q(o.source)},${q(o.sourceRef)},${q(o.ingestedAt)},${q(T(7))});`);
 sql(file,statements.join('\n'));
 const read=await readFilms(env,plan.films.map(f=>f.filmId));
 const readByFilm=new Map(read.map(r=>[r.filmId,r]));
 assert.ok(plan.films.some(f=>f.filmId==='film:d'&&f.coverage.state==='conflict'),'competing-claims Film is in the plan with conflict coverage');
 for(const f of plan.films){
  const got=readByFilm.get(f.filmId);
  assert.equal(got.coverage.state,f.coverage.state,f.filmId+' coverage parity');
  assert.equal(got.consumed,f.consumed,f.filmId+' consumed parity');
  assert.equal(got.firstWatchCandidate,f.firstWatchCandidate,f.filmId+' firstWatchCandidate parity');
 }
 console.log('G I1 reader parity ok');
}

// ---------- H: same-inventory parity against the delivered I7 seeder ----------
{
 const docs=await richDocuments();
 const plan=await planPersonalBaseline(await bundle(docs));
 const file=path.join(supportRoot,'i7parity.sqlite');
 fs.copyFileSync(before,file);
 sql(file,fs.readFileSync('migrations/staged/watchlist-listing-evidence.sql','utf8'));
 const esc=v=>`'${String(v).replaceAll("'","''")}'`;
 const publishRaw=(sid,lids,version,observedAt,prevVersion,prevLids,changes,ledgerRows,movePointer)=>{
  const stmts=[
   `INSERT INTO watchlist_staging (snapshot_id,attempt_id,run_id,slot_key,expected_count,expected_sha256,started_at) VALUES (${esc(sid)},${esc(sid)},NULL,NULL,${lids.length},${esc('b'.repeat(64))},${esc(observedAt)})`,
   ...lids.map((lid,i)=>`INSERT INTO watchlist_member (snapshot_id,ordinal,lid,title,year,url) VALUES (${esc(sid)},${i},${esc(lid)},'Film ${lid}',2001,'https://x/${lid}')`),
   `INSERT INTO watchlist_snapshot (snapshot_id,version,scan_id,observed_at,committed_at,film_count,list_sha256,prev_version,slot_key,run_id) VALUES (${esc(sid)},${version},${esc('scan-'+sid)},${esc(observedAt)},${esc(observedAt)},${lids.length},${esc('b'.repeat(64))},${prevVersion},NULL,NULL)`,
   ...changes.map(c=>c.kind==='added'
    ?`INSERT INTO watchlist_change (snapshot_id,kind,lid,ordinal,prev_ordinal) VALUES (${esc(sid)},'added',${esc(c.lid)},${lids.indexOf(c.lid)},NULL)`
    :`INSERT INTO watchlist_change (snapshot_id,kind,lid,ordinal,prev_ordinal) VALUES (${esc(sid)},'removed',${esc(c.lid)},NULL,${prevLids.indexOf(c.lid)})`),
   ...ledgerRows.map(r=>`INSERT INTO watchlist_admission_pending (lid,first_seen_snapshot_id,first_seen_version,state,attempts,next_retry_at,last_reason,resolved_by,updated_at) VALUES (${esc(r.lid)},${esc(sid)},${r.firstSeenVersion},${esc(r.state)},0,NULL,NULL,NULL,${esc(observedAt)}) ON CONFLICT(lid) DO NOTHING`),
  ];
  if(movePointer){
   const cur=dbRows(file,'SELECT version,revision FROM watchlist_current WHERE id=1')[0];
   stmts.unshift(`UPDATE watchlist_current SET version=${version},snapshot_id=${esc(sid)},list_sha256=${esc('b'.repeat(64))},film_count=${lids.length},last_success_at=${esc(observedAt)},last_attempt_at=${esc(observedAt)},last_attempt_outcome='committed',revision=revision+1,updated_at=${esc(observedAt)} WHERE id=1 AND version=${cur.version} AND revision=${cur.revision}`);
  }
  sql(file,'BEGIN;\n'+stmts.join(';\n')+';\nCOMMIT;');
 };
 publishRaw('s1',['old1','aaa'],1,T(1,1),0,[],[{kind:'added',lid:'old1'},{kind:'added',lid:'aaa'}],[{lid:'old1',state:'pending',firstSeenVersion:1}],true);
 publishRaw('s2',['aaa','cur1','back1'],2,T(2,1),1,['old1','aaa'],[{kind:'removed',lid:'old1'},{kind:'added',lid:'cur1'},{kind:'added',lid:'back1'}],[{lid:'cur1',state:'pending',firstSeenVersion:2},{lid:'back1',state:'superseded',firstSeenVersion:2}],true);
 publishRaw('s3',['new1'],3,T(3,1),2,['aaa','cur1','back1'],[{kind:'added',lid:'new1'}],[],false);
 sql(file,`UPDATE watchlist_admission_pending SET state='resolved' WHERE lid='old1';
  INSERT INTO watchlist_admission_pending (lid,first_seen_snapshot_id,first_seen_version,state,attempts,next_retry_at,last_reason,resolved_by,updated_at) VALUES ('gone1','gone-snap',1,'terminal',0,NULL,NULL,NULL,${esc(T(1,1))}),('late1','s3',3,'pending',0,NULL,NULL,NULL,${esc(T(3,1))});`);
 const env={DB:d1Standin(file)};
 const activated=await ListingEvidence.activateListingCapture(env,{expectedPointerVersion:2,now:Date.parse(T(7))});
 assert.equal(activated.ok,true,JSON.stringify(activated));
 const legacyFacts=[];
 for(const {factKey,record} of [...docs.records].sort((a,b)=>a.factKey<b.factKey?-1:a.factKey>b.factKey?1:0)){
  const raw=record.watchlist;if(raw==null)continue;
  const lid=record.links?.letterboxd??(factKey.startsWith('lb-')?factKey.slice(3):null);
  const tmdb=record.links?.tmdb!=null?String(record.links.tmdb):(factKey.startsWith('tmdb-')?factKey.slice(5):null);
  const sourceKey=lid?'letterboxd:'+lid:tmdb?'tmdb:'+tmdb:(factKey.startsWith('lb-')?'letterboxd:'+factKey.slice(3):'tmdb:'+factKey.slice(5));
  legacyFacts.push({sourceKey,witnessedAt:raw.observedAt??null,sourceRef:factKey});
 }
 const seeded=await ListingEvidence.seedListingEvidence(env,{legacyFacts,expectedPointerVersion:2,now:Date.parse(T(7))});
 assert.equal(seeded.ok,true,JSON.stringify(seeded));
 const evidence=dbRows(file,'SELECT source_key,witness_kind,witnessed_at,source_ref FROM watchlist_listing_evidence ORDER BY source_key');
 const plannedSeed=plan.watchlist.seed.map(s=>({source_key:s.key,witness_kind:s.witnessKind,witnessed_at:s.witnessedAt,source_ref:s.sourceRef}));
 assert.deepEqual(evidence,plannedSeed);
 console.log('H I7 same-inventory parity ok');
}

// ---------- I: numeric snapshot-version order and malformed retained time, same-inventory I7 parity ----------
{
 const miniWatchlist={pointer:{snapshotId:'s12',version:12},
  snapshots:[{snapshotId:'s9',version:9,observedAt:T(9,1)},{snapshotId:'s10',version:10,observedAt:T(10,1)},{snapshotId:'s11',version:11,observedAt:''},{snapshotId:'s12',version:12,observedAt:T(12,1)}],
  members:[{snapshotId:'s11',lid:'mal1'},{snapshotId:'s12',lid:'mal1'}],
  changes:[{snapshotId:'s9',kind:'added',lid:'chg1'},{snapshotId:'s10',kind:'added',lid:'chg1'}],
  ledger:[]};
 const plan=await planPersonalBaseline(await bundle({links:{},records:[],claims:[],filmsListScan:null,diaryHistory:null,conflicts:null,reassignments:null,watchlist:miniWatchlist}));
 // Numeric version order: version 9 wins over version 10 for a change-only repeated LID (not lexicographic).
 assert.deepEqual(plan.watchlist.seed.find(s=>s.key==='letterboxd:chg1'),{key:'letterboxd:chg1',witnessKind:'retained_member',witnessedAt:T(9,1),sourceRef:'s9'});
 // An out-of-shape retained snapshot time is untimed; the later timed retained witness wins the key.
 assert.deepEqual(plan.watchlist.seed.find(s=>s.key==='letterboxd:mal1'),{key:'letterboxd:mal1',witnessKind:'retained_member',witnessedAt:T(12,1),sourceRef:'s12'});
 const file=path.join(supportRoot,'i7parity2.sqlite');
 fs.copyFileSync(before,file);
 sql(file,fs.readFileSync('migrations/staged/watchlist-listing-evidence.sql','utf8'));
 const esc=v=>`'${String(v).replaceAll("'","''")}'`;
 const publishSnap=(sid,version,observedAt,memberLids,changeLids,successAt)=>{
  const cur=dbRows(file,'SELECT version,revision FROM watchlist_current WHERE id=1')[0];
  const stmts=[
   `UPDATE watchlist_current SET version=${version},snapshot_id=${esc(sid)},list_sha256=${esc('b'.repeat(64))},film_count=${memberLids.length},last_success_at=${esc(successAt)},last_attempt_at=${esc(successAt)},last_attempt_outcome='committed',revision=revision+1,updated_at=${esc(successAt)} WHERE id=1 AND version=${cur.version} AND revision=${cur.revision}`,
   `INSERT INTO watchlist_staging (snapshot_id,attempt_id,run_id,slot_key,expected_count,expected_sha256,started_at) VALUES (${esc(sid)},${esc(sid)},NULL,NULL,${memberLids.length},${esc('b'.repeat(64))},${esc(successAt)})`,
   ...memberLids.map((lid,i)=>`INSERT INTO watchlist_member (snapshot_id,ordinal,lid,title,year,url) VALUES (${esc(sid)},${i},${esc(lid)},'Film ${lid}',2001,'https://x/${lid}')`),
   `INSERT INTO watchlist_snapshot (snapshot_id,version,scan_id,observed_at,committed_at,film_count,list_sha256,prev_version,slot_key,run_id) VALUES (${esc(sid)},${version},${esc('scan-'+sid)},${esc(observedAt)},${esc(successAt)},${memberLids.length},${esc('b'.repeat(64))},${cur.version},NULL,NULL)`,
   ...changeLids.map(lid=>`INSERT INTO watchlist_change (snapshot_id,kind,lid,ordinal,prev_ordinal) VALUES (${esc(sid)},'added',${esc(lid)},0,NULL)`),
  ];
  sql(file,'BEGIN;\n'+stmts.join(';\n')+';\nCOMMIT;');
 };
 for(let version=1;version<=8;version++)publishSnap('s'+version,version,T(version,1),[],[],T(version,1));
 publishSnap('s9',9,T(9,1),[],['chg1'],T(9,1));
 publishSnap('s10',10,T(10,1),[],['chg1'],T(10,1));
 publishSnap('s11',11,'',['mal1'],[],T(11,1));
 publishSnap('s12',12,T(12,1),['mal1'],[],T(12,1));
 const env={DB:d1Standin(file)};
 const activated=await ListingEvidence.activateListingCapture(env,{expectedPointerVersion:12,now:Date.parse(T(12,30))});
 assert.equal(activated.ok,true,JSON.stringify(activated));
 const seeded=await ListingEvidence.seedListingEvidence(env,{legacyFacts:[],expectedPointerVersion:12,now:Date.parse(T(12,30))});
 assert.equal(seeded.ok,true,JSON.stringify(seeded));
 const evidence=dbRows(file,'SELECT source_key,witness_kind,witnessed_at,source_ref FROM watchlist_listing_evidence ORDER BY source_key');
 const plannedSeed=plan.watchlist.seed.map(s=>({source_key:s.key,witness_kind:s.witnessKind,witnessed_at:s.witnessedAt,source_ref:s.sourceRef}));
 assert.deepEqual(evidence,plannedSeed);
 console.log('I numeric-version/malformed-retained-time I7 parity ok');
}

// ---------- F: digest/replay, CLI, dormancy, scale ----------
{
 const docs=await richDocuments();
 const first=await planPersonalBaseline(await bundle(docs));
 const shuffled=structuredClone(docs);
 shuffled.records.reverse();shuffled.claims.reverse();
 const replay=await planPersonalBaseline(await bundle(shuffled));
 assert.equal(replay.digest,first.digest);
 assert.equal(JSON.stringify(replay),JSON.stringify(first));
 // a changed frozen fact changes the plan digest
 const changed=structuredClone(docs);
 changed.records.find(r=>r.factKey==='lb-ccc').record.rating.value=2;
 const changedPlan=await planPersonalBaseline(await bundle(changed));
 assert.notEqual(changedPlan.digest,first.digest);

 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-baseline-'));
 const file=path.join(dir,'bundle.json');
 const frozen=await bundle(await richDocuments());
 fs.writeFileSync(file,JSON.stringify(frozen));
 const before=fs.readFileSync(file,'utf8');
 const cli=spawnSync(process.execPath,['scripts/personal-baseline-dry-run.mjs',file],{encoding:'utf8'});
 assert.equal(cli.status,0,cli.stderr);
 assert.equal(JSON.parse(cli.stdout).digest,first.digest);
 assert.equal(fs.readFileSync(file,'utf8'),before); // the tool wrote nothing
 const badFile=path.join(dir,'bad.json');
 const bad=structuredClone(frozen);bad.documents.records[0].record.rating.value=1;
 fs.writeFileSync(badFile,JSON.stringify(bad));
 const badCli=spawnSync(process.execPath,['scripts/personal-baseline-dry-run.mjs',badFile],{encoding:'utf8'});
 assert.equal(badCli.status,1);assert.equal(JSON.parse(badCli.stderr).error,'manifest_digest_mismatch');
 fs.rmSync(dir,{recursive:true,force:true});

 // dormancy: the Worker bundle and build wiring hold none of this module; the module itself has no live surface
 const built=spawnSync(process.execPath,['build.mjs'],{encoding:'utf8'});assert.equal(built.status,0,built.stderr);
 const workerBundle=fs.readFileSync('dist/server/index.js','utf8');
 for(const name of ['personal-baseline','planPersonalBaseline','PersonalBaselineError','personal_listing_evidence'])assert.ok(!workerBundle.includes(name),'bundle clean of '+name);
 for(const file2 of ['build.mjs','scripts/bundle-scope.mjs','src/worker.js'])assert.ok(!fs.readFileSync(file2,'utf8').includes('personal-baseline'),file2);
 const moduleText=fs.readFileSync('src/personal-baseline.js','utf8');
 for(const forbidden of ['.prepare(','database(','fetch(','BUCKET','process.env'])assert.ok(!moduleText.includes(forbidden),'module has no '+forbidden);

 // scale smoke: measured here, asserted only for completeness of the accounting identity
 const many=[];const manyClaims=[];
 for(let i=0;i<2000;i++){
  many.push({factKey:'lb-v'+i,record:{links:{letterboxd:'v'+i,tmdb:null},rating:await obs('lb-v'+i,'rating',2,T(2),'owner')}});
  manyClaims.push(claim('film:v'+i,'letterboxd','v'+i));
 }
 const started=Date.now();
 const big=await planPersonalBaseline(await bundle({links:{},records:many,claims:manyClaims,filmsListScan:null,diaryHistory:null,conflicts:null,reassignments:null,watchlist:{pointer:null,snapshots:[],members:[],changes:[],ledger:[]}}));
 const elapsed=Date.now()-started;
 assert.equal(big.accounting.personal.input,2000);assert.equal(big.accounting.personal.attributed,2000);assert.ok(identityOf(big));
 console.log('F digest/CLI/dormancy/scale ok; 2000 records in',elapsed,'ms');
}
console.log('personal-baseline: all sections passed');
