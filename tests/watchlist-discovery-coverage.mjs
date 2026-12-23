// AIR-697 / ADR 0232 decision 6: the bounded candidate lookup rides existing indexes (query-plan evidence), returns typed coverage, and reports absence only for an unreleased Film (ADR 0278).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Coverage from '../src/watchlist-discovery-coverage.js';
import * as Binding from '../src/availability-binding.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-air697-coverage-'));
const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const file=path.join(root,'a.sqlite');
const sql=text=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const out=r.stdout.trim();return out?JSON.parse(out):[];};
{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+names.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'),encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);}
const RUN='prog-cov',T=new Date().toISOString();
const normalize=value=>String(value).toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
const db=d1Standin(file);

// Query-plan evidence. The planner must SEEK discovery_observation by its primary key range and published_epg_show by its primary key prefix; a SCAN of either is a failure.
const literal=(text,params)=>{let i=0;return text.replace(/\?/g,()=>"'"+String(params[i++]).replaceAll("'","''")+"'");};
const plan=text=>{const r=sqliteSync(['-bail',file],{input:'EXPLAIN QUERY PLAN '+text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);return r.stdout;};
const rangePlan=plan(literal(Coverage.rangeSql(Coverage.RANGE_BATCH),Array.from({length:Coverage.RANGE_BATCH},(_,i)=>['title '+i+'|','title '+i+'}',RUN]).flat()));
assert.match(rangePlan,/SEARCH o USING (COVERING )?INDEX (discovery_observation_residence \(residence=\? AND observation_key>\? AND observation_key<\?\)|sqlite_autoindex_discovery_observation_1 \(source_key=\? AND observation_key>\? AND observation_key<\?\))/,rangePlan);
assert.doesNotMatch(rangePlan,/SCAN o/,rangePlan);
assert.match(rangePlan,/SEARCH d USING INDEX sqlite_autoindex_discovery_decision_1 \(observation_key=\?\)/,'the decision of each candidate is a primary key seek');
assert.match(plan(literal(Coverage.legacyHeldSql(2),[RUN,'film:tmdb_1','tmdb_1'])),/SEARCH h USING (COVERING )?INDEX sqlite_autoindex_published_epg_show_1 \(programme_run_id=\? AND film_id=\?\)/);
assert.match(plan(literal(Coverage.HELD_CANONICAL_SQL,[RUN,'film:tmdb_1'])),/SEARCH h USING (COVERING )?INDEX published_epg_show_by_film/);
assert.doesNotMatch(plan(literal(Coverage.HELD_CANONICAL_SQL,[RUN,'film:tmdb_1'])),/SCAN h|SCAN published_epg_show/);

const film=(n,title)=>sql(`INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('film:tmdb_${n}',1,'tmdb_${n}','${title}','${T}')`);
film(1,'Film 1');
sql(`INSERT INTO film_metadata (film_id, schema_version, year, runtime, synopsis, poster, url, genres_json, payload_json, updated_at) VALUES ('film:tmdb_1',1,2000,100,'s','p','u','["Drama"]','{}','${T}')`);
sql(`INSERT INTO film_alias (film_id, kind, value) VALUES ('film:tmdb_1','title','Film One')`);
const observe=(key,{year=2000,status=null,film=null,retry=null}={})=>sql(`INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, seen_in_latest, payload_json) VALUES ('active','${key}','active','${RUN}','${key.split('|')[0]}','${key}',${year===null?'NULL':year},1,'{}')`)&&(status?sql(`INSERT INTO discovery_decision (observation_key, programme_run_id, generation, status, media_kind, film_id, tmdb_id, retry_at, decision_hash, payload_json) VALUES ('${key}','${RUN}',1,'${status}',${film?"'movie'":'NULL'},${film?`'${film}'`:'NULL'},${film?"'1'":'NULL'},${retry?`'${retry}'`:'NULL'},'h','{}')`):null);
const look=(extra={})=>Coverage.lookupCoverage(db,{filmId:'film:tmdb_1',programmeGeneration:RUN,normalize,...extra});

// Nothing found: complete, no candidate, no showing. This Film has no TMDB claim, so there is no TMDB or Wikidata title to wait for (ADR 0279).
const empty=await look();
assert.deepEqual(empty,{complete:true,keys:[],unresolved:0,held:false,heldUnverified:false,plan:null,validitySql:null,nextDueMs:null,unreleased:false,absentProven:true});
// ADR 0278: a year later than the current Madrid year, or no year, is proven absent; the current year is not. The year turns at Madrid midnight, not at UTC midnight.
for(const [year,now,expected] of [['2027','2026-12-23T00:00:00.000Z',true],['NULL','2026-12-23T00:00:00.000Z',true],['2026','2026-12-23T00:00:00.000Z',false],['2027','2026-12-31T22:59:59.000Z',true],['2027','2026-12-31T23:00:00.000Z',false]]){
 sql(`UPDATE film_metadata SET year=${year} WHERE film_id='film:tmdb_1'`);
 const got=await look({now:Date.parse(now)});
 assert.deepEqual([got.unreleased,got.absentProven],[expected,true],year+' at '+now);
}
sql(`UPDATE film_metadata SET year=2000 WHERE film_id='film:tmdb_1'`);
// Title ranges: every year of a title, every alias; a longer title that merely starts with the same letters is NOT matched.
observe('film 1|2000',{status:'verified',film:'film:tmdb_1'});
observe('film 1|',{year:null});
observe('film one|1999',{year:1999});
observe('film one|2000');
observe('film 10|2000',{status:'verified',film:'film:tmdb_1'});
observe('film 11|',{year:null});
const found=await look();
assert.deepEqual(found.keys,['film 1|2000'],'the verified observation of this Film is a candidate; "film 10" is another title and is not matched');
assert.equal(found.unresolved,3,'an unverified observation with no year, one of the same year, and one a year away stay unresolved; the resolver admits that exact-title window');
assert.equal(found.complete,true);
assert.equal(found.absentProven,true,'the lookup is complete; the settler still keeps the receipt open for the three unresolved candidates');
// Verified for another Film: not ours.
observe('film one|2001',{year:2001});
sql(`INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('film:tmdb_2',1,'tmdb_2','Other','${T}'); INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, seen_in_latest, payload_json) VALUES ('active','film 1|2000b','active','${RUN}','film 1','x',2000,1,'{}'); INSERT INTO discovery_decision (observation_key, programme_run_id, generation, status, media_kind, film_id, tmdb_id, decision_hash, payload_json) VALUES ('film 1|2000b','${RUN}',1,'verified','movie','film:tmdb_2','2','h','{}')`);
const other=await look();
assert.equal(other.unresolved,4,'a verified decision for another Film is excluded; the adjacent year stays unresolved');
observe('film one|1998',{year:1998});
assert.equal((await look()).unresolved,4,'a known year more than one away is another film and is not a candidate');
assert.deepEqual(other.keys,['film 1|2000']);
// Cooldown: an unresolved candidate with a future retry time carries the earliest one as the durable due time.
const future=new Date(Date.now()+3600000).toISOString(),sooner=new Date(Date.now()+1800000).toISOString();
observe('film one|',{year:null,status:'needs_verification',retry:future});
observe('film 1|1999x',{year:2000,status:'needs_verification',retry:sooner});
sql("UPDATE discovery_observation SET normalized_title='film 1' WHERE observation_key='film 1|1999x'");
const cooled=await look();
assert.equal(cooled.nextDueMs,Date.parse(sooner),'the earliest retry time of an unresolved candidate');
// Already assigned showings are read from the authoritative D1 rows (primary key prefix).
assert.equal((await look()).held,false);
sql(`INSERT INTO published_epg_show (programme_run_id, film_id, channel_id, start_ms, basis, match_reason) VALUES ('${RUN}','film:tmdb_1','c',1,'epg',NULL)`);
assert.equal((await look()).held,true,'a showing the generation already holds is positive evidence');
sql(`DELETE FROM published_epg_show WHERE film_id='film:tmdb_1'`);
// Another generation's observations and an inactive residence are not candidates.
sql("UPDATE discovery_observation SET programme_run_id='other' WHERE observation_key='film 1|2000'");
assert.deepEqual((await look()).keys,[],'an observation of another generation is not a candidate');
sql(`UPDATE discovery_observation SET programme_run_id='${RUN}' WHERE observation_key='film 1|2000'`);
// More titles than the cap is a typed incomplete coverage, never a shortened list.
sql(`INSERT INTO film_alias (film_id, kind, value) VALUES ${Array.from({length:Coverage.TITLES_MAX+5},(_,i)=>`('film:tmdb_1','title','Alias ${i}')`).join(',')}`);
const capped=await look();
assert.equal(capped.complete,false);
assert.equal(capped.reason,'titles_cap');
// More than one statement batch of titles is still complete (all titles are looked up).
sql(`DELETE FROM film_alias WHERE value LIKE 'Alias %'`);
const batchCount=Coverage.RANGE_BATCH*2+3;
sql(`INSERT INTO film_alias (film_id, kind, value) VALUES ${Array.from({length:batchCount},(_,i)=>`('film:tmdb_1','title','Batch ${i}')`).join(',')}`);
const beforeBatch=await look();
const lastTitle=normalize('Batch '+(batchCount-1));
sql("INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, seen_in_latest, payload_json) VALUES ('active','"+lastTitle+"|2000','active','"+RUN+"','"+lastTitle+"','x',2000,1,'{}')");
const batched=await look();
assert.equal(batched.complete,true);
assert.equal(batched.unresolved,beforeBatch.unresolved+1,'a title in the last batch is found');
assert.equal(Coverage.RANGE_BATCH,5,'one range statement stays inside the D1 compound SELECT limit');
await assert.rejects(d1Standin(file,{compoundSelect:5}).prepare(Coverage.rangeSql(6)).bind(...Array.from({length:6},()=>['a|','a}',RUN]).flat()).all(),/compound SELECT|too many terms/i);
// A provider that enforces the 5-term limit still returns every title of a 6-title and a 30-title Film. A truncated first batch would miss the last title.
const limited=d1Standin(file,{compoundSelect:5});
for(const count of [6,30]){
 const id='film:tmdb_limit_'+count;
 sql(`INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('${id}',1,'tmdb_limit_${count}','Limit ${count}','${T}')`);
 sql(`INSERT INTO film_metadata (film_id, schema_version, year, runtime, synopsis, poster, url, genres_json, payload_json, updated_at) VALUES ('${id}',1,2000,100,'s','p','u','["Drama"]','{}','${T}')`);
 if(count>1)sql(`INSERT INTO film_alias (film_id, kind, value) VALUES ${Array.from({length:count-1},(_,i)=>`('${id}','title','Limit ${count} ${i}')`).join(',')}`);
 for(let i=0;i<count;i++){
  const title=normalize(i===0?'Limit '+count:'Limit '+count+' '+(i-1));
  sql(`INSERT INTO discovery_observation (source_key, observation_key, residence, programme_run_id, normalized_title, title, year, seen_in_latest, payload_json) VALUES ('active','${title}|2000','active','${RUN}','${title}','x',2000,1,'{}')`);
 }
 const covered=await Coverage.lookupCoverage(limited,{filmId:id,programmeGeneration:RUN,normalize});
 assert.equal(covered.complete,true,count+' titles stay complete under the provider limit');
 assert.equal(covered.unresolved,count,'no title of the '+count+'-title Film is dropped');
}
// Identity of a held showing. The typed path counts only a canonical attachment whose typed references are still this Film's claims. A storage-key coincidence and a NULL attachment are not proof.
sql(`INSERT INTO film_external_id (film_id, scheme, value, trusted, conflicting) VALUES ('film:tmdb_1','tmdb','1',1,0),('film:tmdb_1','letterboxd','lb1',1,0)`);
sql(`INSERT INTO canonical_revision (kind, id, revision, updated_at) VALUES ('film','film:tmdb_1',1,'${T}')`);
sql("UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1; UPDATE film_person_baseline SET state='verified' WHERE id=1; UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1; UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
const typedDb={prepare:sqlText=>db.prepare(sqlText),batch:statements=>db.batch(statements),AVAILABILITY_SOURCE_REFS:'on'};
const typedLook=()=>Coverage.lookupCoverage(typedDb,{filmId:'film:tmdb_1',programmeGeneration:RUN,normalize,binding:Binding});
sql(`INSERT INTO published_epg_show (programme_run_id, film_id, channel_id, start_ms, basis, match_reason, source_lid, source_tmdb, canonical_film_id) VALUES ('${RUN}','mem1','c',2,'discovery','film 1|2000','lb1','1','film:tmdb_1')`);
const attached=await typedLook();
assert.equal(attached.held,true,'a canonical attachment the binder still authorizes is the assigned side');
assert.equal(typeof attached.plan,'string');
sql(`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('ret-cov','film:tmdb_1','retire','lb1','1','9','{}','{"by":"owner","at":"${T}","source":"t"}','owner_request','{}','${T}')`);
{const got=await typedLook();assert.equal(got.held,false,'an active retirement leaves the stored attachment unauthorized');assert.equal(got.heldUnverified,true,'a held row the binder does not prove is unknown');}
sql(`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,supersedes_seq,payload_json,recorded_at) VALUES ('restore-cov','film:tmdb_1','restore','lb1','1','9','{}','{"by":"owner","at":"${T}","source":"t"}','owner_request',(SELECT seq FROM tmdb_retirement_decision WHERE request_id='ret-cov'),'{}','${T}')`);
sql(`UPDATE published_epg_show SET canonical_film_id=NULL WHERE film_id='mem1'`);
assert.equal((await typedLook()).held,false,'a NULL attachment is late binding, not positive proof');
sql(`UPDATE published_epg_show SET film_id='film:tmdb_1', canonical_film_id=NULL, source_lid=NULL, source_tmdb=NULL WHERE channel_id='c' AND start_ms=2`);
assert.equal((await typedLook()).held,false,'a storage key that equals the canonical id is not canonical proof');
sql(`UPDATE published_epg_show SET film_id='mem1', source_lid='lb1', source_tmdb='999', canonical_film_id='film:tmdb_1' WHERE channel_id='c' AND start_ms=2`);
assert.equal((await typedLook()).held,false,'a conflicting typed reference is not positive proof');
sql(`DELETE FROM published_epg_show WHERE start_ms=2`);
assert.equal((await look()).held,false);
sql(`INSERT INTO published_epg_show (programme_run_id, film_id, channel_id, start_ms, basis, match_reason) VALUES ('${RUN}','tmdb_1','c',3,'discovery',NULL)`);
assert.equal((await look()).held,true,'the legacy bridge accepts an authorized tmdb storage key');
sql(`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('ret-legacy','film:tmdb_1','retire','lb1','1','8','{}','{"by":"owner","at":"${T}","source":"t"}','owner_request','{}','${T}')`);
assert.equal((await look()).held,false,'the legacy bridge does not treat a retired tmdb alias as a current showing');
sql(`DELETE FROM published_epg_show WHERE film_id='tmdb_1'`);
const stopped=await Coverage.lookupCoverage(db,{filmId:'film:tmdb_1',programmeGeneration:RUN,normalize,shouldStop:()=>true});
assert.deepEqual(stopped,{complete:false,reason:'stopped'});
// Shape and read errors are typed and never a settlement input.
assert.deepEqual(await Coverage.lookupCoverage(db,{filmId:'',programmeGeneration:RUN,normalize}),{complete:false,reason:'shape'});
const failing={prepare:sqlText=>{if(/FROM discovery_observation/.test(sqlText)&&!/FROM discovery_observation\S* LIMIT 1/.test(sqlText))throw new Error('d1 read failed');return db.prepare(sqlText);}};
assert.deepEqual(await Coverage.lookupCoverage(failing,{filmId:'film:tmdb_1',programmeGeneration:RUN,normalize}),{complete:false,reason:'unavailable'});
// ADR 0279: a released Film with a TMDB claim proves absence only once BOTH title rows are fetched; a reopened row that already carries a version counts, another source's row does not.
{
 const id='film:tmdb_900';
 sql(`INSERT INTO film (id, contract_version, canonical_identity, original_title, updated_at) VALUES ('${id}',1,'tmdb_900','Anchored','${T}'); INSERT INTO film_metadata (film_id, schema_version, year, runtime, synopsis, poster, url, genres_json, payload_json, updated_at) VALUES ('${id}',1,2000,100,'s','p','u','["Drama"]','{}','${T}'); INSERT INTO film_external_id (film_id, scheme, value, trusted, conflicting) VALUES ('${id}','tmdb','900',1,0)`);
 const anchored=async()=>(await look({filmId:id})).absentProven;
 const title=(source,status,version=null)=>sql(`INSERT OR REPLACE INTO catalog_enrichment_state (film_id, part, source, slot, status, cohort, held, refresh_epoch, plan_epoch, failures, transport_streak, due_since, source_version, updated_at) VALUES ('${id}','localization','${source}',0,'${status}','live',0,0,0,0,0,'${T}',${version?`'${version}'`:'NULL'},'${T}')`);
 assert.equal(await anchored(),false,'no title row yet');
 title('tmdb','complete','v1');title('letterboxd','not_applicable');assert.equal(await anchored(),false,'Wikidata is not fetched');
 for(const status of ['due','deferred_repair','needs_attention']){title('wikidata',status);assert.equal(await anchored(),false,status);}
 title('wikidata','complete_with_gaps');assert.equal(await anchored(),true);
 title('wikidata','due','v0');assert.equal(await anchored(),true,'a refresh of an already fetched title');
}
console.log('watchlist discovery coverage ok');
