// AIR-815 D7: ADR 0244 end-to-end SLA clock from Sync close (`letterboxd_slot.closed_at`) through C1 drain
// to ADR 0232 settlement. Real numbered migration chain (0076 receipts included). Synthetic ids only.
// Schema version is not the handoff capability. No production write.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Watchlist from '../src/watchlist-d1.js';
import * as Ack from '../src/watchlist-discovery-ack.js';
import * as Settle from '../src/watchlist-discovery-settle.js';
import * as Serving from '../src/watchlist-discovery-serving.js';
import * as Drain from '../src/catalog-enrichment-drain.js';
import {nextClass,universalPriorityClass} from '../src/catalog-enrichment-plan.js';
import {usableCoreReadiness} from '../src/film-readiness.js';
import {POST_G1_CAPTURE_SQL} from './personal-g1-numbered.mjs';
import {migratedCopy} from './schema-template.mjs';
import {settleStubBinding} from './typed-refs-fixture.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air815-d7-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr||r.stdout);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr||r.stdout);return r.stdout.trim()?JSON.parse(r.stdout):[];};
const template=path.join(root,'template.sqlite');
migratedCopy(template);

assert.equal(Settle.SETTLE_CEILING_MS,600000,'ADR 0232 decision 6: ten minutes');
assert.equal(Settle.SETTLE_SLICE,5,'ADR 0232 five-film unit');
assert.deepEqual([...Drain.ADDRESSED_PARTS],['core','localization']);

const CLOSED_MS=Date.parse('2026-12-21T10:00:00.000Z');
const CLOSED=new Date(CLOSED_MS).toISOString();
const SLOT='2026-12-21T1000';
const PROG='prog-d7';
const LEASE='lease-d7';
const film=(i)=>({id:'lb'+i,title:'Film '+i,year:2000,url:'https://letterboxd.com/film/film-'+i+'/'});
const slotSql=`INSERT INTO letterboxd_slot (slot_key, due_at, series, instance_id, epoch, status, phase, run_id, budget_consecutive, budget_total, cooldown_until, failure_code, quarantine_reason, ratings_outcome, ratings_at, watchlist_outcome, watchlist_at, watchlist_summary, reconciliation_outcome, started_at, closed_at, updated_at, revision, write_id) VALUES ('${SLOT}','${CLOSED}',1,'inst',3,'finished','done','run',0,0,NULL,NULL,NULL,'finished','${CLOSED}','committed','${CLOSED}',NULL,'done','${CLOSED}','${CLOSED}','${CLOSED}',1,'write');`;
const coreRow=(id,status='complete')=>`INSERT INTO catalog_enrichment_state (film_id, part, source, slot, status, cohort, held, refresh_epoch, plan_epoch, failures, transport_streak, due_since, updated_at) VALUES ('${id}','core','tmdb',0,'${status}','live',0,0,0,0,0,'${CLOSED}','${CLOSED}');`;
const addFilm=(file,n,{ready=true,core=ready,title='Film '+n}={})=>{
 const id='film:tmdb_'+n;
 sqlite(file,`INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('${id}',1,'tmdb_${n}','${title}','${CLOSED}'); INSERT INTO film_external_id (film_id, scheme, value, trusted, conflicting) VALUES ('${id}','letterboxd','lb${n}',1,0); INSERT INTO film_external_id (film_id, scheme, value, trusted, conflicting) VALUES ('${id}','tmdb','${n}',1,0);`+(ready?` INSERT INTO film_metadata (film_id, schema_version, year, runtime, synopsis, poster, url, genres_json, payload_json, updated_at) VALUES ('${id}',1,2000,100,'s','p','u','["Drama"]','{}','${CLOSED}');`:'')+(core?coreRow(id):''));
};
const openAuthorities=file=>{
 sqlite(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
 sqlite(file,"UPDATE watchlist_authority SET mode='d1', generation=1, writes='open' WHERE id=1");
 sqlite(file,POST_G1_CAPTURE_SQL);
 sqlite(file,"UPDATE discovery_authority SET mode='d1', cutover='open', programme_run_id='"+PROG+"', published_programme_run_id='"+PROG+"' WHERE id=1");
 sqlite(file,"UPDATE discovery_lease SET lease_id='"+LEASE+"', expires_at="+(Date.now()+86400000*30)+", programme_run_id='"+PROG+"' WHERE id=1");
 sqlite(file,"INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at,discovery_replayed_at) VALUES ('"+PROG+"','published','"+CLOSED+"','"+'b'.repeat(64)+"','"+CLOSED+"','"+CLOSED+"')");
 sqlite(file,"UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='"+PROG+"' WHERE id=1");
 sqlite(file,slotSql);
 sqlite(file,"INSERT INTO letterboxd_sync_mode (id, mode, target, from_mode, epoch, drain, quarantine_reason, quarantined_at, changed_at, revision, write_id) VALUES (1,'cloudflare',NULL,NULL,3,NULL,NULL,NULL,'"+CLOSED+"',1,'write');");
 sqlite(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${CLOSED}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;UPDATE catalog_enrichment_control SET universal_enabled=1,generation=generation+1,revision=revision+1;`);
};
const recordAll=async db=>{
 let cursor=null,last,total=0;
 for(let pass=0;pass<40;pass++){
  // Frozen CLOSED clock: wall Date.now() after the fixture slot stamps due_at later than settle's injected clock.
  last=await Ack.recordPendingReceipts(db,{leaseId:LEASE,programmeGeneration:PROG,binding:settleStubBinding,afterVersion:cursor?.version??null,afterKind:cursor?.kind??'',afterLid:cursor?.lid??'',clock:()=>CLOSED_MS});
  total+=last.recorded||0;
  cursor=last.resumeAfter||null;
  if(!last.ok||last.recorded||!last.resumeAfter)break;
 }
 return {...last,recorded:total};
};
const stateOf=(file,lid)=>rows(file,"SELECT state, reason, identity, metadata_state, serving_state, breach, revision, due_at FROM watchlist_discovery_ack WHERE lid='"+lid+"' ORDER BY watchlist_version DESC")[0];
const positive=file=>async(key,filmId)=>{sqlite(file,"INSERT OR IGNORE INTO published_epg_show (programme_run_id, film_id, channel_id, start_ms, basis, match_reason, source_tmdb, canonical_film_id) VALUES ('"+PROG+"','"+filmId+"','c',1,'discovery','"+key+"','"+filmId.replace(/^.*tmdb_/,'')+"','"+filmId+"')");return {outcomes:{assigned:1},skipped:[],reason:null};};
const withCoverage=(keys,extra={})=>async()=>({complete:true,keys,...extra});
let n=0;
async function world({capture=true}={}){
 const file=path.join(root,'w-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 openAuthorities(file);
 const db=d1Standin(file);
 if(capture)assert.equal((await Ack.installWatermark(db,{now:CLOSED_MS,epoch:3})).outcome,'installed');
 return {file,db};
}

// ---- A. Handoff capability is capture + watermark, not schema_contract.version ----
{
 const schema=rows(template,'SELECT version FROM schema_contract WHERE id=1')[0].version;
 assert.ok(schema>=76,'numbered chain includes 0076');
 const objects=rows(template,"SELECT name FROM sqlite_master WHERE name IN ('watchlist_discovery_wake','watchlist_discovery_watermark','watchlist_discovery_ack') ORDER BY name").map(r=>r.name);
 assert.deepEqual(objects,['watchlist_discovery_ack','watchlist_discovery_wake','watchlist_discovery_watermark']);
 assert.equal(rows(template,"SELECT mode FROM watchlist_discovery_wake WHERE id=1")[0].mode,'off','0076 inserts wake off');
 assert.equal(rows(template,'SELECT COUNT(*) AS n FROM watchlist_discovery_watermark')[0].n,0,'applying 0076 does not install the watermark');
 const {file,db}=await world({capture:false});
 sqlite(file,'UPDATE schema_contract SET version=version'); // a live version pin is not the capability
 const unwired=await Settle.settleReadyReceipts(db,{leaseId:LEASE,programmeGeneration:PROG,binding:settleStubBinding,assign:async()=>({outcomes:{},skipped:[],reason:null}),clock:()=>CLOSED_MS+1000});
 assert.equal(unwired.ok,true,JSON.stringify(unwired));
 assert.equal(unwired.outcome,'off','wake off: settler is inert even on the current schema version');
 const on=await Ack.installWatermark(db,{now:CLOSED_MS,epoch:3});
 assert.equal(on.outcome,'installed');
 assert.equal(rows(file,"SELECT mode FROM watchlist_discovery_wake")[0].mode,'capture');
}

// ---- B. Three Film cases, clock from letterboxd_slot.closed_at, settle inside ten minutes ----
{
 const {file,db}=await world();
 addFilm(file,1); // existing already-enriched
 addFilm(file,2,{ready:false,core:false}); // existing un-enriched
 sqlite(file,coreRow('film:tmdb_2','due'));
 const published=await Watchlist.publishSnapshot(db,[film(1),film(2),film(3)],{scanId:'three',observedAt:CLOSED,runId:'run-three',slotKey:SLOT},{now:CLOSED_MS,epoch:3});
 assert.equal(published.ok,true,JSON.stringify(published));
 assert.equal(published.outcome,'committed');
 assert.equal((await recordAll(db)).recorded,3);
 const first=await Settle.settleReadyReceipts(db,{leaseId:LEASE,programmeGeneration:PROG,binding:settleStubBinding,assign:positive(file),candidatesFor:withCoverage(['obs-1']),clock:()=>CLOSED_MS+30_000});
 assert.equal(first.ok,true,JSON.stringify(first));
 assert.equal(stateOf(file,'lb1').state,'settled','existing enriched settles from stored core without a further C1 fetch');
 assert.equal(stateOf(file,'lb1').serving_state,'ready');
 assert.equal(stateOf(file,'lb1').breach,null);
 assert.equal(stateOf(file,'lb2').state,'pending');
 assert.equal(stateOf(file,'lb2').reason,'metadata_pending');
 assert.equal(stateOf(file,'lb3').reason,'identity_unresolved');
 const addressed=await Drain.addressedFilms(db,{now:CLOSED,occurrences:{state:'present',ordered:[{filmId:'film:tmdb_2',dueAt:CLOSED},{filmId:'film:tmdb_1',dueAt:CLOSED}]}});
 assert.deepEqual(addressed.map(item=>item.filmId),['film:tmdb_2'],'O-2a addresses only the un-enriched occurrence');
 assert.equal(addressed[0].addressed,true);
 // C1 drain outcome of the existing un-enriched Film, and admission+core of the new Film, both still inside the ceiling.
 sqlite(file,"UPDATE catalog_enrichment_state SET status='complete' WHERE film_id='film:tmdb_2' AND part='core'");
 sqlite(file,`INSERT INTO film_metadata (film_id, schema_version, year, runtime, synopsis, poster, url, genres_json, payload_json, updated_at) VALUES ('film:tmdb_2',1,2000,100,'s','p','u','["Drama"]','{}','${CLOSED}');`);
 addFilm(file,3);
 const second=await Settle.settleReadyReceipts(db,{leaseId:LEASE,programmeGeneration:PROG,binding:settleStubBinding,assign:positive(file),candidatesFor:withCoverage(['obs-1']),clock:()=>CLOSED_MS+120_000,limit:25});
 assert.equal(second.ok,true,JSON.stringify(second));
 assert.equal(stateOf(file,'lb2').state,'settled');
 assert.equal(stateOf(file,'lb2').serving_state,'ready');
 assert.equal(stateOf(file,'lb3').state,'settled','new Film settles after identity and usable core exist');
 for(const lid of ['lb1','lb2','lb3']){
  assert.equal(stateOf(file,lid).breach,null);
  assert.ok(CLOSED_MS+120_000-CLOSED_MS<Settle.SETTLE_CEILING_MS,lid+' still inside the ceiling');
 }
 const snapshot={version:published.version,snapshotId:published.snapshotId};
 const readout=await Serving.readServingReadout(db,{memberLids:['lb1','lb2','lb3'],snapshot,programmeGeneration:PROG,now:CLOSED_MS+120_000});
 assert.equal(readout.ok,true,JSON.stringify(readout));
 assert.equal(readout.present,true);
 assert.equal(readout.films.lb1,undefined,'settled Films are not unfinished');
 assert.equal(readout.films.lb2,undefined);
 assert.equal(readout.films.lb3,undefined);
}

// ---- C. K obligations per Sync ≤ ADR 0232 five-film unit; large backlog does not raise the slice ----
{
 const {file,db}=await world();
 const members=[];
 for(let i=1;i<=12;i++){addFilm(file,i);members.push(film(i));}
 const published=await Watchlist.publishSnapshot(db,members,{scanId:'backlog',observedAt:CLOSED,runId:'run-backlog',slotKey:SLOT},{now:CLOSED_MS,epoch:3});
 assert.equal(published.ok,true,JSON.stringify(published));
 assert.equal((await recordAll(db)).recorded,12);
 const slice=await Settle.settleReadyReceipts(db,{leaseId:LEASE,programmeGeneration:PROG,binding:settleStubBinding,assign:positive(file),candidatesFor:withCoverage(['obs-1']),clock:()=>CLOSED_MS+5_000});
 assert.equal(slice.ok,true,JSON.stringify(slice));
 assert.equal(slice.settled,Settle.SETTLE_SLICE);
 assert.equal(rows(file,"SELECT COUNT(*) AS n FROM watchlist_discovery_ack WHERE state='pending'")[0].n,12-Settle.SETTLE_SLICE);
}

// ---- D. Availability-only pending is not an addressed obligation; no-fact background stays background ----
{
 const {file,db}=await world();
 addFilm(file,1);
 addFilm(file,2,{ready:false,core:false});
 sqlite(file,coreRow('film:tmdb_2','due'));
 const published=await Watchlist.publishSnapshot(db,[film(1),film(2)],{scanId:'avail',observedAt:CLOSED,runId:'run-avail',slotKey:SLOT},{now:CLOSED_MS,epoch:3});
 assert.equal(published.ok,true);
 await recordAll(db);
 await Settle.settleReadyReceipts(db,{leaseId:LEASE,programmeGeneration:PROG,binding:settleStubBinding,assign:async()=>({outcomes:{},skipped:[],reason:null}),clock:()=>CLOSED_MS+1_000});
 assert.equal(stateOf(file,'lb1').reason,'coverage_pending','availability-only waits; it is not a core obligation');
 const addressed=await Drain.addressedFilms(db,{now:CLOSED,occurrences:{state:'present',ordered:[{filmId:'film:tmdb_1',dueAt:CLOSED},{filmId:'film:tmdb_2',dueAt:CLOSED}]}});
 assert.deepEqual(addressed.map(item=>item.filmId),['film:tmdb_2']);
 assert.equal(universalPriorityClass({personal:false,available:false}),'background');
 assert.equal(universalPriorityClass({personal:null,available:false}),'live','unknown is live, never a silent background');
}

// ---- E. Typed absence is not SLA success; unknown is not absent ----
{
 assert.equal(Settle.decideSettlement({occurrence:'live',identity:{verdict:'found',filmId:'film:x'},metadata:'typed_absence',coverage:{provided:true,complete:true,absentProven:true},tally:{positive:0,resolved:0,unknown:0}}).reason,'typed_absence');
 assert.equal(usableCoreReadiness({stableAlias:true,core:{rows:[{status:'complete'}]},fields:Object.fromEntries(['year','runtime','synopsis','poster','url','genres'].map(name=>[name,{status:'absent',typedAbsence:true}]))}).state,'typed_absence');
 assert.equal(Settle.decideSettlement({occurrence:'live',identity:{verdict:'found',filmId:'film:x'},metadata:'ready',coverage:{provided:false},tally:null}).reason,'coverage_pending');
 assert.equal(Settle.decideSettlement({occurrence:'live',identity:{verdict:'found',filmId:'film:x'},metadata:'ready',coverage:{provided:true,complete:true},tally:{positive:0,resolved:0,unknown:0}}).state,'pending','empty lookup is unknown, never absence');
 assert.equal(Settle.decideSettlement({occurrence:'live',identity:{verdict:'found',filmId:'film:x'},metadata:'ready',coverage:{provided:true,complete:true,absentProven:true},tally:{positive:0,resolved:0,unknown:0}}).servingState,'absent');
}

// ---- F. Repeated adds: only the latest occurrence settles; superseded never rides the new membership ----
{
 const {file,db}=await world();
 addFilm(file,1);
 addFilm(file,7);
 const v1=await Watchlist.publishSnapshot(db,[film(1),film(7)],{scanId:'add7',observedAt:CLOSED,runId:'run-add7',slotKey:SLOT},{now:CLOSED_MS,epoch:3});
 assert.equal(v1.ok,true);
 await recordAll(db);
 const v2=await Watchlist.publishSnapshot(db,[film(1)],{scanId:'rm7',observedAt:CLOSED,runId:'run-rm7',slotKey:SLOT},{now:CLOSED_MS+1000,epoch:3});
 assert.equal(v2.ok,true);
 await recordAll(db);
 const v3=await Watchlist.publishSnapshot(db,[film(1),film(7)],{scanId:'re7',observedAt:CLOSED,runId:'run-re7',slotKey:SLOT},{now:CLOSED_MS+2000,epoch:3});
 assert.equal(v3.ok,true);
 await recordAll(db);
 await Settle.settleReadyReceipts(db,{leaseId:LEASE,programmeGeneration:PROG,binding:settleStubBinding,assign:positive(file),candidatesFor:withCoverage(['obs-1']),clock:()=>CLOSED_MS+30_000,limit:25});
 const acks=rows(file,"SELECT watchlist_version, state, reason FROM watchlist_discovery_ack WHERE lid='lb7' AND kind='added' ORDER BY watchlist_version");
 assert.equal(acks[0].state,'cancelled');
 assert.equal(acks[0].reason,'superseded');
 assert.equal(acks[acks.length-1].state,'settled');
}

// ---- G. Retry/deferred: an unresolved receipt gets a real due time and does not block a later ready one ----
{
 const {file,db}=await world();
 addFilm(file,1);
 addFilm(file,2,{ready:false,core:false});
 const published=await Watchlist.publishSnapshot(db,[film(1),film(2)],{scanId:'retry',observedAt:CLOSED,runId:'run-retry',slotKey:SLOT},{now:CLOSED_MS,epoch:3});
 assert.equal(published.ok,true);
 await recordAll(db);
 const out=await Settle.settleReadyReceipts(db,{leaseId:LEASE,programmeGeneration:PROG,binding:settleStubBinding,assign:positive(file),candidatesFor:withCoverage(['obs-1']),clock:()=>CLOSED_MS+1_000});
 assert.equal(out.ok,true);
 assert.equal(stateOf(file,'lb1').state,'settled');
 assert.equal(stateOf(file,'lb2').state,'pending');
 assert.ok(Date.parse(stateOf(file,'lb2').due_at)>CLOSED_MS+1_000,'deferred receipt carries a future due_at');
}

// ---- H. Ceiling: still pending after ten minutes is a typed breach and never success ----
{
 const {file,db}=await world();
 addFilm(file,4,{ready:false,core:false});
 const published=await Watchlist.publishSnapshot(db,[film(4)],{scanId:'ceil',observedAt:CLOSED,runId:'run-ceil',slotKey:SLOT},{now:CLOSED_MS,epoch:3});
 assert.equal(published.ok,true);
 await recordAll(db);
 const late=CLOSED_MS+Settle.SETTLE_CEILING_MS+1_000;
 const out=await Settle.settleReadyReceipts(db,{leaseId:LEASE,programmeGeneration:PROG,binding:settleStubBinding,assign:positive(file),candidatesFor:withCoverage(['obs-1']),clock:()=>late});
 assert.equal(out.ok,true);
 assert.equal(stateOf(file,'lb4').state,'pending');
 assert.equal(stateOf(file,'lb4').breach,'ceiling');
 const readout=await Serving.readServingReadout(db,{memberLids:['lb4'],snapshot:{version:published.version,snapshotId:published.snapshotId},programmeGeneration:PROG,now:late,refusalOf:async()=>'none_recorded'});
 assert.equal(readout.ok,true,JSON.stringify(readout));
 assert.equal(readout.films.lb4.state,'breach');
 assert.equal(readout.films.lb4.success,false);
 assert.equal(readout.films.lb4.breach,'ceiling');
}

// ---- I. Background fairness stays one committed background in eight ----
assert.equal(nextClass({hasLive:true,hasBackground:true,committedLive:7,committedBackground:0}),'background');
assert.equal(nextClass({hasLive:true,hasBackground:true,committedLive:7,committedBackground:1}),'live');
assert.equal(nextClass({hasLive:true,hasBackground:true,committedLive:0,committedBackground:0}),'live');
assert.equal(nextClass({hasLive:false,hasBackground:true,committedLive:0,committedBackground:0}),'background');

// ---- J. Large live backlog: O-2a addresses the later-due Watchlist obligation by film_id; FIFO window misses it ----
{
 const {file,db}=await world();
 const EARLY='2026-12-21T09:00:00.000Z';
 const LATE='2026-12-21T09:50:00.000Z';
 for(let i=101;i<=108;i++){
  addFilm(file,i,{ready:false,core:false});
  sqlite(file,coreRow('film:tmdb_'+i,'due')+`UPDATE catalog_enrichment_state SET due_since='${EARLY}' WHERE film_id='film:tmdb_${i}'; INSERT INTO watchlist_film (film_id, updated_at) VALUES ('film:tmdb_${i}','${CLOSED}');`);
 }
 addFilm(file,2,{ready:false,core:false});
 sqlite(file,coreRow('film:tmdb_2','due')+`UPDATE catalog_enrichment_state SET due_since='${LATE}' WHERE film_id='film:tmdb_2'; INSERT INTO watchlist_film (film_id, updated_at) VALUES ('film:tmdb_2','${CLOSED}');`);
 const occurrences={state:'present',complete:true,films:new Set(['film:tmdb_2']),ordered:[{filmId:'film:tmdb_2',dueAt:LATE}]};
 const picked=await Drain.dueFilms(db,{now:CLOSED,window:3,universal:true,occurrences});
 const ordinary=[...picked.live,...picked.background].map(item=>item.filmId);
 assert.ok(ordinary.length>=1&&ordinary.length<=3,'the ordinary window is a bounded part of the live backlog');
 assert.equal(ordinary.includes('film:tmdb_2'),false,'the Watchlist obligation sits behind the ordinary window');
 assert.deepEqual(picked.addressed.map(item=>item.filmId),['film:tmdb_2'],'O-2a selects the unfinished core obligation by film_id behind the backlog');
 const fifo=await Drain.dueFilms(db,{now:CLOSED,window:3,universal:true,occurrences:{state:'absent'}});
 assert.deepEqual(fifo.addressed,[],'without the occurrence summary nothing is addressed');
 assert.equal([...fifo.live,...fifo.background].some(item=>item.filmId==='film:tmdb_2'),false,'without O-2a the later-due obligation waits behind the live FIFO window');
}

// ---- K. Seeded no-fact backlog stays background and is not an O-2a addressed obligation ----
{
 const {file,db}=await world();
 // A known absence of a show is read by film.id (AIR-855), which needs the canonical Film domain to be served, as it is in production.
 for(const text of ["UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1","UPDATE film_person_baseline SET state='verified' WHERE id=1","UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1"])sqlite(file,text);
 for(let i=201;i<=206;i++){
  addFilm(file,i,{ready:false,core:false});
  sqlite(file,coreRow('film:tmdb_'+i,'due'));
 }
 const picked=await Drain.dueFilms(db,{now:CLOSED,window:10,universal:true,occurrences:{state:'present',complete:true,films:new Set(),ordered:[]}});
 assert.equal(picked.addressed.length,0,'no-fact Films are not Watchlist readiness obligations');
 assert.ok(picked.background.length>=6,'authoritative no-fact Films stay background: '+JSON.stringify(picked.background.map(item=>item.filmId)));
 assert.equal(picked.live.some(item=>String(item.filmId).startsWith('film:tmdb_20')),false,'no-fact Films are not live');
 assert.ok(picked.background.every(item=>item.personal===false&&item.available===false));
}

// ---- L. ADR 0281: a Diary Film without core is an addressed obligation of the facts alone, behind every Watchlist one ----
const seen=(file,n,at=CLOSED)=>sqlite(file,`INSERT INTO personal_viewing (film_id,viewing_key,key_basis,viewing_id,watched_date,viewings,viewings_certain,ratings_at_entry_json,rewatch,aliases_json,changes_json,first_observed_at,observed_at,page,rev,updated_at) VALUES ('film:tmdb_${n}','viewing:${n}','viewing_id','${n}','2026-12-20',1,1,'[]','false','[]','[]','${at}','${at}',1,1,'${at}');`);
const listing=ids=>({state:'present',complete:true,films:new Set(ids),ordered:ids.map(filmId=>({filmId,dueAt:CLOSED}))});
const idsOf=list=>list.map(item=>item.filmId);
{
 const {file,db}=await world();
 const later=minutes=>new Date(CLOSED_MS+minutes*60000).toISOString();
 for(const n of [301,302,304,305,306]){addFilm(file,n,{ready:false,core:false});sqlite(file,coreRow('film:tmdb_'+n,'due'));}
 addFilm(file,303); // a Diary Film with usable core
 sqlite(file,coreRow('film:tmdb_303','due').replace("'tmdb',0","'letterboxd',0"));
 for(const [n,at] of [[302,later(-600)],[303,CLOSED],[304,CLOSED],[305,CLOSED],[306,CLOSED]])seen(file,n,at);
 sqlite(file,`UPDATE catalog_enrichment_state SET status='deferred_repair' WHERE film_id='film:tmdb_304';UPDATE catalog_enrichment_state SET retry_at='${later(5)}' WHERE film_id='film:tmdb_305';UPDATE catalog_enrichment_state SET retry_at='${later(60)}' WHERE film_id='film:tmdb_306';`);
 for(const occurrences of [{state:'absent'},{state:'unknown'},null])assert.deepEqual(idsOf(await Drain.addressedFilms(db,{now:CLOSED,occurrences})),['film:tmdb_302'],'derived from the viewings: not the ready, repairing, backed-off or never-watched Film');
 const both=await Drain.addressedFilms(db,{now:CLOSED,occurrences:listing(['film:tmdb_301'])});
 assert.deepEqual(idsOf(both),['film:tmdb_301','film:tmdb_302'],'Watchlist stands first although the Diary observation is older');
 assert.equal(both[1].diary,true);
 assert.deepEqual(idsOf(await Drain.addressedFilms(db,{now:CLOSED,occurrences:listing(['film:tmdb_301']),limit:1})),['film:tmdb_301'],'the Diary never takes a Watchlist place');
 assert.deepEqual(idsOf(await Drain.outstandingWatchlistCore(db,{now:CLOSED,occurrences:{state:'absent'}})),['film:tmdb_305','film:tmdb_302'],'Person waits for a near Diary retry, never for a long backoff');
}
{
 const {file,db}=await world();
 const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
 for(const text of ["UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1","UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1","INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+CLOSED+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+CLOSED+"')"])sqlite(file,text);
 for(let n=311;n<=316;n++){addFilm(file,n,{ready:false,core:false});sqlite(file,coreRow('film:tmdb_'+n,'due')+`UPDATE catalog_enrichment_state SET due_since='2026-12-01T00:00:00.000Z' WHERE film_id='film:tmdb_${n}';`);}
 addFilm(file,320,{ready:false,core:false});
 sqlite(file,coreRow('film:tmdb_320','due'));
 seen(file,320);
 const asked=[];
 const res=(status,body='')=>({status,ok:status<300,headers:{get:()=>null},text:async()=>body,body:null});
 const fetchImpl=async url=>{
  url=String(url);
  if(url.startsWith('https://api.themoviedb.org/')){const id=Number(/movie\/(\d+)/.exec(url)[1]);asked.push(id);return res(200,JSON.stringify({id,release_date:'1999-03-30',runtime:100,overview:'s',poster_path:'/p.jpg',genres:[{id:18,name:'G'}],credits:{cast:[],crew:[]},translations:{translations:[]},images:{posters:[]}}));}
  if(url.startsWith('https://query.wikidata.org/'))return res(200,JSON.stringify({results:{bindings:[]}}));
  return res(503); // Letterboxd is down: the Watchlist first-core rule fills from TMDB at once
 };
 const out=await Drain.drain(db,{runId:'diary-first',clock:()=>CLOSED,tools:{parseFilm:()=>{throw new Error('no page on 503');}},fetchImpl,maxFilms:1});
 assert.ok(out.counts.addressed>=1,JSON.stringify(out));
 assert.equal(asked[0],320,'the Diary Film is fetched before six Films due twenty days earlier');
 assert.equal(rows(file,"SELECT film_id FROM film_metadata WHERE film_id='film:tmdb_320'").length,1,'core is written without the 72 h Letterboxd wait');
}

// ---- M. ADR 0281 bounds: freshness, newest first, a bounded window and tail, the backoff ladder, the ADR 0280 rest share ----
const ago=minutes=>new Date(CLOSED_MS-minutes*60000).toISOString();
const lacking=(file,n)=>{addFilm(file,n,{ready:false,core:false});sqlite(file,coreRow('film:tmdb_'+n,'due'));};
const absent={state:'absent'};
const res=(status,body='')=>({status,ok:status<300,headers:{get:()=>null},text:async()=>body,body:null});
const movie=id=>res(200,JSON.stringify({id,release_date:'1999-03-30',runtime:100,overview:'s',poster_path:'/p.jpg',genres:[{id:18,name:'G'}],credits:{cast:[],crew:[]},translations:{translations:[]},images:{posters:[]}}));
const noPage={parseFilm:()=>{throw new Error('no page on 503');}};
const canonicalOpen=file=>{
 const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
 for(const text of ["UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1","UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1","INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+CLOSED+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+CLOSED+"')"])sqlite(file,text);
};
{ // old history never queues; a bulk of 35 is addressed ten at a time, newest first; only the newest stored viewings are read
 const {file,db}=await world();
 for(let n=401;n<=435;n++){lacking(file,n);seen(file,n,ago(500-(n-400)));}
 for(const n of [440,441]){lacking(file,n);seen(file,n,ago(25*60));}
 const got=idsOf(await Drain.addressedFilms(db,{now:CLOSED,occurrences:absent}));
 assert.deepEqual(got,[...Array(Drain.DIARY_WINDOW)].map((_,i)=>'film:tmdb_'+(435-i)),'newest first, a bounded window, nothing older than a day');
 for(let i=0;i<Drain.DIARY_TAIL;i++)sqlite(file,`INSERT INTO personal_viewing (film_id,viewing_key,key_basis,viewing_id,watched_date,viewings,viewings_certain,ratings_at_entry_json,rewatch,aliases_json,changes_json,first_observed_at,observed_at,page,rev,updated_at) VALUES ('film:tmdb_440','viewing:h${i}','viewing_id','${9000+i}','2020-01-01',1,1,'[]','false','[]','[]','${ago(30*24*60)}','${CLOSED}',1,1,'${CLOSED}');`);
 assert.deepEqual(idsOf(await Drain.addressedFilms(db,{now:CLOSED,occurrences:absent})),[],'the read is the bounded tail of the table, whatever the history holds');
}
{ // a viewing older than a day alone queues nothing
 const {file,db}=await world();
 lacking(file,442);seen(file,442,ago(25*60));
 assert.deepEqual(await Drain.addressedFilms(db,{now:CLOSED,occurrences:absent}),[]);
 assert.deepEqual(await Drain.outstandingWatchlistCore(db,{now:CLOSED,occurrences:absent}),[]);
}
{ // a step that throws defers through `deferFilm`: after the fast attempts the obligation ends
 const {file,db}=await world();
 lacking(file,443);seen(file,443);
 sqlite(file,"UPDATE catalog_enrichment_state SET transport_streak="+(Drain.DIARY_FAST_ATTEMPTS-1)+" WHERE film_id='film:tmdb_443'");
 assert.equal((await Drain.addressedFilms(db,{now:CLOSED,occurrences:absent})).length,1);
 sqlite(file,"UPDATE catalog_enrichment_state SET transport_streak="+Drain.DIARY_FAST_ATTEMPTS+" WHERE film_id='film:tmdb_443'");
 assert.deepEqual(await Drain.addressedFilms(db,{now:CLOSED,occurrences:absent}),[],'ordinary work after the fast attempts');
}
{ // a persistent TMDB 500 (with Letterboxd down) and a persistent throw: a few immediate attempts, then the ordinary ladder, released as outstanding
 for(const [label,failing] of [['500',async()=>res(500)],['throw',async()=>{throw new Error('boom');}]]){
  const {file,db}=await world();
  canonicalOpen(file);
  lacking(file,450);seen(file,450);
  let asked=0,nowMs=CLOSED_MS;
  const fetchImpl=async url=>{url=String(url);if(url.startsWith('https://api.themoviedb.org/')){asked++;return failing();}if(url.startsWith('https://query.wikidata.org/'))return res(200,JSON.stringify({results:{bindings:[]}}));return res(503);};
  for(let i=0;i<8;i++){await Drain.drain(db,{runId:'diary-'+label+'-'+i,clock:()=>new Date(nowMs).toISOString(),tools:noPage,fetchImpl});nowMs+=2*60000;}
  const row=rows(file,"SELECT retry_at,transport_streak FROM catalog_enrichment_state WHERE film_id='film:tmdb_450' AND part='core'")[0];
  assert.ok(asked<=Drain.DIARY_FAST_ATTEMPTS+2,label+': no hot loop over eight ticks, asked '+asked);
  assert.ok(Date.parse(row.retry_at)-nowMs>Drain.DIARY_OUTSTANDING_MS,label+': the ordinary backoff ladder '+JSON.stringify(row));
  // LB fails once (its credits row no longer asks it again), so its retry is 15 min out: released while that is further than the 10 min Diary window
 assert.deepEqual(idsOf(await Drain.outstandingWatchlistCore(db,{now:new Date(CLOSED_MS+2*60000).toISOString(),occurrences:absent})),[],label+': no longer outstanding');
 }
}
{ // ADR 0280 share: other live work is served while many Diary obligations wait
 const {file,db}=await world();
 canonicalOpen(file);
 for(let n=461;n<=472;n++){lacking(file,n);seen(file,n);}
 addFilm(file,480);
 sqlite(file,coreRow('film:tmdb_480','due').replace("'core','tmdb'","'localization','tmdb'")+`INSERT INTO watchlist_film (film_id, updated_at) VALUES ('film:tmdb_480','${CLOSED}');`);
 const asked=[];
 const fetchImpl=async url=>{url=String(url);if(url.startsWith('https://api.themoviedb.org/')){const id=Number(/movie\/(\d+)/.exec(url)[1]);asked.push(id);return movie(id);}if(url.startsWith('https://query.wikidata.org/'))return res(200,JSON.stringify({results:{bindings:[]}}));return res(503);};
 await Drain.drain(db,{runId:'diary-share',clock:()=>CLOSED,tools:noPage,fetchImpl});
 const at=asked.indexOf(480);
 assert.ok(at>=0&&asked.slice(at+1).some(id=>id>=461&&id<=472),'the other work runs before the Diary batch is finished: '+asked.join(','));
 assert.ok(at<=8,'within about one unit in eight: '+asked.join(','));
}

// ---- N. AIR-1036: a Letterboxd page that fails for itself backs off the whole core; TMDB is not asked every tick and Person is released ----
for(const [label,page] of [['404',()=>res(404)],['unreadable page',()=>res(200,'<html></html>')]]){
 const {file,db}=await world();
 canonicalOpen(file);
 lacking(file,490);seen(file,490);
 sqlite(file,coreRow('film:tmdb_490','due').replace("'tmdb',0","'letterboxd',0"));
 let tmdb=0,letterboxd=0,nowMs=CLOSED_MS;
 const fetchImpl=async url=>{url=String(url);if(url.startsWith('https://api.themoviedb.org/')){tmdb++;return movie(490);}if(url.startsWith('https://query.wikidata.org/'))return res(200,JSON.stringify({results:{bindings:[]}}));letterboxd++;return page();};
 const tick=async i=>{await Drain.drain(db,{runId:'page-'+i+'-'+label.slice(0,3),clock:()=>new Date(nowMs).toISOString(),tools:{parseFilm:()=>{throw new Error('unreadable');}},fetchImpl});nowMs+=2*60000;};
 for(let i=0;i<7;i++)await tick(i);
 assert.ok(tmdb<=2,label+': TMDB waits with the backed-off page, asked '+tmdb);
 // LB fails once (its credits row no longer asks it again), so its retry is 15 min out: released while that is further than the 10 min Diary window
 assert.deepEqual(idsOf(await Drain.outstandingWatchlistCore(db,{now:new Date(CLOSED_MS+2*60000).toISOString(),occurrences:absent})),[],label+': no longer outstanding');
 const before={tmdb,letterboxd};
 nowMs+=40*60000;
 await tick('later');
 assert.ok(letterboxd>before.letterboxd&&tmdb>before.tmdb,label+': at the retry time both sources are asked together again');
}

{ // the park moves `retry_at` only: what the TMDB step stored stays, and a TMDB row backing off for itself is not asked because Letterboxd is
 const body=extra=>res(200,JSON.stringify({id:491,release_date:'1999-03-30',runtime:100,overview:'s',poster_path:'/p.jpg',original_title:'Original',genres:[{id:18,name:'G'}],credits:{cast:[],crew:[]},translations:{translations:[]},images:{posters:[]},...extra}));
 const run=async(label,{tmdbAnswer,page,ticks})=>{
  const {file,db}=await world();
  canonicalOpen(file);
  lacking(file,491);seen(file,491);
  sqlite(file,coreRow('film:tmdb_491','due').replace("'tmdb',0","'letterboxd',0"));
  let tmdb=0,nowMs=CLOSED_MS;
  const fetchImpl=async url=>{url=String(url);if(url.startsWith('https://api.themoviedb.org/')){tmdb++;return tmdbAnswer();}if(url.startsWith('https://query.wikidata.org/'))return res(200,JSON.stringify({results:{bindings:[]}}));return page();};
  for(let i=0;i<ticks;i++){await Drain.drain(db,{runId:label+i,clock:()=>new Date(nowMs).toISOString(),tools:noPage,fetchImpl});nowMs+=2*60000;}
  return {tmdb,row:rows(file,"SELECT source_version,failures,failure_class,retry_at,json_extract(film_json,'$.coverage.anchorDigest') AS digest FROM catalog_enrichment_state WHERE film_id='film:tmdb_491' AND part='core' AND source='tmdb'")[0]};
 };
 const settled=await run('park-kept',{tmdbAnswer:()=>body(),page:()=>res(404),ticks:1});
 assert.ok(settled.row.source_version&&settled.row.digest,'the stored version and coverage survive the park '+JSON.stringify(settled.row));
 assert.ok(settled.row.retry_at,'and the row is parked');
 const incomplete=await run('park-repair',{tmdbAnswer:()=>body({genres:undefined}),page:()=>res(404),ticks:1});
 // the due TMDB credits row is its own request after the core-only step (it no longer waits for Letterboxd), so the TMDB core counter may already stand at 2
 assert.ok(incomplete.row.failures>=1,'the TMDB repair counter survives '+JSON.stringify(incomplete.row));
 assert.equal(incomplete.row.failure_class,'repairable');
 const own=await run('own-backoff',{tmdbAnswer:()=>res(404),page:()=>res(503),ticks:5});
 // once for the core-only step and once for the credits row, which no longer waits for Letterboxd; never again with the Letterboxd retries
 assert.ok(own.tmdb<=2,'a TMDB row backing off for its own 404 is not asked with every Letterboxd retry '+own.tmdb);
}

console.log('catalog-enrichment D7 SLA: numbered-chain handoff, three Film cases inside 10 min, K≤5, live backlog O-2a, no-fact background, typed absence, unknown≠absent, ceiling breach, fairness, Diary precedence behind Watchlist, failing Letterboxd page backs off the core');
