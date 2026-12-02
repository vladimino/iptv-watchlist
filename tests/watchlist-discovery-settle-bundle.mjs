// AIR-697 / ADR 0232: settlement in the BUILT Worker. The scope binds the receipt module, and the real guarded slot assignment (not a stub) writes the showing the Watchlist film is owed.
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

execFileSync(process.execPath,['build.mjs'],{stdio:'inherit'});
const bundle=fs.readFileSync('dist/server/index.js','utf8');
const start=bundle.indexOf('const OrchestrationPolicy='),mid=bundle.indexOf('const LocalizationSources=');
const ackStart=bundle.indexOf('const WatchlistDiscoveryAck='),ackEnd=bundle.indexOf('// ADR 0232, AIR-697. A captured handoff re-arms');
assert.ok(start>0&&mid>start&&ackStart>0&&ackEnd>ackStart,'the built Worker carries the Discovery authority and the receipt scopes');
assert.match(bundle.slice(ackStart,ackEnd),/const WatchlistDiscoverySettle=/,'the settlement scope is bundled after the receipt scope');
const world=vm.createContext({console,crypto:webcrypto,TextEncoder,TextDecoder,Date,Map,Set,JSON,Math,Number,String,Array,Object,Promise});
vm.runInContext(bundle.slice(start,mid)+'\n'+bundle.slice(ackStart,ackEnd)+'\nglobalThis.DiscoveryAuthority=DiscoveryAuthority;globalThis.Ack=WatchlistDiscoveryAck;globalThis.Settle=WatchlistDiscoverySettle;\n',world);
const {DiscoveryAuthority:Authority,Ack,Settle}=world;

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air697-settle-bundle-'));
const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const file=path.join(root,'a.sqlite');
const sql=(text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);const out=r.stdout.trim();return out?JSON.parse(out):[];};
{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+names.filter(name=>name<='0059_watchlist_discovery_ack.sql').map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'),encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);}
const RUN='prog-bundle',T=new Date().toISOString(),START=Date.now()+3*3600000,MIN=60000;
sql("UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
const env={DB:d1Standin(file),BUCKET:new MemoryBucket(),discoveryLease:null};
const taken=await Authority.acquireLease(env,{programmeRunId:null,role:'epg'});
env.discoveryLease=taken.lease;
const item={key:'obs-1',title:'Film 1',normalizedTitle:'film 1',year:2000,durations:[90],shows:[{channelId:'c',channel:'Channel c',start:START,end:START+90*MIN}],seenInLatestSnapshot:true,lastAiring:START};
await Authority.ingestLedger(env,{programmeRunId:RUN,handoff:true,lease:taken.lease,items:(async function*(){yield item;})()});
sql(`INSERT INTO published_epg_generation (programme_run_id, phase, published_at, payload_sha256, created_at) VALUES ('${RUN}','published','${T}','x','${T}')`);
sql(`INSERT INTO published_epg_member (programme_run_id, kind, ordinal, film_id) VALUES ('${RUN}','programme',0,'film:tmdb_101')`);
sql(`INSERT INTO published_epg_document (programme_run_id, kind, ordinal, payload_json) VALUES ('${RUN}','programme',0,'${JSON.stringify({runId:RUN,films:[{id:'film:tmdb_101',tmdbId:'101',shows:[]}]})}')`);
sql(`UPDATE published_epg_authority SET mode='d1', cutover='open', programme_run_id='${RUN}', generation=7`);
sql(`UPDATE discovery_authority SET programme_run_id='${RUN}', published_programme_run_id='${RUN}'`);
sql(`UPDATE discovery_lease SET programme_run_id='${RUN}'`);
const decision={status:'verified',filmId:'film:tmdb_101',tmdbId:'101',canonicalIdentity:'tmdb:101',identitySource:'known_epg_alias',evidenceKey:Authority.evidenceKey(item)};
await Authority.writeDecisionDelta(env,{[item.key]:{previous:null,next:decision}});
const payload=JSON.stringify({confirmedSlots:[{channelId:'c',start:START,tmdbId:'101'}]});
sql(`UPDATE discovery_observation SET payload_json='${payload.replaceAll("'","''")}', confirmed_tmdb_id=NULL WHERE observation_key='obs-1'`);

// Canonical Film with its trusted Letterboxd claim and ready core metadata; a second Watchlist film has no identity yet.
sql(`INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('film:tmdb_101',1,'tmdb_101','Film 1','${T}'); INSERT INTO film_external_id (film_id, scheme, value, trusted, conflicting) VALUES ('film:tmdb_101','letterboxd','lb1',1,0); INSERT INTO film_metadata (film_id, schema_version, year, runtime, synopsis, poster, url, genres_json, payload_json, updated_at) VALUES ('film:tmdb_101',1,2000,100,'s','p','u','["Drama"]','{}','${T}')`);
sql("UPDATE watchlist_authority SET mode='d1', writes='open', generation=1 WHERE id=1");
sql(`INSERT INTO letterboxd_sync_mode (id, mode, target, from_mode, epoch, drain, quarantine_reason, quarantined_at, changed_at, revision, write_id) VALUES (1,'cloudflare',NULL,NULL,3,NULL,NULL,NULL,'${T}',1,'write')`);
sql(`INSERT INTO letterboxd_slot (slot_key, due_at, series, instance_id, epoch, status, phase, run_id, budget_consecutive, budget_total, cooldown_until, failure_code, quarantine_reason, ratings_outcome, ratings_at, watchlist_outcome, watchlist_at, watchlist_summary, reconciliation_outcome, started_at, closed_at, updated_at, revision, write_id) VALUES ('2026-12-02T1300','${T}',1,'i',3,'finished','done','r',0,0,NULL,NULL,NULL,'finished','${T}','committed','${T}',NULL,'done','${T}','${T}','${T}',1,'w')`);
const db=d1Standin(file);
assert.equal((await Ack.installWatermark(env,{now:Date.now(),epoch:3})).outcome,'installed');
const published=await Watchlist.publishSnapshot(db,[{id:'lb1',title:'Film 1',year:2000,url:'https://letterboxd.com/film/film-1/'},{id:'lb2',title:'Film 2',year:2001,url:'https://letterboxd.com/film/film-2/'}],{scanId:'b',observedAt:T,runId:'run-b',slotKey:'2026-12-02T1300'},{now:Date.now(),epoch:3});
assert.equal(published.ok,true,JSON.stringify(published));
const leaseId=taken.lease.id;
const recorded=await Ack.recordPendingReceipts(env,{leaseId,programmeGeneration:RUN});
assert.equal(recorded.recorded,2,JSON.stringify(recorded));
const normalize=text=>String(text).toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
const assigned=[];
const settled=await Settle.settleReadyReceipts(env,{leaseId,programmeGeneration:RUN,normalize,assign:async key=>{assigned.push(key);return Authority.assignObservationSlots(env,{observationKey:key,programmeRunId:RUN},{lease:env.discoveryLease});}});
assert.equal(settled.ok,true,JSON.stringify(settled));
assert.deepEqual(assigned,['obs-1'],'the verified candidate of the Film goes through the guarded assignment');
assert.equal(sql("SELECT COUNT(*) AS n FROM published_epg_show WHERE programme_run_id='"+RUN+"' AND film_id='film:tmdb_101'")[0].n,1,'the real slot guard wrote the showing');
const lb1=sql("SELECT state, identity, metadata_state, serving_state, breach FROM watchlist_discovery_ack WHERE lid='lb1'")[0];
assert.deepEqual(lb1,{state:'settled',identity:'film:tmdb_101',metadata_state:'ready',serving_state:'ready',breach:null});
const lb2=sql("SELECT state, reason FROM watchlist_discovery_ack WHERE lid='lb2'")[0];
assert.deepEqual(lb2,{state:'pending',reason:'identity_unresolved'},'an unresolved film is rescheduled and does not block the ready one');
console.log('watchlist discovery settle bundle ok');
