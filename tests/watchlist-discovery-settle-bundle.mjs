// AIR-697 / ADR 0232: settlement in the BUILT Worker. The scope binds the receipt module, and the real guarded slot assignment (not a stub) writes the showing the Watchlist film is owed.
import {holdNames,holdRead} from './on-hold-chain.mjs';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {MemoryBucket} from './memory-bucket.mjs';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Watchlist from '../src/watchlist-d1.js';
import {workerBundle} from './worker-bundle.mjs';
import {addRefColumns,seedBindableFilm} from './typed-refs-fixture.mjs';
import * as RealBinding from '../src/availability-binding.js';
globalThis.availabilityBindingApi=()=>RealBinding;

const WB=workerBundle();
const bundle=fs.readFileSync(WB.index,'utf8');
const start=bundle.indexOf('const OrchestrationPolicy='),mid=bundle.indexOf('const LocalizationSources=');
const ackStart=bundle.indexOf('const WatchlistDiscoveryAck='),ackEnd=bundle.indexOf('// ADR 0232, AIR-697. A captured handoff re-arms');
assert.ok(start>0&&mid>start&&ackStart>0&&ackEnd>ackStart,'the built Worker carries the Discovery authority and the receipt scopes');
assert.match(bundle.slice(ackStart,ackEnd),/const WatchlistDiscoverySettle=/,'the settlement scope is bundled after the receipt scope');
const readyStart=bundle.indexOf('const FilmReadiness='),readyEnd=bundle.indexOf('\n})();',readyStart)+'\n})();'.length;
assert.ok(readyStart>0&&readyEnd>readyStart,'the built Worker scopes the usable-core derivation');
const world=vm.createContext({console,crypto:webcrypto,TextEncoder,TextDecoder,Date,Map,Set,JSON,Math,Number,String,Array,Object,Promise});
world.AvailabilityBinding=RealBinding;
vm.runInContext(bundle.slice(start,mid)+'\n'+bundle.slice(readyStart,readyEnd)+'\n'+bundle.slice(ackStart,ackEnd)+'\nglobalThis.DiscoveryAuthority=DiscoveryAuthority;globalThis.Ack=WatchlistDiscoveryAck;globalThis.Settle=WatchlistDiscoverySettle;globalThis.Coverage=WatchlistDiscoveryCoverage;\n',world);
const {DiscoveryAuthority:Authority,Ack,Settle,Coverage}=world;
const normalize=text=>String(text).toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air697-settle-bundle-'));
const names=holdNames();
const file=path.join(root,'a.sqlite');
const sql=(text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);const out=r.stdout.trim();return out?JSON.parse(out):[];};
{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+names.filter(name=>name<='0059_watchlist_discovery_ack.sql').map(name=>holdRead(name)).join('\n'),encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);}
addRefColumns(file);
const RUN='prog-bundle',T=new Date().toISOString(),START=Date.now()+3*3600000,MIN=60000;
sql("UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),discoveryLease:null};
const taken=await Authority.acquireLease(env,{programmeRunId:null,role:'epg'});
env.discoveryLease=taken.lease;
const item={key:'film 1|2000',title:'Film 1',normalizedTitle:'film 1',year:2000,durations:[90],shows:[{channelId:'c',channel:'Channel c',start:START,end:START+90*MIN}],seenInLatestSnapshot:true,lastAiring:START};
const item2={key:'film 102|2000',title:'Film 102',normalizedTitle:'film 102',year:2000,durations:[90],shows:[{channelId:'d',channel:'Channel d',start:START+4*3600000,end:START+4*3600000+90*MIN}],seenInLatestSnapshot:true,lastAiring:START};
await Authority.ingestLedger(env,{programmeRunId:RUN,handoff:true,lease:taken.lease,items:(async function*(){yield item;yield item2;})()});
sql(`INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${RUN}','published','${T}','x','${T}')`);
sql(`INSERT INTO published_epg_member (programme_run_id, kind, ordinal, film_id) VALUES ('${RUN}','programme',0,'film:tmdb_101')`);
sql(`INSERT INTO published_epg_document (programme_run_id, kind, ordinal, payload_json) VALUES ('${RUN}','programme',0,'${JSON.stringify({runId:RUN,films:[{id:'film:tmdb_101',tmdbId:'101',shows:[]}]})}')`);
sql(`UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${RUN}', generation=7`);
sql(`UPDATE discovery_authority SET programme_run_id='${RUN}', published_programme_run_id='${RUN}'`);
sql(`UPDATE discovery_lease SET programme_run_id='${RUN}'`);
const decision={status:'verified',filmId:'film:tmdb_101',tmdbId:'101',canonicalIdentity:'tmdb:101',identitySource:'known_epg_alias',evidenceKey:Authority.evidenceKey(item)};
await Authority.writeDecisionDelta(env,{[item.key]:{previous:null,next:decision}});
const payload=JSON.stringify({confirmedSlots:[{channelId:'c',start:START,tmdbId:'101'}]});
sql(`UPDATE discovery_observation SET payload_json='${payload.replaceAll("'","''")}', confirmed_tmdb_id=NULL WHERE observation_key='film 1|2000'`);

// Canonical Film with its trusted Letterboxd claim and ready core metadata; a second Watchlist film has no identity yet.
sql(`INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('film:tmdb_101',1,'tmdb_101','Film 1','${T}'); INSERT INTO film_external_id (film_id, scheme, value, trusted, conflicting) VALUES ('film:tmdb_101','letterboxd','lb1',1,0); INSERT INTO film_metadata (film_id, schema_version, year, runtime, synopsis, poster, url, genres_json, payload_json, updated_at) VALUES ('film:tmdb_101',1,2000,100,'s','p','u','["Drama"]','{}','${T}'); INSERT INTO catalog_enrichment_state (film_id, part, source, slot, status, cohort, held, refresh_epoch, plan_epoch, failures, transport_streak, due_since, updated_at) VALUES ('film:tmdb_101','core','tmdb',0,'complete','live',0,0,0,0,0,'${T}','${T}')`);
seedBindableFilm(file,'film:tmdb_101','101');
sql("UPDATE watchlist_authority SET mode='d1', writes='open', generation=1 WHERE id=1");
sql(`INSERT INTO letterboxd_sync_mode (id, mode, target, from_mode, epoch, drain, quarantine_reason, quarantined_at, changed_at, revision, write_id) VALUES (1,'cloudflare',NULL,NULL,3,NULL,NULL,NULL,'${T}',1,'write')`);
sql(`INSERT INTO letterboxd_slot (slot_key, due_at, series, instance_id, epoch, status, phase, run_id, budget_consecutive, budget_total, cooldown_until, failure_code, quarantine_reason, ratings_outcome, ratings_at, watchlist_outcome, watchlist_at, watchlist_summary, reconciliation_outcome, started_at, closed_at, updated_at, revision, write_id) VALUES ('2026-12-02T1300','${T}',1,'i',3,'finished','done','r',0,0,NULL,NULL,NULL,'finished','${T}','committed','${T}',NULL,'done','${T}','${T}','${T}',1,'w')`);
const db=d1Standin(file);
assert.equal((await Ack.installWatermark(env,{now:Date.now(),epoch:3})).outcome,'installed');
for(const n of [102,103])sql(`INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('film:tmdb_${n}',1,'tmdb_${n}','Film ${n}','${T}'); INSERT INTO film_external_id (film_id, scheme, value, trusted, conflicting) VALUES ('film:tmdb_${n}','letterboxd','lb${n}',1,0); INSERT INTO film_metadata (film_id, schema_version, year, runtime, synopsis, poster, url, genres_json, payload_json, updated_at) VALUES ('film:tmdb_${n}',1,2000,100,'s','p','u','["Drama"]','{}','${T}'); INSERT INTO catalog_enrichment_state (film_id, part, source, slot, status, cohort, held, refresh_epoch, plan_epoch, failures, transport_streak, due_since, updated_at) VALUES ('film:tmdb_${n}','core','tmdb',0,'complete','live',0,0,0,0,0,'${T}','${T}')`);
// obs-2: a verified decision for a Film the generation has neither published nor admitted, so the real guard answers film_absent.
{await Authority.writeDecisionDelta(env,{[item2.key]:{previous:null,next:{status:'verified',filmId:'film:tmdb_102',tmdbId:'102',canonicalIdentity:'tmdb:102',identitySource:'known_epg_alias',evidenceKey:Authority.evidenceKey(item2)}}});sql(`UPDATE discovery_observation SET payload_json='${JSON.stringify({confirmedSlots:[{channelId:'d',start:item2.shows[0].start,tmdbId:'102'}]})}' WHERE observation_key='film 102|2000'`);}
const published=await Watchlist.publishSnapshot(db,[{id:'lb1',title:'Film 1',year:2000,url:'https://letterboxd.com/film/film-1/'},{id:'lb102',title:'Film 102',year:2000,url:'https://letterboxd.com/film/film-102/'},{id:'lb103',title:'Film 103',year:2000,url:'https://letterboxd.com/film/film-103/'}],{scanId:'b',observedAt:T,runId:'run-b',slotKey:'2026-12-02T1300'},{now:Date.now(),epoch:3});
assert.equal(published.ok,true,JSON.stringify(published));
const leaseId=taken.lease.id;
sql(`UPDATE discovery_lease SET lease_id='${leaseId}', programme_run_id='${RUN}', expires_at=${Date.now()+86400000} WHERE id=1`);
const recorded=await Ack.recordPendingReceipts(env,{leaseId,programmeGeneration:RUN});
assert.equal(recorded.recorded,3,JSON.stringify(recorded));
const calls=[];
const assign=(key,filmId)=>{calls.push([key,filmId]);return Authority.assignObservationSlots(env,{observationKey:key,programmeRunId:RUN,expectedFilmId:filmId},{lease:{...env.discoveryLease,id:leaseId}});};
const settled=await Settle.settleReadyReceipts(env,{leaseId,programmeGeneration:RUN,binding:RealBinding,assign,candidatesFor:async filmId=>filmId==='film:tmdb_103'?{complete:true,keys:['film 1|2000'],unresolved:0}:Coverage.lookupCoverage(env,{filmId,programmeGeneration:RUN,normalize,binding:RealBinding})});
assert.equal(settled.ok,true,JSON.stringify(settled));
const row=lid=>sql("SELECT state, reason, identity, metadata_state, serving_state FROM watchlist_discovery_ack WHERE lid='"+lid+"'")[0];
// The ready Film settles through the REAL guard, which wrote its showing.
assert.deepEqual(row('lb1'),{state:'settled',reason:null,identity:'film:tmdb_101',metadata_state:'ready',serving_state:'ready'});
assert.equal(sql("SELECT COUNT(*) AS n FROM published_epg_show WHERE programme_run_id='"+RUN+"' AND film_id='film:tmdb_101'")[0].n,1,'the real slot guard wrote the showing');
// The real guard answers film_absent for a Film the generation neither published nor admitted: that is unknown, never availability and never absence.
const guard=await assign('film 102|2000','film:tmdb_102');
assert.equal(guard.reason,'film_absent','the real guard reports film_absent');
assert.deepEqual(row('lb102'),{state:'pending',reason:'showings_unknown',identity:'film:tmdb_102',metadata_state:'ready',serving_state:'unknown'});
assert.equal(sql("SELECT COUNT(*) AS n FROM published_epg_show WHERE film_id='film:tmdb_102'")[0].n,0);
// A candidate selected for Film 103 whose decision names Film 101 assigns nothing for 103 (the guard is bound to the selected Film); the positive count of another Film never settles 103.
assert.equal(row('lb103').state,'pending');
assert.equal(row('lb103').reason,'showings_unknown');
assert.equal(sql("SELECT COUNT(*) AS n FROM published_epg_show WHERE film_id='film:tmdb_103'")[0].n,0);
assert.equal(sql("SELECT COUNT(*) AS n FROM published_epg_show WHERE film_id='film:tmdb_101'")[0].n,1,'no second assignment for the other Film');
console.log('watchlist discovery settle bundle ok');
