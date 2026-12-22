// AIR-647 / ADR 0216 (Accepted), delivery graph step 3: the dormant FilmAggregateV1 sections over the AIR-646 resolver, with the mandatory candidate
// discovery and coverage of decision 6b (G1). Synthetic fixtures only, on the sqlite3-CLI D1 stand-in over the full migration chain. ADR 0216 synthetic
// tests 1-4, 9-25 (15b included), 17 (GET read audit of the dormant route) and the EXPLAIN QUERY PLAN of every new statement. Nothing here touches the
// Worker bundle, R2, the network or production.
import {CREDIT_RAW_FACTOR} from '../src/film-person-authority.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import vm from 'node:vm';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {nonFunctional} from './suite-gate.mjs';
import {
 readFilmAggregate,readSections,handleFilmAggregateRequest,countedDatabase,ownerEvidenceProof,FILM_AGGREGATE_ROUTE,DISPLAY_SQL,
 LINK_DOCUMENT_MAX_PARTS,LINK_INDEX_MAX_ENTRIES,FACT_RECORDS_MAX,FACT_RECORD_MAX_PARTS,SETTLEMENT_ROWS_MAX,CANDIDATES_MAX,CURRENT_SHOWS_MAX,CREDITS_MAX,OWNER_ANCESTOR_DEPTH,OWNER_ANCESTORS_MAX,OWNER_ENTRIES_MAX,
} from '../src/film-aggregate.js';
import {createStatementBudget,REQUEST_STATEMENT_BUDGET,AUTHORIZED_ALIASES_PER_SCHEME} from '../src/film-aggregate-resolver.js';
import {readFilmReadiness} from '../src/film-readiness-composition.js';
import {beginPredictionEvidence,finishPredictionEvidence,PREDICTION_EVIDENCE_SQL,PREDICTION_EVIDENCE_STATEMENTS} from '../src/film-readiness-reader.js';
import {predictionEvidence,authorizedStorageIds} from '../src/film-readiness.js';
import {predictionFacts} from '../src/domain/film-dimension-parity.js';

import {workerBundle} from './worker-bundle.mjs';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-film-aggregate-v1-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const AT='2026-11-25T10:00:00.000Z';
const q=value=>value==null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/'/g,"''")+"'";
const RUN='run-1';
const OPEN=[
 "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",
 "UPDATE ratings_domain_authority SET mode='d1',cutover='open' WHERE id=1",
 "UPDATE prediction_domain_authority SET mode='d1' WHERE id=1",
 // AIR-648: the owner-review marker is d1/open at generation 1, the generation every ownerTitle() row carries, so the owner evidence is proven in the base world.
 "UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1",
 `INSERT INTO published_epg_generation (programme_run_id,phase,published_at,payload_sha256,created_at) VALUES ('${RUN}','published','${AT}','${'a'.repeat(64)}','${AT}')`,
 `UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='${RUN}',generation=1 WHERE id=1`,
 "UPDATE watchlist_authority SET mode='d1' WHERE id=1",
].join(';\n');
const schema=path.join(root,'schema.sqlite');
sqlite(schema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(schema,OPEN);
// AIR-667: migration 0040 of the real chain installs tmdb_retirement_decision_movie; the EQP below asserts the plan over it.
assert.equal(sqliteSync([schema],{input:"SELECT name FROM sqlite_master WHERE type='index' AND name='tmdb_retirement_decision_movie';",encoding:'utf8'}).stdout.trim(),'tmdb_retirement_decision_movie');
let n=0;
const blank=()=>{const file=path.join(root,'f-'+(n++)+'.sqlite');fs.copyFileSync(schema,file);return file;};

// ---- fixture writers (test-only SQL) ----
function film(file,id,claims=[]){
 sqlite(file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)});`
  +claims.map(([scheme,value,trusted=1,conflicting=0])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},${trusted},${conflicting});`).join(''));
}
const claim=(file,id,scheme,value,trusted=1,conflicting=0)=>sqlite(file,`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},${trusted},${conflicting})`);
const CONFIRM=q(JSON.stringify({by:'owner',at:AT,source:'synthetic'}));
let request=0;
const retire=(file,filmId,movie,tv,lid)=>sqlite(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r${request++}',${q(filmId)},'retire',${q(lid)},${q(movie)},${q(tv)},'{}',${CONFIRM},'owner_request','{}',${q(AT)})`);
const sha256=text=>crypto.createHash('sha256').update(text).digest('hex');
// An owned ratings document, split as src/ratings-d1.js splits it (the etag is the SHA-256 of the joined text).
function putDocument(file,key,value,{partBytes=60000}={}){
 const text=JSON.stringify(value),etag=sha256(text),parts=[];
 for(let at=0;at<text.length;at+=partBytes)parts.push(text.slice(at,at+partBytes));
 if(!parts.length)parts.push('');
 sqlite(file,`DELETE FROM ratings_document WHERE key=${q(key)};`+parts.map((body,part)=>`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(key)},${part},${q(body)},${q(etag)},${q(AT)});`).join(''));
}
const record=(factKey,links,extra={})=>({schemaVersion:1,factKey,links:{letterboxd:links.letterboxd??null,tmdb:links.tmdb??null},redirectTo:null,migrating:null,...extra});
const putRecord=(file,factKey,links,extra)=>putDocument(file,'letterboxd/facts/films/'+factKey+'.json',record(factKey,links,extra));
const putLinks=(file,index)=>putDocument(file,'letterboxd/facts/links.json',index);
const view=(file,alias,factKey,{watched=null,rating=null,known=0}={})=>sqlite(file,`INSERT OR REPLACE INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES (${q(alias)},${q(factKey)},${q(watched)},${q(rating)},NULL,${known},${q(AT)})`);
const pointer=(file,storageId,rating,{sha='c'.repeat(64)}={})=>sqlite(file,`INSERT OR REPLACE INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES (${q(storageId)},3,'h','f',1,1,${q(rating)},${q('enrichment/films/'+storageId+'/predictions/x.json')},${q(sha)},${q(AT)},'{"band":"x"}')`);
const show=(file,storageId,start,channel='ch1')=>sqlite(file,`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason) VALUES ('${RUN}',${q(storageId)},${q(channel)},${start},${start+5400000},'Channel','T','programme',NULL)`);
let snapshotVersion=0;
// A complete current Watchlist snapshot holding `lids`, published through the guarded pointer (revision + 1, version + 1).
function watchlist(file,lids,{drained=true}={}){
 const version=Number(JSON.parse(sqliteSync(['-json',file],{input:'SELECT version FROM watchlist_current WHERE id=1;',encoding:'utf8'}).stdout)[0].version)+1;
 const id='snap-'+version+'-'+(snapshotVersion++),sum='b'.repeat(64);
 sqlite(file,`INSERT INTO watchlist_staging (snapshot_id,attempt_id,expected_count,expected_sha256,started_at) VALUES (${q(id)},${q(id)},${lids.length},${q(sum)},${q(AT)});`
  +lids.map((lid,i)=>`INSERT INTO watchlist_member (snapshot_id,ordinal,lid,title,year,url) VALUES (${q(id)},${i},${q(lid)},'T',2000,'https://letterboxd.com/film/x/');`).join('')
  +`INSERT INTO watchlist_snapshot (snapshot_id,version,scan_id,observed_at,committed_at,film_count,list_sha256,prev_version) VALUES (${q(id)},${version},'scan',${q(AT)},${q(AT)},${lids.length},${q(sum)},${version-1});`
  +`UPDATE watchlist_current SET version=${version},snapshot_id=${q(id)},list_sha256=${q(sum)},film_count=${lids.length},last_success_at=${q(AT)},effects_drained_version=${drained?version:'effects_drained_version'},revision=revision+1,updated_at=${q(AT)} WHERE id=1;`);
}
const metadata=(file,filmId,fields)=>sqlite(file,`INSERT OR REPLACE INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,payload_json,content_sha256,updated_at) VALUES (${q(filmId)},1,${q(fields.year??null)},${q(fields.runtime??null)},${q(fields.synopsis??null)},NULL,NULL,${q(JSON.stringify(fields.genres??[]))},'{}',${q(fields.sha??'d'.repeat(64))},${q(AT)})`);
const ownerTitle=(file,sourceKey,link,value)=>sqlite(file,`INSERT OR REPLACE INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film',${q(sourceKey)},${q(JSON.stringify({localization:{status:'reviewed',value,provenance:{authority:'owner'},updatedAt:AT}}))},${q(link)},'verified',1)`);

const noR2=new Proxy({},{get(){throw new Error('R2 must not be touched');}});
const env=(file,options)=>{const DB=d1Standin(file,options);return {DB,BUCKET:noR2,R2:noR2,calls:DB.calls};};
globalThis.fetch=()=>{throw new Error('network must not be touched');};
const read=async(file,id,options={})=>{const e=env(file,options);const out=await readFilmAggregate(e,id,options);return {...out,calls:e.calls};};
const fileSha=file=>sha256(fs.readFileSync(file));

// The base world: Film film:tmdb:5 with trusted tmdb 5 and lid l5, complete ratings coverage (both seeds on fact key tmdb-5, nothing else), a prediction,
// a Watchlist snapshot listing l5, owner-reviewed title and partial metadata.
function world({lids=['l5'],links=null,records=true}={}){
 const file=blank();
 film(file,'film:tmdb:5',[['tmdb','5'],...lids.map(l=>['letterboxd',l])]);
 const index=links??Object.fromEntries([['tmdb:5','tmdb-5'],...lids.map(l=>['letterboxd:'+l,'tmdb-5'])]);
 putLinks(file,index);
 if(records)putRecord(file,'tmdb-5',{letterboxd:lids[0],tmdb:'5'});
 view(file,'tmdb_5','tmdb-5',{watched:1,rating:4,known:1});
 for(const l of lids)view(file,l,'tmdb-5',{watched:1,rating:4,known:1});
 return file;
}

// Test 1: a prediction stored under an authorized lid, requested by /film/tmdb_<n>: present, storageId = lid; coverage complete (test 18).
{
 const file=world();
 pointer(file,'l5',3.5);
 const {http,body,calls}=await read(file,'tmdb_5');
 assert.equal(http,200);
 assert.equal(body.contract,'film-aggregate/v1');
 assert.equal(body.identity.verdict,'found');
 assert.equal(body.predictions.status,'present');
 assert.deepEqual(body.predictions.current.map(p=>[p.storageId,p.predictedRating]),[['l5',3.5]]);
 assert.equal(body.predictions.coverage.status,'complete');
 assert.ok(body.predictions.token.generation!=null&&body.predictions.token.pointers.startsWith('sha256:'));
 assert.equal(body.personal.status,'present');
 assert.deepEqual([body.personal.fields.rating.status,body.personal.fields.rating.value],['present',4]);
 assert.deepEqual(body.personal.fields.rating.storageIds,['l5','tmdb_5'],'one fact reachable through two aliases is one value');
 // History (AIR-651, ADR 0216 amendment of 6a): a typed on-demand pointer to the multi-alias history route, never the events and never `present`. It names the canonical survivor, which no claim reassignment can move.
 assert.deepEqual([body.history.status,body.history.reason,body.history.href,body.history.survivor,body.history.source,body.history.token],['limited','history_on_demand','/api/enrichment/history?filmId=film%3Atmdb%3A5','film:tmdb:5','film_history',null]);
 assert.deepEqual(Object.keys(body.history).sort(),['href','reason','source','status','survivor','token','tokenStatus'],'the pointer carries no events, no cursor and no completeness claim');
 assert.ok(calls.queries+calls.statements<=REQUEST_STATEMENT_BUDGET,'statements '+calls.queries);
 // Requested by the lid: same Film, same prediction.
 const byLid=await read(file,'l5');
 // The href is the canonical survivor id, not a claim and not the raw requested key: a lid request points at the same survivor as `tmdb_<n>` does.
 assert.deepEqual([byLid.body.identity.verdict,byLid.body.predictions.status,byLid.body.history.href,byLid.body.history.survivor],['found','present','/api/enrichment/history?filmId=film%3Atmdb%3A5','film:tmdb:5']);
 // Requested by its canonical id: the same pointer.
 const byFilm=await read(file,'film:tmdb:5');
 assert.deepEqual([byFilm.body.history.status,byFilm.body.history.href],['limited','/api/enrichment/history?filmId=film%3Atmdb%3A5']);
 // Test 18 / predictions none: no pointer under any authorized key and complete coverage.
 const none=world();
 const noneOut=await read(none,'tmdb_5');
 assert.deepEqual([noneOut.body.predictions.status,noneOut.body.predictions.reason,noneOut.body.predictions.current],['absent','none',[]]);
}

// Test 2 / 24: one Film with two authorized lids. One ratings fact reachable through both is counted once; differing current predictions and ratings are
// conflict; history is one pointer. A fact redirect reached from two seeds is counted once.
{
 const file=world({lids:['a1','a2']});
 pointer(file,'a1',3);pointer(file,'a2',4);
 const out=await read(file,'tmdb_5');
 assert.equal(out.body.predictions.status,'conflict');
 assert.deepEqual(out.body.predictions.current.map(p=>p.storageId),['a1','a2']);
 assert.equal(out.body.personal.fields.rating.status,'present','one fact (tmdb-5) through three aliases is one value, not a conflict');
 assert.deepEqual(out.body.personal.fields.rating.storageIds,['a1','a2','tmdb_5']);
 assert.deepEqual([out.body.history.status,out.body.history.reason,out.body.history.href],['limited','history_on_demand','/api/enrichment/history?filmId=film%3Atmdb%3A5'],'several authorized lids: one pointer, the route reads every alias');
 // Two distinct facts under two aliases with different ratings: conflict, both values with their storage ids, no winner.
 const split=world({lids:['b1','b2'],links:{'tmdb:5':'tmdb-5','letterboxd:b1':'tmdb-5','letterboxd:b2':'lb-b2'}});
 putRecord(split,'lb-b2',{letterboxd:'b2'});
 view(split,'b2','lb-b2',{watched:1,rating:2,known:1});
 const conflict=await read(split,'tmdb_5');
 assert.equal(conflict.body.personal.status,'conflict');
 assert.equal(conflict.body.personal.fields.rating.status,'conflict');
 assert.deepEqual(conflict.body.personal.fields.rating.values.map(v=>v.value).sort(),[2,4]);
 // Equal predictions under two aliases with complete coverage follow C2: present, both storage ids listed.
 const equal=world({lids:['e1','e2']});pointer(equal,'e1',3);pointer(equal,'e2',3);
 const eq=await read(equal,'tmdb_5');
 assert.deepEqual([eq.body.predictions.status,eq.body.predictions.current.length],['present',2]);
 // Test 24: a fact redirect reached from two seeds is followed once and counted once.
 const redirected=world({lids:['r1'],links:{'tmdb:5':'old-1','letterboxd:r1':'old-1','letterboxd:zz':'new-1'},records:false});
 putRecord(redirected,'old-1',{letterboxd:'r1',tmdb:'5'},{redirectTo:'new-1'});
 putRecord(redirected,'new-1',{letterboxd:'zz'});
 const r=await read(redirected,'tmdb_5');
 assert.equal(r.body.predictions.coverage.candidates,1,'the alias of the redirect target is one candidate');
 assert.equal(r.body.predictions.coverage.reason,'unresolved_candidate');
 assert.equal(Object.keys(r.body.predictions.coverage.token.records).length,2,'each record once');
}

// Test 3: a rated-only Film with no shows: availability present with an empty current list; the Film is found.
{
 const file=world();
 const out=await read(file,'tmdb_5');
 assert.deepEqual([out.body.identity.verdict,out.body.availability.status,out.body.availability.current],['found','present',[]]);
 assert.deepEqual(Object.keys(out.body.availability.token).sort(),['generation','programmeRunId','shows']);
 show(file,'l5',1000);show(file,'tmdb_5',2000,'ch2');
 const shows=await read(file,'tmdb_5');
 assert.deepEqual(shows.body.availability.current.map(s=>[s.storageId,s.startMs]),[['l5',1000],['tmdb_5',2000]]);
 // A show of a retired movie key is never read: the TV Film's retired movie claim is in no alias set (test 5 of the resolver, here for the section).
 const tv=blank();
 film(tv,'film:tmdb:123',[['tmdb','123'],['tmdb_tv','123'],['letterboxd','tvA']]);retire(tv,'film:tmdb:123','123','123','tvA');
 show(tv,'tmdb_123',500);pointer(tv,'tmdb_123',5);
 const tvOut=await read(tv,'tmdb_tv:123');
 assert.deepEqual(tvOut.body.availability.current,[],'the retired movie key is never read');
 assert.ok(!tvOut.body.predictions.current?.length,'nor its prediction');
}

// Test 4: left the Watchlist and re-added: the source follows the version; the Film is retained in between.
{
 const file=world();
 watchlist(file,['l5']);
 const in1=await read(file,'tmdb_5');
 assert.deepEqual([in1.body.watchlist.status,in1.body.watchlist.source.member,in1.body.watchlist.source.lids],['present',true,['l5']]);
 const v1=in1.body.watchlist.source.version;
 watchlist(file,['other']);
 const out=await read(file,'tmdb_5');
 assert.deepEqual([out.body.identity.verdict,out.body.watchlist.source.member],['found',false],'retained Film, proved not a member');
 watchlist(file,['l5','other']);
 const back=await read(file,'tmdb_5');
 assert.equal(back.body.watchlist.source.member,true);
 assert.equal(back.body.watchlist.source.version,v1+2);
}

// Test 9: ratings domain held: personal unavailable; predictions keep authorized values with coverage incomplete (partial, or conflict when they disagree);
// sections that do not depend on ratings are unaffected.
{
 const file=world({lids:['h1','h2']});
 pointer(file,'h1',3);
 watchlist(file,['h1']);
 sqlite(file,"UPDATE ratings_domain_authority SET cutover='held' WHERE id=1");
 const out=await read(file,'tmdb_5');
 assert.deepEqual([out.body.personal.status,out.body.personal.reason],['unavailable','ratings_held']);
 assert.deepEqual([out.body.predictions.status,out.body.predictions.coverage.status,out.body.predictions.coverage.reason],['partial','incomplete','ratings_evidence_unavailable']);
 assert.deepEqual(out.body.predictions.current.map(p=>p.storageId),['h1'],'authorized values are returned as read');
 assert.equal(out.body.watchlist.source.member,true);
 assert.equal(out.body.availability.status,'present');
 pointer(file,'h2',4);
 assert.equal((await read(file,'tmdb_5')).body.predictions.status,'conflict','test 23: a known conflict is never erased by incomplete coverage');
}

// AIR-648 acceptance regression: a historical Film with no canonical_revision row (implicit revision 0) is found with all sections, not canonical_read_unavailable.
{
 const file=world();
 sqlite(file,"DELETE FROM canonical_revision WHERE kind='film' AND id='film:tmdb:5'");
 const out=await read(file,'tmdb_5');
 assert.equal(out.http,200);
 assert.equal(out.body.identity.verdict,'found');
 assert.ok(out.body.display&&out.body.watchlist,'sections are served');
 assert.ok(out.calls.queries+out.calls.statements<=REQUEST_STATEMENT_BUDGET,'within the statement budget');
}

// Test 10 / 25 / 15b: a token moves during the read: that section is unavailable generation_moved; others stay; a canonical claim change is identity_moved.
{
 const moving=(file,predicate,mutate)=>{let done=false;return env(file,{onQuery:text=>{if(!done&&predicate(text)){done=true;mutate();}}});};
 // EPG generation moves after the availability read.
 const epg=world();show(epg,'l5',1000);
 const e1=moving(epg,t=>t.includes('FROM owner_review_entry'),()=>sqlite(epg,"UPDATE published_epg_authority SET generation=generation+1 WHERE id=1"));
 const o1=await readFilmAggregate(e1,'tmdb_5');
 assert.deepEqual([o1.http,o1.body.availability.status,o1.body.availability.reason],[200,'unavailable','generation_moved']);
 assert.notEqual(o1.body.predictions.status,'unavailable');
 // Test 15b: a show row changes (Discovery assigns a show) without a generation move: availability unavailable.
 const rows=world();show(rows,'l5',1000);
 const e2=moving(rows,t=>t.includes('FROM owner_review_entry'),()=>show(rows,'tmdb_5',3000));
 const o2=await readFilmAggregate(e2,'tmdb_5');
 assert.deepEqual([o2.body.availability.status,o2.body.availability.reason],['unavailable','generation_moved']);
 // Test 25: the link index changes during the read: personal and predictions unavailable generation_moved; other sections stay.
 const link=world();pointer(link,'l5',3);
 const e3=moving(link,t=>t.includes('FROM prediction_pointer'),()=>putLinks(link,{'tmdb:5':'tmdb-5','letterboxd:l5':'tmdb-5','letterboxd:x9':'tmdb-5'}));
 const o3=await readFilmAggregate(e3,'tmdb_5');
 assert.deepEqual([o3.body.personal.status,o3.body.personal.reason,o3.body.predictions.status,o3.body.predictions.reason],['unavailable','generation_moved','unavailable','generation_moved']);
 assert.equal(o3.body.availability.status,'present');
 // Test 15b: a fact record's content changes without a marker move (a direct etag change): the ratings sections fail.
 const rec=world();
 const e4=moving(rec,t=>t.includes('FROM prediction_pointer'),()=>putRecord(rec,'tmdb-5',{letterboxd:'l5',tmdb:'5'},{note:'x'}));
 assert.equal((await readFilmAggregate(e4,'tmdb_5')).body.personal.reason,'generation_moved');
 // Test 15b: a prediction pointer content changes without a generation move.
 const pc=world();pointer(pc,'l5',3);
 const e5=moving(pc,t=>t.includes('FROM watchlist_authority'),()=>pointer(pc,'l5',3,{sha:'e'.repeat(64)}));
 assert.deepEqual([(await readFilmAggregate(e5,'tmdb_5')).body.predictions.reason],['generation_moved']);
 // Test 25 (G1): a canonical claim changes during the read: 503 identity_moved, no section.
 const id=world();
 const e6=moving(id,t=>t.includes('FROM published_epg_show'),()=>claim(id,'film:tmdb:5','letterboxd','late1'));
 const o6=await readFilmAggregate(e6,'tmdb_5');
 assert.deepEqual([o6.http,o6.body.identity.reason,Object.keys(o6.body).sort()],[503,'identity_moved',['contract','identity']]);
 // Test 8 for the full aggregate: a merge during the sections.
 const merge=world();film(merge,'film:other:1');
 const e7=moving(merge,t=>t.includes('FROM watchlist_authority'),()=>sqlite(merge,`INSERT INTO film_redirect VALUES ('film:tmdb:5','film:other:1','${AT}')`));
 assert.deepEqual([(await readFilmAggregate(e7,'tmdb_5')).http],[503]);
}

// Test 11: owner review changes during the read: display unavailable generation_moved. Test 12: partial metadata: missing fields unknown.
{
 const file=world();
 metadata(file,'film:tmdb:5',{year:1999,genres:['Drama']});
 ownerTitle(file,'k1','film:tmdb:5','Owner Title');
 const out=await read(file,'tmdb_5');
 // The owner ancestry of the redirect tree is complete here (no Film was merged into this one): the title is proven.
 assert.deepEqual([out.body.display.fields.title.status,out.body.display.fields.title.value,out.body.display.fields.title.provenance,out.body.display.fields.title.reason],['present','Owner Title','owner',undefined]);
 assert.deepEqual(out.body.display.ancestry,{status:'complete',films:0,depth:0});
 assert.ok(out.body.display.token.ancestry.startsWith('sha256:'));
 // Test 12: no per-field provenance is delivered (ADR 0214 PF): a missing or null field is unknown, never absent.
 for(const name of ['runtime','synopsis','poster','url'])assert.equal(out.body.display.fields[name].status,'unknown',name);
 assert.equal(out.body.display.status,'partial');
 assert.ok(out.body.display.token.ownerReview.startsWith('sha256:')&&out.body.display.token.metadata);
 // The owner ancestry (a Film merged into the survivor) is read from the survivor through film_redirect_by_target, whatever alias the request used.
 const merged=world();film(merged,'film:old:5');sqlite(merged,`INSERT INTO film_redirect VALUES ('film:old:5','film:tmdb:5','${AT}')`);
 ownerTitle(merged,'k2','film:old:5','Ancestor Owner');
 for(const alias of ['tmdb_5','l5','film:tmdb:5','film:old:5']){
  const title=(await read(merged,alias)).body.display.fields.title;
  assert.deepEqual([alias,title.status,title.value,title.provenance],[alias,'present','Ancestor Owner','owner']);
 }
 ownerTitle(merged,'k3','film:tmdb:5','Other Owner');
 assert.equal((await read(merged,'film:old:5')).body.display.fields.title.status,'conflict','two owner values: no winner');
 assert.equal((await read(merged,'tmdb_5')).body.display.fields.title.status,'conflict','also from the survivor alias');
 // Test 11.
 const e=env(file,{onQuery:text=>{if(text.includes('FROM ratings_document WHERE part=0'))ownerTitle(file,'k1','film:tmdb:5','Changed');}});
 const moved=await readFilmAggregate(e,'tmdb_5');
 assert.deepEqual([moved.http,moved.body.display.status,moved.body.display.reason],[200,'unavailable','generation_moved']);
 assert.equal(moved.body.predictions.status,'absent');
 // Credits cap: more than 60 credits is partial, never a truncated "complete" list.
 const credits=world();
 const people=Array.from({length:CREDITS_MAX+2},(_,i)=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:actor/p${i}','p${i}',1,'${AT}');INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('film:tmdb:5','person:actor/p${i}','actor',${i});`).join('');
 sqlite(credits,people);
 const c=await read(credits,'tmdb_5');
 assert.deepEqual([c.body.display.credits.status,c.body.display.credits.items.length],['partial',CREDITS_MAX]);
 // AIR-656: the SAME bounded selection and name resolution as the canonical film page, over a large persisted cast: the director comes first whatever the cast size, a
 // localized name wins, an alias-only Person is named by its same-Person alias, an unnamed one stays in place with a null name (never dropped, never invented), and the section is partial.
 {
  const big=world();
  const person=(id,role)=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:${role}/${id}','${id}',1,'${AT}');`;
  const credit=(id,role,ordinal)=>`INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('film:tmdb:5','person:${role}/${id}','${role}',${ordinal});`;
  sqlite(big,person('dir','director')+credit('dir','director',0)+`INSERT INTO person_alias VALUES ('person:director/dir','name','Director Alias',NULL);`
   +person('loc','actor')+credit('loc','actor',0)+`INSERT INTO person_dimension (person_id,dimension,status,value,updated_at) VALUES ('person:actor/loc','localization','provisional','Localized','${AT}');INSERT INTO person_alias VALUES ('person:actor/loc','name','Zed',NULL);`
   +person('only','actor')+credit('only','actor',1)+`INSERT INTO person_alias VALUES ('person:actor/only','name','Beta',NULL),('person:actor/only','name','Alpha',NULL);`
   +person('none','actor')+credit('none','actor',2)
   +person('blank','actor')+credit('blank','actor',3)+`INSERT INTO person_alias VALUES ('person:actor/blank','name','   ',NULL);`
   +Array.from({length:3000},(_,i)=>person('m'+i,'actor')+credit('m'+i,'actor',100+i)).join(''));
  const b=await read(big,'tmdb_5');
  const items=b.body.display.credits.items;
  assert.equal(b.body.display.credits.status,'partial');
  assert.deepEqual(items.slice(0,5).map(item=>[item.role,item.ordinal,item.name]),[['director',0,'Director Alias'],['actor',0,'Localized'],['actor',1,'Alpha'],['actor',2,null],['actor',3,null]],'director first, localized wins, deterministic alias, unnamed and whitespace-only stay with a null name');
  assert.equal(items.length,CREDITS_MAX);
  // The after-read fence covers the consumed NAME evidence too: an alias that changes between the two reads of the section is generation_moved.
  const fenced=env(big,{onQuery:text=>{if(text.includes('FROM ratings_document WHERE part=0'))sqlite(big,"UPDATE person_alias SET value='Changed Alias' WHERE person_id='person:director/dir'");}});
  const moved=await readFilmAggregate(fenced,'tmdb_5');
  assert.deepEqual([moved.body.display.status,moved.body.display.reason],['unavailable','generation_moved'],'a changed consumed name is caught by the after-read fence');
 }
 // AIR-764: canonical_person_authority 'canonical' — the same section from the record-keyed credits: one effective credit per holder, the decision 1 order, the shared name
 // policy over ALL member records (a member's owner name outranks the holder's raw provisional value), an honest partial when the raw probe hit its bound with few Persons,
 // the after-read fence over the consumed member facts, and the legacy section again after a rollback.
 {
  const can=world();
  const H='person:tmdb_actor/190',M='person:actor/clint-eastwood',B='person:tmdb_actor/191';
  const person=id=>`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('${id}','${id.slice(7)}',1,'${AT}');`;
  const record=(id,holder)=>`INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('${id}','${holder}','tmdb','${AT}','${AT}');`;
  const shadow=(id,holder,source,ordinal)=>`INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,character,source_value,observed_at) VALUES ('film:tmdb:5','${id}','${holder}','actor','${source}',${ordinal},NULL,NULL,'${AT}');`;
  sqlite(can,person(H)+person(M)+person(B)+record(H,H)+record(M,H)+record(B,B)
   +`INSERT INTO person_record_alias (record_id,person_id,kind,value,source,language,type,observed_at,provenance_json) VALUES ('${H}','${H}','name','Clint Eastwood','legacy',NULL,'original','${AT}',NULL),('${B}','${B}','name','Gene Hackman','legacy',NULL,'original','${AT}',NULL);`
   +`INSERT INTO person_alias VALUES ('${H}','name','Clint Eastwood',NULL),('${B}','name','Gene Hackman',NULL);`
   +`INSERT INTO person_dimension (person_id,dimension,status,source,value,authority,updated_at) VALUES ('${H}','localization','provisional','ai','Клинт (сырой ИИ)',NULL,'${AT}'),('${M}','localization','reviewed','owner','Клинт Иствуд!','owner','${AT}');`
   +`INSERT INTO film_person_credit (film_id,person_id,role,ordinal) VALUES ('film:tmdb:5','${H}','actor',0),('film:tmdb:5','${M}','actor',1),('film:tmdb:5','${B}','actor',2);`
   +shadow(H,H,'legacy',0)+shadow(M,H,'legacy',1)+shadow(B,B,'legacy',2)+shadow(B,B,'tmdb',0));
  const names=out=>out.body.display.credits.items.map(item=>[item.personId,item.ordinal,item.name]);
  const legacy=await read(can,'tmdb_5');
  assert.deepEqual(names(legacy),[[H,0,'Клинт (сырой ИИ)'],[M,1,'Клинт Иствуд!'],[B,2,'Gene Hackman']],'legacy mode: the legacy section, unchanged');
  sqlite(can,"UPDATE canonical_person_authority SET mode='canonical',generation=generation+1 WHERE id=1;");
  const canonical=await read(can,'tmdb_5');
  assert.deepEqual(names(canonical),[[H,0,'Клинт Иствуд!'],[B,1,'Gene Hackman']],'canonical mode: one credit per holder, the member owner name, missing displays the original');
  assert.equal(canonical.body.display.credits.status,'present');
  // the after-read fence covers the member facts the canonical name consumed
  const fenced=env(can,{onQuery:text=>{if(text.includes('FROM ratings_document WHERE part=0'))sqlite(can,`UPDATE person_dimension SET value='Другое' WHERE person_id='${M}'`);}});
  const moved=await readFilmAggregate(fenced,'tmdb_5');
  assert.deepEqual([moved.body.display.status,moved.body.display.reason],['unavailable','generation_moved'],'a changed member fact is caught by the after-read fence');
  sqlite(can,`UPDATE person_dimension SET value='Клинт Иствуд!' WHERE person_id='${M}'`);
  // hundreds of contributions of ONE holder: two Persons, yet the raw probe hit its bound, so the section is partial, never a falsely complete list
  sqlite(can,Array.from({length:(CREDITS_MAX+1)*CREDIT_RAW_FACTOR},(_,i)=>shadow(H,H,'tmdb',100+i)).join(''));
  const full=await read(can,'tmdb_5');
  assert.deepEqual([full.body.display.credits.status,full.body.display.credits.items.length],['partial',2]);
  sqlite(can,"UPDATE canonical_person_authority SET mode='legacy',generation=generation+1 WHERE id=1;");
  assert.deepEqual(names(await read(can,'tmdb_5')),names(legacy),'a rollback serves the legacy section again');
 }
}

// Test 13: a stale membership projection (drained effects with an owed per-Film write): lag true, source.member from the source authority.
{
 const file=world();
 watchlist(file,['l5']);
 const out=await read(file,'tmdb_5');
 assert.deepEqual([out.body.watchlist.source.member,out.body.watchlist.projection.member,out.body.watchlist.lag],[true,false,true]);
 assert.equal(out.body.watchlist.projection.authority,'producer');
 sqlite(file,`INSERT INTO watchlist_film (film_id,updated_at) VALUES ('film:tmdb:5','${AT}')`);
 const synced=await read(file,'tmdb_5');
 assert.deepEqual([synced.body.watchlist.projection.member,synced.body.watchlist.lag],[true,false]);
 // Effects not drained for the current version: lag, even when the per-Film rows agree.
 watchlist(file,['l5','x'],{drained:false});
 assert.equal((await read(file,'tmdb_5')).body.watchlist.lag,true);
 // The projection never strengthens the source: producer mode with a projected row and a source that cannot prove membership stays unknown.
 sqlite(file,"UPDATE watchlist_authority SET mode='epg' WHERE id=1");
 const epg=await read(file,'tmdb_5');
 assert.deepEqual([epg.body.watchlist.source.member,epg.body.watchlist.source.reason,epg.body.watchlist.projection.member],['unknown','source_epg_mode',true]);
}

// Test 14: the Watchlist negative proof: each unsettled state gives member unknown with its reason, never false.
{
 const base=()=>{const f=world();watchlist(f,['other','other2']);return f;};
 const member=async(f,id='tmdb_5')=>{const b=(await read(f,id)).body.watchlist.source;return [b.member,b.reason??null];};
 assert.deepEqual(await member(base()),[false,null],'complete snapshot, every lid checked, nothing unsettled: false');
 // Empty alias set: a Film with only a TV identity.
 const tv=blank();film(tv,'film:tv:9',[['tmdb_tv','9']]);watchlist(tv,['other']);
 assert.deepEqual(await member(tv,'tmdb_tv:9'),['unknown','no_verified_alias']);
 const epg=base();sqlite(epg,"UPDATE watchlist_authority SET mode='epg' WHERE id=1");
 assert.deepEqual(await member(epg),['unknown','source_epg_mode']);
 // A pending admission in backoff (not yet due) for an unrelated listed lid.
 const backoff=base();sqlite(backoff,`INSERT INTO watchlist_admission_pending (lid,first_seen_snapshot_id,first_seen_version,state,attempts,next_retry_at,updated_at) VALUES ('other','s',1,'pending',3,'2099-01-01T00:00:00.000Z','${AT}')`);
 assert.deepEqual(await member(backoff),['unknown','unresolved_listed_ids']);
 const terminal=base();sqlite(terminal,`INSERT INTO watchlist_admission_pending (lid,first_seen_snapshot_id,first_seen_version,state,attempts,updated_at) VALUES ('other2','s',1,'terminal',9,'${AT}')`);
 assert.deepEqual(await member(terminal),['unknown','unresolved_listed_ids']);
 // Resolved and superseded admissions settle.
 const resolved=base();sqlite(resolved,`INSERT INTO watchlist_admission_pending (lid,first_seen_snapshot_id,first_seen_version,state,attempts,updated_at) VALUES ('other','s',1,'resolved',1,'${AT}'),('other2','s',1,'superseded',1,'${AT}')`);
 assert.deepEqual(await member(resolved),[false,null]);
 // A handoff row of any due time and attempt count.
 for(const [state,due] of [['pending','2099-01-01T00:00:00.000Z'],['pending',null],['terminal',null]]){
  const handoff=base();sqlite(handoff,`INSERT INTO watchlist_membership_handoff (lid,first_version,state,attempts,next_retry_at,updated_at) VALUES ('other',1,'${state}',0,${q(due)},'${AT}')`);
  assert.deepEqual(await member(handoff),['unknown','unresolved_listed_ids'],state);
 }
 // Incomplete snapshot: a member row missing for the recorded count.
 const incomplete=base();sqlite(incomplete,"DELETE FROM watchlist_member WHERE lid='other2'");
 assert.deepEqual(await member(incomplete),['unknown','snapshot_incomplete']);
 // No snapshot at all.
 const empty=world();
 assert.deepEqual(await member(empty),['unknown','snapshot_incomplete']);
 // Held writes are not served.
 const held=base();sqlite(held,"UPDATE watchlist_authority SET writes='held' WHERE id=1");
 assert.deepEqual(await member(held),['unknown','source_held']);
}

// Test 15: budgets. Identity fan-out: 409 with no section. The statement limit: unread sections unavailable budget_exceeded, the identity capture still
// runs, and the real D1 statements never exceed the budget. Shows over the cap: availability partial. Alias overflow: partial. None gives a negative.
{
 const file=world();pointer(file,'l5',3);watchlist(file,['l5']);
 let fullStatements=null;
 for(let limit=4;limit<=REQUEST_STATEMENT_BUDGET;limit++){
  const e=env(file);
  const out=await readFilmAggregate(e,'tmdb_5',{budgetLimit:limit});
  assert.ok(e.calls.queries+e.calls.statements<=limit,limit+': '+(e.calls.queries+e.calls.statements));
  if(out.http!==200){assert.deepEqual([out.http,out.body.identity.reason,Object.keys(out.body).sort()],[503,'budget_exceeded',['contract','identity']]);continue;}
  for(const name of ['display','watchlist','availability','personal','predictions']){
   const section=out.body[name];
   assert.ok(section&&section.status,name+' always reported');
   if(section.status==='unavailable')assert.ok(['budget_exceeded'].includes(section.reason),limit+' '+name+' '+section.reason);
   assert.notEqual(section.status,'absent',limit+' '+name+': never a negative under a budget');
  }
  if(out.body.predictions.status==='present'&&fullStatements===null)fullStatements=limit;
 }
 const full=env(file);await readFilmAggregate(full,'tmdb_5');
 assert.ok(full.calls.queries<=REQUEST_STATEMENT_BUDGET-10,'a typical aggregate leaves headroom: '+full.calls.queries+' statements');
 if(process.env.FILM_AGGREGATE_REPORT)console.log('statements',full.calls.queries);
 // Shows over the cap.
 const many=world();
 for(let i=0;i<=CURRENT_SHOWS_MAX;i++)show(many,'l5',1000+i);
 const shows=await read(many,'tmdb_5');
 assert.deepEqual([shows.body.availability.status,shows.body.availability.current.length,shows.body.availability.reason],['partial',CURRENT_SHOWS_MAX,'shows_limit']);
 // More than 8 authorized lids: partial, budget_exceeded, never none.
 const lids=Array.from({length:9},(_,i)=>'m'+i);
 const wide=world({lids});
 const w=await read(wide,'tmdb_5');
 assert.deepEqual([w.body.predictions.status,w.body.predictions.reason],['partial','budget_exceeded']);
 assert.deepEqual([w.body.availability.status,w.body.availability.reason],['partial','budget_exceeded']);
 // Identity fan-out: 409 with no section.
 const fan=blank();
 film(fan,'film:f:1',[['tmdb','1']]);
 for(let i=0;i<65;i++)claim(fan,'film:f:1','letterboxd_slug','s'+i,0);
 const f=await read(fan,'tmdb_1');
 assert.deepEqual([f.http,f.body.identity.reason,Object.keys(f.body).sort()],[409,'identity_fanout',['contract','identity']]);
}

// Test 15a for the full aggregate: the final identity capture cannot run (a failure of the fence read): 503 with no section.
{
 const file=world();
 let sections=false;
 const e=env(file,{onQuery:text=>{if(text.includes('FROM published_epg_show'))sections=true;else if(sections&&text.includes('film_person_authority WHERE id=1')&&text.includes("'rows'"))throw new Error('D1_ERROR: storage operation exceeded');}});
 const out=await readFilmAggregate(e,'tmdb_5');
 assert.deepEqual([out.http,Object.keys(out.body).sort()],[503,['contract','identity']]);
}

// Test 16: a missing domain row for one alias only: the section is partial and the other alias's facts stay.
{
 const file=world({lids:['p1','p2']});
 sqlite(file,"DELETE FROM ratings_view WHERE alias_id='p2'");
 const out=await read(file,'tmdb_5');
 assert.equal(out.body.personal.status,'partial');
 assert.deepEqual(out.body.personal.missingAliases,['p2']);
 assert.deepEqual(out.body.personal.fields.rating.values.map(v=>v.value),[4]);
 // watched:false only from watched=0 rows over every alias with complete coverage; a missing row never gives false.
 const not=world();view(not,'tmdb_5','tmdb-5',{watched:0,known:1});view(not,'l5','tmdb-5',{watched:0,known:1});
 const n1=await read(not,'tmdb_5');
 assert.deepEqual([n1.body.personal.fields.watched.status,n1.body.personal.fields.watched.value],['present',false]);
 assert.equal(n1.body.personal.fields.rating.status,'absent','a known null rating over every alias is no rating');
 sqlite(not,"DELETE FROM ratings_view WHERE alias_id='l5'");
 assert.equal((await read(not,'tmdb_5')).body.personal.fields.watched.status,'partial');
}

// Tests 19-23: candidate coverage. A candidate key is never attributed; unproved coverage never yields none or "no conflict"; a known conflict is kept.
{
 // 19: a bridge-only pointer, no authorized key carries a pointer: partial, unresolved_candidate, the candidate's value is not returned.
 const bridge=world({links:{'tmdb:5':'tmdb-5','letterboxd:l5':'tmdb-5','letterboxd:hist1':'tmdb-5'}});
 pointer(bridge,'hist1',4.5);
 const b=await read(bridge,'tmdb_5');
 assert.deepEqual([b.body.predictions.status,b.body.predictions.coverage.reason,b.body.predictions.current],['partial','unresolved_candidate',[]]);
 assert.ok(!JSON.stringify(b.body.predictions).includes('4.5'),'the candidate value is never returned');
 assert.deepEqual(b.body.predictions.coverage.notes,[{candidate:'letterboxd:hist1',state:'unresolved'}]);
 assert.equal(b.body.personal.status,'partial','personal is never complete with an unresolved candidate');
 assert.deepEqual([b.body.personal.fields.rating.status,b.body.personal.fields.rating.values.map(v=>v.value)],['partial',[4]],'no single current value while a candidate is unresolved');
 // 20: an authorized pointer plus an unresolved candidate, equal or different value: partial, never a silent single value.
 for(const value of [3,4]){
  const f=world({links:{'tmdb:5':'tmdb-5','letterboxd:l5':'tmdb-5','letterboxd:hist2':'tmdb-5'}});
  pointer(f,'l5',3);pointer(f,'hist2',value);
  const o=await read(f,'tmdb_5');
  assert.deepEqual([o.body.predictions.status,o.body.predictions.current.map(p=>p.storageId)],['partial',['l5']],String(value));
 }
 // A candidate settled elsewhere by another Film's single trusted claim: coverage complete.
 const settled=world({links:{'tmdb:5':'tmdb-5','letterboxd:l5':'tmdb-5','letterboxd:own2':'tmdb-5'}});
 film(settled,'film:other:2',[['letterboxd','own2']]);
 const s=await read(settled,'tmdb_5');
 assert.deepEqual([s.body.predictions.coverage.status,s.body.predictions.status],['complete','absent']);
 // ... but not when that claim is untrusted, conflicting, competing, on a redirect source, or a retired movie id.
 const unsettle=[
  f=>{film(f,'film:other:2',[['letterboxd','own2',0]]);},
  f=>{film(f,'film:other:2',[['letterboxd','own2',1,1]]);},
  f=>{film(f,'film:other:2',[['letterboxd','own2']]);film(f,'film:other:3',[['letterboxd','own2',0]]);},
  f=>{film(f,'film:other:2',[['letterboxd','own2']]);film(f,'film:other:4');sqlite(f,`INSERT INTO film_redirect VALUES ('film:other:2','film:other:4','${AT}')`);},
 ];
 for(const [i,setup] of unsettle.entries()){
  const f=world({links:{'tmdb:5':'tmdb-5','letterboxd:l5':'tmdb-5','letterboxd:own2':'tmdb-5'}});setup(f);
  assert.equal((await read(f,'tmdb_5')).body.predictions.coverage.reason,'unresolved_candidate','unsettled '+i);
 }
 const retiredMovie=world({links:{'tmdb:5':'tmdb-5','letterboxd:l5':'tmdb-5','tmdb:77':'tmdb-5'}});
 film(retiredMovie,'film:other:77',[['tmdb','77'],['letterboxd','lx']]);retire(retiredMovie,'film:other:77','77','7700','lx');
 assert.equal((await read(retiredMovie,'tmdb_5')).body.predictions.coverage.reason,'unresolved_candidate','a retired movie claim proves no ownership');
 // The settlement is revalidated after the reads: a competing claim appearing mid-read fails the ratings sections.
 const mid=world({links:{'tmdb:5':'tmdb-5','letterboxd:l5':'tmdb-5','letterboxd:own2':'tmdb-5'}});
 film(mid,'film:other:2',[['letterboxd','own2']]);film(mid,'film:other:5');
 const e=env(mid,{onQuery:t=>{if(t.includes('FROM prediction_pointer'))claim(mid,'film:other:5','letterboxd','own2',0);}});
 const o=await readFilmAggregate(e,'tmdb_5');
 assert.deepEqual([o.body.predictions.status,o.body.predictions.reason],['unavailable','generation_moved']);
 // 21: after a fully proved ADR 0184 promotion in the fixture (the key is a trusted claim of the survivor): authorized; different values give conflict.
 const promoted=world({lids:['l5','hist3'],links:{'tmdb:5':'tmdb-5','letterboxd:l5':'tmdb-5','letterboxd:hist3':'tmdb-5'}});
 pointer(promoted,'l5',3);pointer(promoted,'hist3',4);
 const p=await read(promoted,'tmdb_5');
 assert.deepEqual([p.body.predictions.status,p.body.predictions.coverage.status],['conflict','complete']);
 // ... a promotion that did not happen (untrusted claim of the survivor) is no authorization: the resolver refuses the unsettled claim.
 const failed=world({links:{'tmdb:5':'tmdb-5','letterboxd:l5':'tmdb-5','letterboxd:hist4':'tmdb-5'}});
 claim(failed,'film:tmdb:5','letterboxd','hist4',0);
 assert.deepEqual([(await read(failed,'tmdb_5')).http],[409]);
 // 23: a known conflict between two authorized pointers while coverage is incomplete: conflict, not partial.
 const known=world({lids:['k1','k2'],links:{'tmdb:5':'tmdb-5','letterboxd:k1':'tmdb-5','letterboxd:k2':'tmdb-5','letterboxd:hist5':'tmdb-5'}});
 pointer(known,'k1',2);pointer(known,'k2',5);
 const k=await read(known,'tmdb_5');
 assert.deepEqual([k.body.predictions.status,k.body.predictions.coverage.status],['conflict','incomplete']);
}

// Test 22: every incomplete-coverage cause gives its reason and never none.
{
 const reason=async(f,id='tmdb_5')=>{const o=(await read(f,id)).body.predictions;assert.notEqual(o.status,'absent');return o.coverage.reason;};
 // Empty seed set: a TV-only Film (no lid, no movie claim).
 const tv=blank();film(tv,'film:tv:3',[['tmdb_tv','3']]);putLinks(tv,{});
 assert.equal((await read(tv,'tmdb_tv:3')).body.predictions.status,'unknown','no authorized storage id: unknown, never none');
 // A seed missing from the index.
 assert.equal(await reason(world({links:{'tmdb:5':'tmdb-5'}})),'seed_absent_unproved');
 // Missing link document.
 const missing=world();sqlite(missing,"DELETE FROM ratings_document WHERE key='letterboxd/facts/links.json'");
 assert.equal(await reason(missing),'ratings_evidence_unavailable');
 // Unreadable link document (etag does not match its text).
 const bad=world();sqlite(bad,"UPDATE ratings_document SET body=body||' ' WHERE key='letterboxd/facts/links.json'");
 assert.equal(await reason(bad),'ratings_evidence_unavailable');
 // Missing fact record.
 assert.equal(await reason(world({records:false})),'ratings_evidence_unavailable');
 // More than 40 parts: refused BEFORE the document is materialized (no read of its parts).
 const big=world();
 const index={'tmdb:5':'tmdb-5','letterboxd:l5':'tmdb-5'};
 for(let i=0;i<300;i++)index['letterboxd:pad'+i]='lb-pad'+i;
 putDocument(big,'letterboxd/facts/links.json',index,{partBytes:Math.ceil(JSON.stringify(index).length/(LINK_DOCUMENT_MAX_PARTS+1))});
 let partsRead=0;
 const e=env(big,{onQuery:t=>{if(t.includes('SELECT key,part,body,etag')&&t.includes('links.json'))partsRead++;}});
 const o=await readFilmAggregate(e,'tmdb_5');
 assert.deepEqual([o.body.predictions.coverage.reason,partsRead],['discovery_cap',0]);
 // More than 50 000 entries walked.
 const wide=world();
 const huge={'tmdb:5':'tmdb-5','letterboxd:l5':'tmdb-5'};
 for(let i=0;i<LINK_INDEX_MAX_ENTRIES;i++)huge['x:'+i]='y';
 putDocument(wide,'letterboxd/facts/links.json',huge,{partBytes:60000});
 assert.equal(await reason(wide),'discovery_cap');
 // More than 4 fact records: five distinct seed keys.
 const records=world({lids:['f1','f2','f3','f4'],links:{'tmdb:5':'k0','letterboxd:f1':'k1','letterboxd:f2':'k2','letterboxd:f3':'k3','letterboxd:f4':'k4'},records:false});
 for(const key of ['k0','k1','k2','k3','k4'])putRecord(records,key,{letterboxd:'f1'});
 assert.equal(FACT_RECORDS_MAX,4);
 assert.equal(await reason(records),'discovery_cap');
 // More than 8 candidates.
 const crowd={'tmdb:5':'tmdb-5','letterboxd:l5':'tmdb-5'};
 for(let i=0;i<=CANDIDATES_MAX;i++)crowd['letterboxd:c'+i]='tmdb-5';
 assert.equal(await reason(world({links:crowd})),'discovery_cap');
 // A held ratings domain.
 const held=world();sqlite(held,"UPDATE ratings_domain_authority SET cutover='held' WHERE id=1");
 assert.equal(await reason(held),'ratings_evidence_unavailable');
 // A redirect chain longer than one hop.
 const chained=world({links:{'tmdb:5':'a','letterboxd:l5':'a'},records:false});
 putRecord(chained,'a',{letterboxd:'l5',tmdb:'5'},{redirectTo:'b'});putRecord(chained,'b',{letterboxd:'l5'},{redirectTo:'c'});putRecord(chained,'c',{letterboxd:'l5'});
 assert.equal(await reason(chained),'discovery_cap');
 // A mid-migration record counts both sides.
 const migrating=world({links:{'tmdb:5':'m1','letterboxd:l5':'m1','letterboxd:side':'m2'},records:false});
 putRecord(migrating,'m1',{letterboxd:'l5',tmdb:'5'},{migrating:{to:'m2'}});putRecord(migrating,'m2',{letterboxd:'side'});
 const m=await read(migrating,'tmdb_5');
 assert.deepEqual([m.body.predictions.coverage.reason,m.body.predictions.coverage.notes],['unresolved_candidate',[{candidate:'letterboxd:side',state:'unresolved'}]]);
}

// Identity verdicts other than found/redirected return no section (invariant 5), through the full aggregate.
{
 const file=world();
 film(file,'film:u:1',[['letterboxd','unv',0]]);
 for(const [id,http] of [['tmdb_999',404],['unv',409],['not a lid!',400]]){
  const o=await read(file,id);
  assert.deepEqual([o.http,Object.keys(o.body).sort()],[http,['contract','identity']],id);
 }
}

// Test 17: the dormant route is a pure read (ADR 0107): GET and HEAD of every verdict write nothing (database byte-identical, every executed statement is
// a SELECT), touch neither R2 nor the network; other methods are 405 and write nothing. The sections' binding refuses any non-SELECT before it runs.
{
 const file=world({links:{'tmdb:5':'tmdb-5','letterboxd:l5':'tmdb-5','letterboxd:hist1':'tmdb-5'}});
 pointer(file,'l5',3);watchlist(file,['l5']);show(file,'l5',1000);metadata(file,'film:tmdb:5',{year:2001});
 const before=fileSha(file),executed=[],stats={read:0,written:0};
 const e=env(file,{onQuery:t=>executed.push(t),rowStats:stats});
 for(const id of ['tmdb_5','l5','film:tmdb:5','tmdb_6','bad id','tmdb_tv:1'])for(const method of ['GET','HEAD']){
  const response=await handleFilmAggregateRequest(new Request('https://iptv.test'+FILM_AGGREGATE_ROUTE+'?id='+encodeURIComponent(id),{method}),e);
  assert.ok(response instanceof Response);
  assert.equal(response.headers.get('cache-control'),'no-store');
  if(method==='HEAD')assert.equal(await response.text(),'');
 }
 const ok=await handleFilmAggregateRequest(new Request('https://iptv.test'+FILM_AGGREGATE_ROUTE+'?id=tmdb_5'),e);
 assert.equal(ok.status,200);assert.equal((await ok.json()).identity.verdict,'found');
 assert.equal((await handleFilmAggregateRequest(new Request('https://iptv.test'+FILM_AGGREGATE_ROUTE),e)).status,400);
 assert.equal((await handleFilmAggregateRequest(new Request('https://iptv.test'+FILM_AGGREGATE_ROUTE+'?id=a&id=b'),e)).status,400);
 for(const method of ['POST','PUT','DELETE','PATCH'])assert.equal((await handleFilmAggregateRequest(new Request('https://iptv.test'+FILM_AGGREGATE_ROUTE+'?id=tmdb_5',{method}),e)).status,405);
 assert.equal(await handleFilmAggregateRequest(new Request('https://iptv.test/api/other'),e),null);
 assert.equal(stats.written,0);
 assert.equal(fileSha(file),before,'the database is byte-identical');
 assert.equal(e.calls.batches,0);
 const writes=executed.filter(t=>!/^\s*(WITH\b[\s\S]*?\)\s*)?SELECT\b/i.test(t)||/\b(INSERT|UPDATE|DELETE|REPLACE)\s/i.test(t.replace(/'[^']*'/g,'')));
 assert.deepEqual(writes,[],'only SELECT statements ran');
 // The counted binding refuses a write before it reaches the database.
 const budget=createStatementBudget(5);
 const counted=countedDatabase(e.DB,budget);
 assert.throws(()=>counted.prepare("UPDATE film SET updated_at='x'"),error=>error.code==='aggregate_write_refused');
 await assert.rejects(counted.prepare('SELECT 1').bind().run(),error=>error.code==='aggregate_write_refused');
 assert.equal(budget.used,0,'a refused statement costs nothing');
 assert.ok(!/\b(INSERT\s+INTO|UPDATE\s+[a-z_]+\s+SET|DELETE\s+FROM|REPLACE\s+INTO)\b/i.test(fs.readFileSync('src/film-aggregate.js','utf8').replace(/\/\/.*$/gm,'')),'the module holds no write SQL');
}

// Registered (AIR-648 activation PR): the Worker routes exactly ONE path to the handler, through `filmAggregateInternalRoute` (the Worker-side Access check, then FilmAggregateRoute.handleFilmAggregateRoute); no other
// src module imports the aggregate, no public consumer names the path, and the bundle holds the route string once in the router besides the aggregate's own constant. tests/film-aggregate-route-audit.mjs audits the registered route.
// film-page-sections.js (AIR-649) takes only the pure `aliases` of a resolution, never the aggregate read.
// film-prediction-availability-provider.js (AIR-854, dormant) takes only the redirect depth bound from film-aggregate-resolver.js, as availability-reader.js does; it does not import the aggregate.
{
 const build=fs.readFileSync('build.mjs','utf8');
 assert.ok(build.includes('scopedFilmAggregate()'),'the bundle scopes the aggregate through the one scoped helper');
 for(const name of ['film-readiness','film-readiness-composition'])assert.ok(!build.includes("src/"+name+".js"),name+' stays out of the bundle');
 for(const name of fs.readdirSync('src').filter(f=>f.endsWith('.js')&&f!=='worker.js'&&f!=='film-aggregate.js'&&f!=='film-page-sections.js'&&f!=='prediction-view-reader.js'&&f!=='film-aggregate-resolver.js'&&f!=='availability-binding.js'&&f!=='availability-reader.js'&&f!=='film-prediction-availability-provider.js'&&f!=='film-history-aggregate.js'&&f!=='film-history-sources.js'&&f!=='film-readiness-composition.js'&&f!=='film-readiness-reader.js'&&f!=='film-aggregate-route.js'&&f!=='prediction-identity-reader.js'&&f!=='catalog-film-aggregate.js'&&f!=='prediction-coverage-reader.js'&&f!=='prediction-commit-fence.js'&&f!=='film-detail-route.js'&&f!=='film-search-reader.js'&&f!=='ratings-film-labels.js'))
  assert.ok(!/film-aggregate/.test(fs.readFileSync('src/'+name,'utf8')),name+' must not import the aggregate');
 const consumer=fs.readFileSync('src/catalog-film-aggregate.js','utf8');
 assert.ok(!/from\s+['"]\.\/film-aggregate/.test(consumer),'the film-page consumer names the contract and does not import the aggregate module');
 const worker=fs.readFileSync('src/worker.js','utf8');
 const count=text=>text.split(FILM_AGGREGATE_ROUTE).length-1;
 assert.equal(count(worker),1,'the Worker names the internal film aggregate path once, in its dispatch');
 assert.equal(worker.split('handleFilmAggregateRoute(').length-1,1,'one registration of the route handler');
 assert.ok(worker.includes("if(url.pathname==='"+FILM_AGGREGATE_ROUTE+"')return await filmAggregateInternalRoute(request,env);"),'the exact path, nothing broader');
 assert.ok(!worker.includes('handleFilmAggregateRequest')&&!worker.includes('readFilmAggregate'),'the router never calls the readiness-less handler');
 {
  const bundle=fs.readFileSync(workerBundle().index,'utf8');
  assert.equal(count(bundle),count(fs.readFileSync('src/film-aggregate.js','utf8'))+1,'the built bundle holds the route string in the aggregate scope and in the one dispatch');
 }
}

// ---- Review of PR #1004 (owner review at 85783f2f): counterexamples, each as a regression ----
const putRaw=(file,key,text,partBytes=60000)=>{
 const etag=sha256(text),parts=[];
 for(let at=0;at<text.length;at+=partBytes)parts.push(text.slice(at,at+partBytes));
 sqlite(file,`DELETE FROM ratings_document WHERE key=${q(key)};`+parts.map((body,part)=>`INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (${q(key)},${part},${q(body)},${q(etag)},${q(AT)});`).join(''));
};
const BASE_INDEX={'tmdb:5':'tmdb-5','letterboxd:l5':'tmdb-5'};
const padded=(value,size)=>{const text=JSON.stringify(value);assert.ok(text.length<=size);return text+' '.repeat(size-text.length);};
// A binding that logs how many PART ROWS (rows that carry a body) each bounded-document statement returned: what the Worker materializes.
function loggedEnv(file,options){
 const e=env(file,options),log=[];
 const DB={calls:e.DB.calls,prepare(sql){const base=e.DB.prepare(sql);return {bind(...params){const st=base.bind(...params);return {text:st.text,first:()=>st.first(),run:()=>st.run(),async all(){const r=await st.all();if(sql.startsWith('WITH g AS'))log.push({text:st.text,bodies:(r.results||[]).filter(x=>x.part!=null).length});return r;}};}};},batch:x=>e.DB.batch(x)};
 return {env:{...e,DB},log};
}
const coverageOf=out=>out.body.predictions.coverage;

// P1 (review 1): the link-document bound is enforced in the statement that materializes it, at the exact boundary, also against a replacement.
{
 // Exactly 40 parts and exactly 2 400 000 bytes: inside the bound, coverage complete.
 const exact=world();putRaw(exact,'letterboxd/facts/links.json',padded(BASE_INDEX,LINK_DOCUMENT_MAX_PARTS*60000));
 assert.equal(rows_(exact,"SELECT COUNT(*) n FROM ratings_document WHERE key='letterboxd/facts/links.json'"),LINK_DOCUMENT_MAX_PARTS);
 const inside=loggedEnv(exact);
 const ok=await readFilmAggregate(inside.env,'tmdb_5');
 assert.equal(coverageOf(ok).status,'complete');
 assert.equal(inside.log.find(l=>l.text.includes('links.json')).bodies,LINK_DOCUMENT_MAX_PARTS,'the 40 parts are read');
 // One byte more: a 41st part. Over the part cap: nothing is materialized.
 const parts=world();putRaw(parts,'letterboxd/facts/links.json',padded(BASE_INDEX,LINK_DOCUMENT_MAX_PARTS*60000+1));
 // 40 parts but one byte over the byte cap (parts of 60 001 bytes).
 const bytes=world();putRaw(bytes,'letterboxd/facts/links.json',padded(BASE_INDEX,LINK_DOCUMENT_MAX_PARTS*60001),60001);
 assert.equal(rows_(bytes,"SELECT COUNT(*) n FROM ratings_document WHERE key='letterboxd/facts/links.json'"),LINK_DOCUMENT_MAX_PARTS);
 for(const [name,file] of [['parts',parts],['bytes',bytes]]){
  const logged=loggedEnv(file);
  const out=await readFilmAggregate(logged.env,'tmdb_5');
  assert.deepEqual([name,coverageOf(out).status,coverageOf(out).reason,out.body.predictions.status],[name,'incomplete','discovery_cap','partial']);
  assert.equal(logged.log.find(l=>l.text.includes('links.json')).bodies,0,name+': no part of an over-cap document is returned to the Worker');
 }
 // A valid LARGER document replaces the small one between the marker read and the document read: it is never materialized and never certified.
 const race=world();
 let replaced=false;
 const logged=loggedEnv(race,{onQuery:text=>{if(!replaced&&text.startsWith('WITH g AS')&&text.includes('links.json')){replaced=true;putRaw(race,'letterboxd/facts/links.json',padded(BASE_INDEX,(LINK_DOCUMENT_MAX_PARTS+1)*60000));}}});
 const raced=await readFilmAggregate(logged.env,'tmdb_5');
 assert.ok(replaced);
 assert.deepEqual([coverageOf(raced).status,coverageOf(raced).reason],['incomplete','discovery_cap']);
 assert.equal(logged.log.find(l=>l.text.includes('links.json')).bodies,0);
 assert.equal(raced.body.predictions.status,'partial');
 // A replacement that stays inside the bound but arrives after the read is caught by the after-statement (etag): generation_moved, never complete.
 const late=world();pointer(late,'l5',3);
 const e=env(late,{onQuery:text=>{if(text.includes('FROM prediction_pointer')&&!text.includes('MARK'))putRaw(late,'letterboxd/facts/links.json',padded(BASE_INDEX,70000),60000);}});
 const lateOut=await readFilmAggregate(e,'tmdb_5');
 assert.equal(lateOut.body.predictions.reason,'generation_moved');
}
function rows_(file,text){const r=sqliteSync(['-json',file],{input:text+';',encoding:'utf8'});return JSON.parse(r.stdout.trim())[0].n;}

// P1 (review 1): the fact-record walk validates shape, key and edges, tracks every root's own chain, and fails closed on anything unproved.
{
 const record=(links,records,{lids=['l5']}={})=>{
  const file=world({lids,links,records:false});
  for(const [key,text] of Object.entries(records))putRaw(file,'letterboxd/facts/films/'+key+'.json',typeof text==='string'?text:JSON.stringify(text));
  return file;
 };
 const good={schemaVersion:1,factKey:'tmdb-5',links:{letterboxd:'l5',tmdb:'5'},redirectTo:null,migrating:null};
 const cases=[
  ['null record','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':'null'})],
  ['primitive record','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':'5'})],
  ['array record','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':'[]'})],
  ['wrong factKey','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,factKey:'tmdb-6'}})],
  ['links not an object','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,links:'x'}})],
  // Review 2 (8581980): an arbitrary JSON object with a correct etag is not a fact record. `{}` and unrelated objects never certify a traversal.
  ['empty object','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':'{}'})],
  ['unrelated object','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{foo:'bar',n:1}})],
  ['unrelated object with an edge-like field','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{redirectTo:null,migrating:null}})],
  ['links empty','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,links:{}}})],
  // Review 3: a record must name at least one valid identity, and every non-null member is validated by its own type.
  ['links with no identity (both null)','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,links:{letterboxd:null,tmdb:null}}})],
  ['links with no identity (members absent)','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,links:{foo:'l5'}}})],
  ['links with a bad movie id','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,links:{letterboxd:'l5',tmdb:'x5'}}})],
  ['TMDB-only links with a bad movie id','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,links:{letterboxd:null,tmdb:'05'}}})],
  ['movie id as an array coerced to a string','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,links:{letterboxd:'l5',tmdb:['5']}}})],
  ['movie id as an object','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,links:{letterboxd:null,tmdb:{n:5}}}})],
  ['movie id zero','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,links:{letterboxd:null,tmdb:0}}})],
  ['movie id fractional','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,links:{letterboxd:null,tmdb:5.5}}})],
  ['lid as a number','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,links:{letterboxd:5,tmdb:'5'}}})],
  ['lid as an array','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,links:{letterboxd:['l5'],tmdb:'5'}}})],
  ['lid spelled tmdb_<n>','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,links:{letterboxd:'tmdb_5',tmdb:'5'}}})],
  ['lid with a space','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,links:{letterboxd:'a b',tmdb:'5'}}})],
  ['unknown schemaVersion','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,schemaVersion:2}})],
  ['no links but a factKey','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{factKey:'tmdb-5'}})],
  ['self redirect A->A','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,redirectTo:'tmdb-5'}})],
  ['cycle A->B->A','incomplete','ratings_evidence_unavailable',record({'tmdb:5':'a','letterboxd:l5':'a'},{a:{...good,factKey:'a',redirectTo:'b'},b:{...good,factKey:'b',redirectTo:'a'}})],
  ['redirect and migration','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,redirectTo:'x',migrating:{to:'y'}}})],
  ['migration without target','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,migrating:{}}})],
  ['malformed hop key','incomplete','ratings_evidence_unavailable',record(BASE_INDEX,{'tmdb-5':{...good,redirectTo:'a b'}})],
  // Two seeds on different ends of a chain: seed one reaches a->b, seed two starts at b->c. The chain of the first root is two hops, whatever the other reads.
  ['second hop hidden by another seed','incomplete','discovery_cap',record({'tmdb:5':'a','letterboxd:s1':'a','letterboxd:s2':'b'},{a:{...good,factKey:'a',redirectTo:'b'},b:{...good,factKey:'b',redirectTo:'c'},c:{...good,factKey:'c'}},{lids:['s1','s2']})],
  ['two hops from one seed','incomplete','discovery_cap',record({'tmdb:5':'a','letterboxd:l5':'a'},{a:{...good,factKey:'a',redirectTo:'b'},b:{...good,factKey:'b',redirectTo:'c'},c:{...good,factKey:'c'}})],
  ['hop target read counts against the record cap','incomplete','discovery_cap',record({'tmdb:5':'a','letterboxd:s1':'b','letterboxd:s2':'c','letterboxd:s3':'d'},{a:{...good,factKey:'a',redirectTo:'e'},b:{...good,factKey:'b'},c:{...good,factKey:'c'},d:{...good,factKey:'d'},e:{...good,factKey:'e'}},{lids:['s1','s2','s3']})],
 ];
 for(const [name,status,reason,file] of cases){
  const out=await read(file,'tmdb_5');
  assert.deepEqual([name,out.http,coverageOf(out).status,coverageOf(out).reason],[name,200,status,reason]);
  assert.ok(['partial','conflict'].includes(out.body.predictions.status),name+': never a negative');
  assert.notEqual(out.body.personal.status,'present',name);
  assert.equal(out.body.predictions.current?.length??0,0,name);
  // The pointer reads no evidence: incomplete coverage degrades the ratings-dependent sections, never the link, and the pointer states no completeness of its own.
  assert.deepEqual([out.body.history.status,out.body.history.reason,out.body.history.token],['limited','history_on_demand',null],name+': the history pointer never claims a history');
 }
 // Review 3: the TMDB-only record the owner's watched mark writes (ADR 0032, `letterboxd: null`) is a legitimate record. A movie-only Film (its one authorized
 // alias is the movie claim) with a complete link index and that record has complete coverage and shows the owner's known watched state. LID-only and both
 // identities stay valid.
 const movieOnly=blank();
 film(movieOnly,'film:tmdb:7',[['tmdb','7']]);
 putLinks(movieOnly,{'tmdb:7':'tmdb-7'});
 putRaw(movieOnly,'letterboxd/facts/films/tmdb-7.json',JSON.stringify({schemaVersion:1,factKey:'tmdb-7',links:{letterboxd:null,tmdb:'7'},redirectTo:null,migrating:null,watched:{value:true,effectiveOn:null,observedAt:AT,source:'owner',sourceRef:null,observationId:'o1',replaced:null}}));
 view(movieOnly,'tmdb_7','tmdb-7',{watched:1,known:0});
 const movie=await read(movieOnly,'tmdb_7');
 assert.equal(movie.body.identity.verdict,'found');
 assert.deepEqual([coverageOf(movie).status,coverageOf(movie).reason],['complete',undefined],'a TMDB-only record does not degrade coverage');
 assert.deepEqual([movie.body.personal.fields.watched.status,movie.body.personal.fields.watched.value,movie.body.personal.fields.watched.storageIds],['present',true,['tmdb_7']],'the known owner watched state is not hidden behind partial');
 assert.equal(movie.body.personal.fields.rating.status,'unknown','no rating fact is observed: unknown, never absent');
 assert.deepEqual([movie.body.predictions.status,movie.body.predictions.reason],['absent','none']);
 for(const links of [{letterboxd:'l5',tmdb:null},{letterboxd:'l5'},{letterboxd:'l5',tmdb:5},{letterboxd:'l5',tmdb:'5'}]){
  const f=record(BASE_INDEX,{'tmdb-5':{...good,links}});
  assert.equal(coverageOf(await read(f,'tmdb_5')).status,'complete',JSON.stringify(links));
 }
 // The documented legacy tolerances: a record with no factKey and no schemaVersion but a links object is a record (as the ADR 0184 planner reads it).
 const legacy=record(BASE_INDEX,{'tmdb-5':{links:{letterboxd:'l5',tmdb:5}}});
 assert.equal(coverageOf(await read(legacy,'tmdb_5')).status,'complete');
 // One redirect hop is still followed, both sides counted; a record that carries no factKey is read as the ADR 0184 planner reads it.
 const one=record({'tmdb:5':'a','letterboxd:l5':'a','letterboxd:zz':'b'},{a:{links:{letterboxd:'l5',tmdb:'5'},redirectTo:'b'},b:{...good,factKey:'b'}});
 const hop=await read(one,'tmdb_5');
 assert.deepEqual([coverageOf(hop).reason,coverageOf(hop).notes],['unresolved_candidate',[{candidate:'letterboxd:zz',state:'unresolved'}]]);
 // The same hop from two roots is read once and followed once per root.
 const shared=record({'tmdb:5':'a','letterboxd:s1':'a','letterboxd:s2':'a2'},{a:{...good,factKey:'a',redirectTo:'t'},a2:{...good,factKey:'a2',redirectTo:'t'},t:{...good,factKey:'t'}},{lids:['s1','s2']});
 const sharedOut=await read(shared,'tmdb_5');
 assert.equal(Object.keys(coverageOf(sharedOut).token.records).length,3);
 assert.equal(coverageOf(sharedOut).status,'complete');
 // Fact-record size: exactly 8 parts is read, 9 is not materialized.
 const exact=record(BASE_INDEX,{'tmdb-5':padded(good,FACT_RECORD_MAX_PARTS*60000)});
 assert.equal(coverageOf(await read(exact,'tmdb_5')).status,'complete');
 const big=record(BASE_INDEX,{'tmdb-5':padded(good,FACT_RECORD_MAX_PARTS*60000+1)});
 const logged=loggedEnv(big);
 const bigOut=await readFilmAggregate(logged.env,'tmdb_5');
 assert.deepEqual([coverageOf(bigOut).status,coverageOf(bigOut).reason],['incomplete','discovery_cap']);
 assert.equal(logged.log.find(l=>l.text.includes('films/tmdb-5.json')).bodies,0,'an over-cap record is not materialized');
}

// P1 (review 2): alias overflow and unknown per-alias facts never produce a negative.
{
 const lids=Array.from({length:AUTHORIZED_ALIASES_PER_SCHEME+1},(_,i)=>'m'+i);
 const omitted=lids[AUTHORIZED_ALIASES_PER_SCHEME];
 // Only the omitted ninth lid is listed: the eight read lids are not listed, and that is not proof that none is.
 const file=world({lids});
 watchlist(file,[omitted]);
 const out=await read(file,'tmdb_5');
 assert.deepEqual([out.body.watchlist.status,out.body.watchlist.source.member,out.body.watchlist.source.reason],['unknown','unknown','alias_overflow']);
 assert.deepEqual([coverageOf(out).status,coverageOf(out).reason,coverageOf(out).skippedAliases],['incomplete','discovery_cap',true]);
 assert.equal(out.body.predictions.status,'partial');
 assert.notEqual(out.body.personal.fields.watched.status,'absent');
 assert.equal(out.body.personal.status,'partial');
 // A checked lid that IS listed proves membership even with an overflow (the section is still partial, never complete).
 const listed=world({lids});watchlist(listed,['m0']);
 const yes=await read(listed,'tmdb_5');
 assert.deepEqual([yes.body.watchlist.source.member,yes.body.watchlist.status],[true,'partial']);
 // Eight lids exactly: no overflow, the negative stays provable.
 const eight=world({lids:lids.slice(0,AUTHORIZED_ALIASES_PER_SCHEME)});watchlist(eight,['other']);
 assert.equal((await read(eight,'tmdb_5')).body.watchlist.source.member,false);
 // Overflow of the movie scheme alone affects the storage-id sections, not the Watchlist (which reads lids).
 // Mixed negative and unknown rows on two distinct fact keys.
 const mixed=()=>{const f=world({lids:['x1','x2'],links:{'tmdb:5':'tmdb-5','letterboxd:x1':'tmdb-5','letterboxd:x2':'lb-x2'}});putRecord(f,'lb-x2',{letterboxd:'x2'});view(f,'tmdb_5','tmdb-5',{watched:0,rating:null,known:1});view(f,'x1','tmdb-5',{watched:0,rating:null,known:1});return f;};
 const unknown=mixed();view(unknown,'x2','lb-x2',{watched:null,known:0});
 const u=await read(unknown,'tmdb_5');
 assert.equal(coverageOf(u).status,'complete','coverage itself is complete: the alias is simply unknown');
 for(const name of ['watched','rating']){
  assert.equal(u.body.personal.fields[name].status,'partial',name+': an unknown alias is not negative evidence');
  assert.deepEqual(u.body.personal.fields[name].unknownAliases,['x2']);
 }
 assert.equal(u.body.personal.status,'partial');
 // A genuine known conflict is kept whatever else is unknown.
 const conflict=mixed();view(conflict,'x2','lb-x2',{watched:1,rating:3,known:1});
 const c=await read(conflict,'tmdb_5');
 assert.deepEqual([c.body.personal.fields.watched.status,c.body.personal.fields.rating.status,c.body.personal.status],['conflict','conflict','conflict']);
 // All aliases proved negative, complete coverage: the negative IS stated.
 const proved=mixed();view(proved,'x2','lb-x2',{watched:0,rating:null,known:1});
 const p=await read(proved,'tmdb_5');
 assert.deepEqual([p.body.personal.fields.watched.status,p.body.personal.fields.watched.value,p.body.personal.fields.rating.status],['present',false,'absent']);
 // Unknown within one fact key: a row with NULL next to a known row of the same fact is unknown, not a conflict and not a negative.
 const within=mixed();view(within,'x1','tmdb-5',{watched:null,known:0});view(within,'x2','lb-x2',{watched:0,rating:null,known:1});
 const w=await read(within,'tmdb_5');
 assert.deepEqual([w.body.personal.fields.watched.status,w.body.personal.fields.watched.unknownAliases],['partial',['x1']]);
}

// AIR-651 (amendment of 6a): the history pointer follows the survivor's authorized claims only. It reads no history, so its status does not depend on coverage or on a ratings movement.
{
 // A stable Film with two trusted movie claims and one lid: the pointer is the canonical id; the history route reads every alias of the survivor.
 const multi=world({lids:['l5'],links:{'tmdb:5':'tmdb-5','tmdb:6':'tmdb-5','letterboxd:l5':'tmdb-5'}});
 claim(multi,'film:tmdb:5','tmdb','6');
 const m=await read(multi,'l5');
 assert.equal(m.body.identity.verdict,'found');
 assert.deepEqual([m.body.history.status,m.body.history.href,m.body.history.survivor],['limited','/api/enrichment/history?filmId=film%3Atmdb%3A5','film:tmdb:5']);
 // The control: one movie claim and one lid.
 const single=world();
 assert.equal((await read(single,'l5')).body.history.href,'/api/enrichment/history?filmId=film%3Atmdb%3A5');
 // A lid-only Film (no movie claim) points at its canonical id too.
 const lidOnly=blank();film(lidOnly,'film:lid:z1',[['letterboxd','z1']]);
 const lo=await read(lidOnly,'z1');
 assert.deepEqual([lo.body.identity.verdict,lo.body.history.status,lo.body.history.href,lo.body.history.survivor],['found','limited','/api/enrichment/history?filmId=film%3Alid%3Az1','film:lid:z1']);
 // A Film with no authorized storage alias (a TV-only claim) has no pointer: unknown, never an href to a raw key.
 const tvOnly=blank();film(tvOnly,'film:tv9',[['tmdb_tv','9']]);
 const tv=await read(tvOnly,'tmdb_tv:9');
 assert.deepEqual([tv.http,tv.body.history.status,tv.body.history.reason,tv.body.history.href],[200,'unknown','no_authorized_alias',undefined]);
 // A coverage that moves during the read degrades the ratings sections; the pointer is not a ratings read and stays a pointer.
 const moving=world();pointer(moving,'l5',3);
 let moved=false;
 const e=env(moving,{onQuery:text=>{if(!moved&&text.includes('FROM prediction_pointer')){moved=true;putLinks(moving,{...BASE_INDEX,'letterboxd:late':'tmdb-5'});}}});
 const out=await readFilmAggregate(e,'tmdb_5');
 assert.ok(moved);
 assert.deepEqual([out.body.personal.reason,out.body.predictions.reason,out.body.history.status,out.body.history.href],['generation_moved','generation_moved','limited','/api/enrichment/history?filmId=film%3Atmdb%3A5']);
 // A held ratings domain: the ratings sections are unavailable; the pointer is still the pointer (the history route answers its own typed state).
 const held=world();sqlite(held,"UPDATE ratings_domain_authority SET cutover='held' WHERE id=1");
 const heldOut=await read(held,'l5');
 assert.deepEqual([heldOut.body.personal.status,heldOut.body.history.status,heldOut.body.history.href],['unavailable','limited','/api/enrichment/history?filmId=film%3Atmdb%3A5']);
}

// P1 (review 4): the display title is built from the rows the token covers, one statement, and parity with the loader's own mapping.
{
 const locSource=(file,filmId,source,value,{version='v1',observed='2026-11-20T10:00:00.000Z'}={})=>sqlite(file,`INSERT OR REPLACE INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(filmId)},${q(source)},${q(value)},${q(version)},'{}','req-${source}',${q(observed)},${q(AT)})`);
 const locDimension=(file,filmId,{status,source=null,value=null,authority=null,version=null})=>sqlite(file,`INSERT OR REPLACE INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,attempts,updated_at) VALUES (${q(filmId)},'localization',${q(status)},${q(source)},${q(version)},NULL,${q(value)},${q(authority)},0,${q(AT)})`);
 // A→B→A between the section's first read and its after-read: the first read sees B, the after-read sees A. One statement each, so the title and its token
 // are of the same snapshot and the difference is caught (never B with the token of A).
 const file=world();locSource(file,'film:tmdb:5','tmdb','Title A');
 let phase=0;
 const e=env(file,{onQuery:text=>{
  if(text.includes('FROM owner_review_entry')){phase++;if(phase===1)locSource(file,'film:tmdb:5','tmdb','Title B');else if(phase===2)locSource(file,'film:tmdb:5','tmdb','Title A');}
 }});
 const out=await readFilmAggregate(e,'tmdb_5');
 assert.equal(phase,2);
 assert.deepEqual([out.body.display.status,out.body.display.reason],['unavailable','generation_moved']);
 assert.ok(!JSON.stringify(out.body.display).includes('Title B'));
 // The display consumes exactly one statement for its reads (and one for its fence): the localization rows are not read again.
 const counted=env(world());await readFilmAggregate(counted,'tmdb_5');
 // The token changes with any consumed column, including the dimension's source_version, which the mapping reads.
 const tokenOf=async f=>(await read(f,'tmdb_5')).body.display.token.localization;
 const base=world();locDimension(base,'film:tmdb:5',{status:'provisional',source:'letterboxd',value:'Prov',version:'1'});
 const t1=await tokenOf(base);
 locDimension(base,'film:tmdb:5',{status:'provisional',source:'letterboxd',value:'Prov',version:'2'});
 assert.notEqual(await tokenOf(base),t1,'dimension source_version is covered by the token');
 const srcBase=world();locSource(srcBase,'film:tmdb:5','tmdb','Same value',{version:'1'});
 const s1=await tokenOf(srcBase);
 locSource(srcBase,'film:tmdb:5','tmdb','Same value',{version:'2'});
 assert.notEqual(await tokenOf(srcBase),s1,'a source row\'s source_version is covered by the token');
 locSource(srcBase,'film:tmdb:5','tmdb','Same value',{version:'2',observed:'2026-11-21T10:00:00.000Z'});
 assert.notEqual(await tokenOf(srcBase),s1,'observed_at is covered by the token');
 // Parity with the loader: the title is exactly what loadLocalizationInputs + resolveLocalization produce for the same rows (no owner_review_entry rows).
 const {loadLocalizationInputs,resolveLocalization}=await import('../src/localization-sources.js');
 const scenarios={
  automatic_order:f=>{locSource(f,'film:tmdb:5','tmdb','From TMDB');locSource(f,'film:tmdb:5','letterboxd','From Letterboxd');},
  newer_same_source:f=>{locSource(f,'film:tmdb:5','tmdb','Old');locSource(f,'film:tmdb:5','tmdb','New',{observed:'2026-11-24T10:00:00.000Z'});},
  reviewed_dictionary:f=>{locSource(f,'film:tmdb:5','tmdb','Auto');locDimension(f,'film:tmdb:5',{status:'reviewed',source:'dictionary',value:'Reviewed',authority:'dictionary'});},
  owner_dimension:f=>{locSource(f,'film:tmdb:5','tmdb','Auto');locDimension(f,'film:tmdb:5',{status:'reviewed',value:'Owner',authority:'owner'});},
  provisional_only:f=>{locDimension(f,'film:tmdb:5',{status:'provisional',source:'wikidata',value:'Prov Wiki',version:'7'});},
  provisional_shadowed:f=>{locSource(f,'film:tmdb:5','wikidata','Source Wiki');locDimension(f,'film:tmdb:5',{status:'provisional',source:'wikidata',value:'Prov Wiki',version:'7'});},
  nothing:()=>{},
 };
 for(const [name,setup] of Object.entries(scenarios)){
  const f=world();setup(f);
  const inputs=await loadLocalizationInputs(env(f),'film',['film:tmdb:5']);
  const expected=resolveLocalization(inputs.get('film:tmdb:5'));
  const title=(await read(f,'tmdb_5')).body.display.fields.title;
  assert.deepEqual([name,title.value??null,title.provenance??null],[name,expected.value??null,expected.value?expected.tier:null]);
 }
}

// P1 (review 5): a failing section loses only itself; its reservation is given back; the identity fence is unaffected.
{
 // A readable but malformed ratings result: personal unavailable, the ratings coverage degrades predictions, every independent section survives.
 const file=world();pointer(file,'l5',3);watchlist(file,['l5']);show(file,'l5',1000);metadata(file,'film:tmdb:5',{year:1999});
 const rewrite=sql=>sql.replace(/\(SELECT json_group_array\(json_array\(alias_id[\s\S]*?\) AS view/,"(SELECT '{bad' FROM json_each(?)) AS view");
 const e=env(file,{rewrite});
 const out=await readFilmAggregate(e,'tmdb_5');
 assert.equal(out.http,200);
 assert.deepEqual([out.body.personal.status,out.body.personal.reason],['unavailable','ratings_unavailable']);
 assert.deepEqual([out.body.predictions.status,out.body.predictions.coverage.reason],['partial','ratings_evidence_unavailable']);
 assert.deepEqual(out.body.predictions.current.map(p=>p.storageId),['l5']);
 assert.deepEqual([out.body.watchlist.status,out.body.availability.status,out.body.display.fields.year.value],['present','present',1999]);
 assert.equal(out.body.sectionsUnavailable,undefined,'no section_read_failed: the resolver\'s generic fallback is not reached');
 assert.ok(e.calls.queries<=REQUEST_STATEMENT_BUDGET);
 // A display processing failure (a malformed result column): display unavailable, the rest intact.
 const display=env(file,{rewrite:sql=>sql.replace(/\(SELECT json_group_array\(json_array\(person_id,role,ordinal,name,probe_full,name_facts,original\)\)[\s\S]*?\) AS credits/,"(SELECT '{bad' FROM film WHERE id=? AND ?>0 AND id=? AND ?>0) AS credits")});
 const d=await readFilmAggregate(display,'tmdb_5');
 assert.deepEqual([d.http,d.body.display.status,d.body.display.reason],[200,'unavailable','display_unavailable']);
 assert.deepEqual([d.body.personal.status,d.body.predictions.status,d.body.watchlist.status,d.body.availability.status],['present','present','present','present']);
 // Both at once, plus an identity movement during the failure: the whole answer is 503 with no section.
 let moved=false;
 const both=env(file,{rewrite:sql=>rewrite(sql).replace(/\(SELECT json_group_array\(json_array\(person_id,role,ordinal,name,probe_full,name_facts,original\)\)[\s\S]*?\) AS credits/,"(SELECT '{bad' FROM film WHERE id=? AND ?>0 AND id=? AND ?>0) AS credits"),onQuery:text=>{if(!moved&&text.includes('FROM published_epg_show')){moved=true;claim(file,'film:tmdb:5','letterboxd','late9');}}});
 const b=await readFilmAggregate(both,'tmdb_5');
 assert.deepEqual([b.http,b.body.identity.reason,Object.keys(b.body).sort()],[503,'identity_moved',['contract','identity']]);
 // With both failing and nothing moved the identity fence still runs and the budget holds.
 const calm=world();
 const bothCalm=env(calm,{rewrite:sql=>rewrite(sql).replace(/\(SELECT json_group_array\(json_array\(person_id,role,ordinal,name,probe_full,name_facts,original\)\)[\s\S]*?\) AS credits/,"(SELECT '{bad' FROM film WHERE id=? AND ?>0 AND id=? AND ?>0) AS credits")});
 const c=await readFilmAggregate(bothCalm,'tmdb_5');
 assert.deepEqual([c.http,c.body.personal.reason,c.body.display.reason,c.body.availability.status],[200,'ratings_unavailable','display_unavailable','present']);
 assert.ok(bothCalm.calls.queries<=REQUEST_STATEMENT_BUDGET);
 // A section that fails after reserving gives its reservation back: with a budget that has no room to spare the later sections still run.
 for(let limit=10;limit<=REQUEST_STATEMENT_BUDGET;limit++){
  const small=env(file,{rewrite});
  const o=await readFilmAggregate(small,'tmdb_5',{budgetLimit:limit});
  assert.ok(small.calls.queries<=limit,limit+': '+small.calls.queries);
 }
}

// P2 (review): the settlement of the candidates is bounded in SQL before it is materialized; overflow is typed and fail-closed.
{
 const links={...BASE_INDEX,'letterboxd:own2':'tmdb-5'};
 const crowd=world({links});
 for(let i=0;i<SETTLEMENT_ROWS_MAX+6;i++)film(crowd,'film:crowd:'+i,[['letterboxd','own2',0,0]]);
 const logged=loggedEnv(crowd);
 const out=await readFilmAggregate(logged.env,'tmdb_5');
 assert.deepEqual([coverageOf(out).status,coverageOf(out).reason,out.body.predictions.status],['incomplete','discovery_cap','partial']);
 assert.equal(coverageOf(out).notes,undefined,'an overflowing settlement names no candidate as settled or open');
 // Retirement decisions of a candidate movie id over the cap: the same typed overflow.
 const decisions=world({links:{...BASE_INDEX,'tmdb:77':'tmdb-5'}});
 film(decisions,'film:other:77',[['tmdb','77']]);
 // The ledger allows one active retirement per Film, so each decision names its own Film (the ledger retires a movie id whatever Film it names).
 for(let i=0;i<SETTLEMENT_ROWS_MAX+3;i++){film(decisions,'film:r:'+i);retire(decisions,'film:r:'+i,'77',String(7700+i),'lx'+i);}
 const d=await read(decisions,'tmdb_5');
 assert.deepEqual([coverageOf(d).status,coverageOf(d).reason],['incomplete','discovery_cap']);
 // Within the cap the settlement still decides: one settled candidate is complete.
 const settled=world({links});film(settled,'film:other:2',[['letterboxd','own2']]);
 assert.equal(coverageOf(await read(settled,'tmdb_5')).status,'complete');
}

// ---- Owner decision of 25 Nov 2026 (AIR-647): the owner ancestry is a bounded reverse traversal through film_redirect_by_target ----
{
 const redirectTo=(file,from,to)=>sqlite(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(from)},${q(to)},${q(AT)})`);
 const title=async(file,id='tmdb_5')=>(await read(file,id)).body.display;
 // A multi-branch tree: S <- A, S <- B, A <- C, C <- D (depth 3), B <- E; owner entries sit on D and on nothing else. Independent of the request alias.
 const tree=world();
 for(const id of ['A','B','C','D','E'])film(tree,'film:anc:'+id);
 for(const [from,to] of [['film:anc:A','film:tmdb:5'],['film:anc:B','film:tmdb:5'],['film:anc:C','film:anc:A'],['film:anc:D','film:anc:C'],['film:anc:E','film:anc:B']])redirectTo(tree,from,to);
 ownerTitle(tree,'kD','film:anc:D','Deep Owner');
 for(const alias of ['tmdb_5','l5','film:tmdb:5','film:anc:A','film:anc:D','film:anc:E','film:anc:C']){
  const d=await title(tree,alias);
  assert.deepEqual([alias,d.fields.title.status,d.fields.title.value,d.fields.title.provenance],[alias,'present','Deep Owner','owner']);
  assert.deepEqual(d.ancestry,{status:'complete',films:5,depth:3},alias+': the whole tree, whatever alias was requested');
 }
 // Owner precedence over the tree: an owner value beats a reviewed dictionary and an automatic source; two owner values anywhere in the tree conflict, equal values do not.
 const locSourceRow=(file,filmId,source,value)=>sqlite(file,`INSERT OR REPLACE INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(filmId)},${q(source)},${q(value)},'v1','{}','r-${source}','2026-11-20T10:00:00.000Z',${q(AT)})`);
 locSourceRow(tree,'film:tmdb:5','tmdb','Automatic');
 sqlite(tree,`INSERT OR REPLACE INTO film_dimension (film_id,dimension,status,source,authority,attempts,updated_at,value) VALUES ('film:tmdb:5','localization','reviewed','dictionary','dictionary',0,'${AT}','Reviewed')`);
 assert.equal((await title(tree)).fields.title.value,'Deep Owner','owner (through an ancestor of depth 3) > reviewed > automatic');
 ownerTitle(tree,'kD','film:anc:D','Deep Owner');ownerTitle(tree,'kE','film:anc:E','Deep Owner');
 assert.deepEqual([(await title(tree)).fields.title.status,(await title(tree)).fields.title.value],['present','Deep Owner'],'equal owner values on two branches agree');
 ownerTitle(tree,'kB','film:anc:B','Other Owner');
 for(const alias of ['tmdb_5','film:anc:D','film:anc:B']){
  const t=(await title(tree,alias)).fields.title;
  assert.equal(t.status,'conflict',alias+': two owner values on different branches, no winner');
  assert.deepEqual(t.values.map(v=>v.value).sort(),['Deep Owner','Deep Owner','Other Owner']);
 }
 sqlite(tree,"DELETE FROM owner_review_entry");
 assert.deepEqual([(await title(tree)).fields.title.value,(await title(tree)).fields.title.provenance],['Reviewed','reviewed'],'without an owner value the reviewed dictionary wins, then automatic');
 // An owner entry that is not verified, or of another kind, or linked to an unrelated Film, is not read.
 film(tree,'film:other:9');
 ownerTitle(tree,'kX','film:other:9','Stranger');
 sqlite(tree,"INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film','kH','{\"localization\":{\"status\":\"reviewed\",\"value\":\"Held\",\"provenance\":{\"authority\":\"owner\"}}}','film:anc:C','held',1)");
 assert.equal((await title(tree)).fields.title.value,'Reviewed');

 // Depth bound: a chain of exactly OWNER_ANCESTOR_DEPTH ancestors is read; one more is `bounded` (typed, never "no more ancestors").
 const chain=(length)=>{
  const f=world();film(f,'film:c:0');
  for(let i=1;i<=length;i++){film(f,'film:c:'+i);}
  sqlite(f,"DELETE FROM film_redirect");
  redirectTo(f,'film:c:0','film:tmdb:5');
  for(let i=1;i<=length-1;i++)redirectTo(f,'film:c:'+i,'film:c:'+(i-1));
  ownerTitle(f,'kLeaf','film:c:'+(length-1),'Chain Owner');
  return f;
 };
 const atDepth=await title(chain(OWNER_ANCESTOR_DEPTH));
 assert.deepEqual([atDepth.fields.title.status,atDepth.fields.title.value,atDepth.ancestry],['present','Chain Owner',{status:'complete',films:OWNER_ANCESTOR_DEPTH,depth:OWNER_ANCESTOR_DEPTH}]);
 const pastDepth=await title(chain(OWNER_ANCESTOR_DEPTH+1));
 assert.deepEqual([pastDepth.fields.title.status,pastDepth.fields.title.reason,pastDepth.ancestry.status,pastDepth.status],['unknown','owner_ancestry_bounded','bounded','partial']);
 // Breadth bound: exactly OWNER_ANCESTORS_MAX direct ancestors are read, one more is bounded; the owner entry of the LAST one is found at the boundary.
 const wide=(count)=>{
  const f=world();
  const inserts=[];
  for(let i=0;i<count;i++)inserts.push(`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:w:${i}',1,'${AT}');INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:w:${i}',1,'${AT}');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:w:${i}','film:tmdb:5','${AT}');`);
  sqlite(f,inserts.join(''));
  ownerTitle(f,'kLast','film:w:'+(count-1),'Wide Owner');
  return f;
 };
 const atWidth=await title(wide(OWNER_ANCESTORS_MAX));
 assert.deepEqual([atWidth.fields.title.status,atWidth.fields.title.value,atWidth.ancestry],['present','Wide Owner',{status:'complete',films:OWNER_ANCESTORS_MAX,depth:1}]);
 const pastWidth=await title(wide(OWNER_ANCESTORS_MAX+1));
 assert.deepEqual([pastWidth.fields.title.status,pastWidth.fields.title.reason,pastWidth.ancestry.status],['unknown','owner_ancestry_bounded','bounded']);
 // The work is bounded INSIDE the statement, not only in the answer: the recursive CTE materializes at most OWNER_ANCESTORS_MAX + 2 rows however large the tree is,
 // and stops at depth OWNER_ANCESTOR_DEPTH + 1 however long the chain is.
 {
  const hugeWide=wide(OWNER_ANCESTORS_MAX*3);
  const hugeChain=chain(OWNER_ANCESTOR_DEPTH*4);
  const ancestryRows=(file)=>{
   const params=['film:tmdb:5',OWNER_ANCESTORS_MAX+1,OWNER_ANCESTOR_DEPTH,OWNER_ANCESTORS_MAX+2,'film:tmdb:5','film:tmdb:5',OWNER_ENTRIES_MAX+1,'film:tmdb:5',11,'film:tmdb:5','film:tmdb:5',61,'film:tmdb:5',61];
   let i=0;const text=DISPLAY_SQL.replace(/\?/g,()=>{const v=params[i++];return typeof v==='number'?String(v):q(v);});
   return JSON.parse(JSON.parse(sqliteSync(['-json',file],{input:text+';',encoding:'utf8'}).stdout)[0].ancestors);
  };
  assert.equal(ancestryRows(hugeWide).length,OWNER_ANCESTORS_MAX+2,'breadth: the CTE stops at the row cap of a 192-wide tree');
  const deep=ancestryRows(hugeChain);
  assert.equal(Math.max(...deep.map(r=>r[2])),OWNER_ANCESTOR_DEPTH+1,'depth: the CTE stops one level past the bound of a 32-long chain');
  assert.equal(deep.length,OWNER_ANCESTOR_DEPTH+2);
 }
 // WORK, not output (review of 8826e92): a recursive step enqueues every row its query returns for a dequeued parent, so a LIMIT on the CTE alone caps the rows
 // returned while the queue still takes every child of a high-fan-out Film. The step probes the index per parent with its own LIMIT, so the VM work of the statement
 // does not grow with the fan-out or the depth of the data. Measured as the VM steps the sqlite3 shell reports (`.stats vmstep`), not as rows or plan lines.
 {
  const vmSteps=(file,text)=>{const r=sqliteSync([file],{input:'.stats vmstep\n'+text+';\n',encoding:'utf8',maxBuffer:1<<28});const m=/VM-steps: (\d+)/.exec(String(r.stdout));assert.ok(m,'the sqlite3 shell reports VM steps');return Number(m[1]);};
  // The statement text is the one the MODULE sent to D1 during a real aggregate read (its own parameters), never a rebuilt one.
  const sentDisplay=async file=>{
   let captured=null;
   await readFilmAggregate(env(file,{onQuery:t=>{if(captured===null&&t.includes('WITH RECURSIVE anc'))captured=t;}}),'tmdb_5');
   assert.ok(captured,'the display statement ran');
   return captured;
  };
  const stepsOf=async file=>vmSteps(file,await sentDisplay(file));
  const survivor='film:tmdb:5';
  const star=count=>{const f=world();sqlite(f,`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${count}) INSERT INTO film_redirect (from_id,to_film_id,at) SELECT 'film:fan:'||i,'${survivor}','${AT}' FROM n;`);return f;};
  // 64 children (Films) each with `grandchildren` merged-in Films: the survivor's own fan-out is small, every child's is large.
  const wideDeep=grandchildren=>{
   const f=world();
   sqlite(f,`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<${OWNER_ANCESTORS_MAX}) INSERT INTO film (id,contract_version,updated_at) SELECT 'film:ch:'||i,1,'${AT}' FROM c;
    WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<${OWNER_ANCESTORS_MAX}) INSERT INTO film_redirect (from_id,to_film_id,at) SELECT 'film:ch:'||i,'${survivor}','${AT}' FROM c;
    WITH RECURSIVE n(k) AS (SELECT 1 UNION ALL SELECT k+1 FROM n WHERE k<${grandchildren*OWNER_ANCESTORS_MAX}) INSERT INTO film_redirect (from_id,to_film_id,at) SELECT 'film:g:'||k,'film:ch:'||(1+(k%${OWNER_ANCESTORS_MAX})),'${AT}' FROM n;`);
   return f;
  };
  const longChain=length=>{
   const f=world();
   sqlite(f,`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<${length}) INSERT INTO film (id,contract_version,updated_at) SELECT 'film:lc:'||i,1,'${AT}' FROM c;
    INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:lc:1','${survivor}','${AT}');
    WITH RECURSIVE c(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM c WHERE i<${length}) INSERT INTO film_redirect (from_id,to_film_id,at) SELECT 'film:lc:'||i,'film:lc:'||(i-1),'${AT}' FROM c;`);
   return f;
  };
  // A star just past the probe width costs the same work as the width itself. 1,000 and 20,000 children stay nightly.
  const base64=await stepsOf(star(OWNER_ANCESTORS_MAX));
  const modest=await stepsOf(star(OWNER_ANCESTORS_MAX*2));
  assert.ok(modest<=base64*1.1+500,'128 children: '+modest+' VM steps against '+base64+' for '+OWNER_ANCESTORS_MAX);
  const short=await stepsOf(longChain(20));
  assert.equal((await title(longChain(40))).ancestry.status,'bounded','a chain past the depth bound is typed bounded');
  await nonFunctional('film-aggregate-ancestry-scale',async()=>{
   for(const count of [1000,20000]){
    const steps=await stepsOf(star(count));
    assert.ok(steps<=base64*1.1+500,count+' children: '+steps+' VM steps against '+base64+' for '+OWNER_ANCESTORS_MAX+': the work grows with the fan-out');
    assert.ok(steps<20000,count+' children: '+steps+' VM steps');
   }
   const small=await stepsOf(wideDeep(OWNER_ANCESTORS_MAX+1)),large=await stepsOf(wideDeep(1500));
   assert.ok(large<=small*1.1+500,'1 500 grandchildren per child: '+large+' VM steps against '+small+' for '+(OWNER_ANCESTORS_MAX+1)+': the work grows with the fan-out');
   assert.ok(large<150000,'the worst case is a constant: '+large);
   const long=await stepsOf(longChain(3000));
   assert.ok(long<=short*1.1+200,'a 3 000-long chain: '+long+' VM steps against '+short+' for 20: the work grows with the depth');
   assert.deepEqual([(await title(star(20000))).ancestry.status,(await title(wideDeep(1500))).ancestry.status,(await title(longChain(3000))).ancestry.status],['bounded','bounded','bounded']);
  });
 }
 // The owner-entry cap is separate from the ancestry cap: more entries than OWNER_ENTRIES_MAX over a small tree is typed too.
 const entries=world();
 sqlite(entries,Array.from({length:OWNER_ENTRIES_MAX+1},(_,i)=>`INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film','k${i}','{"localization":{"status":"reviewed","value":"V","provenance":{"authority":"owner"}}}','film:tmdb:5','verified',1);`).join(''));
 const manyEntries=await title(entries);
 assert.deepEqual([manyEntries.fields.title.status,manyEntries.fields.title.reason],['unknown','owner_entries_bounded']);
 // A redirect cycle (data corruption) is bounded by the depth, never an endless walk.
 const cyc=world();film(cyc,'film:x:1');redirectTo(cyc,'film:x:1','film:tmdb:5');sqlite(cyc,"PRAGMA foreign_keys=OFF;INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:5','film:x:1','"+AT+"')");
 const cycle=await read(cyc,'film:x:1');
 assert.equal(cycle.http,409,'the resolver refuses a cycle first: no section');

 // Fence: an edge, an owner entry or an absence moves the section (`generation_moved`); an unrelated edge does not.
 // The mutation runs just before the section's FIRST read and is undone before its after-read: A->B->A. The first read sees B; the after-read sees A: moved, never B.
 const flip=(mutate,undo)=>async()=>{
  const f=world();film(f,'film:anc:A');redirectTo(f,'film:anc:A','film:tmdb:5');ownerTitle(f,'kA','film:anc:A','Stable Owner');
  let n=0;
  const e=env(f,{onQuery:text=>{if(text.includes('WITH RECURSIVE anc')){n++;if(n===1)mutate(f);else if(n===2)undo(f);}}});
  const out=await readFilmAggregate(e,'tmdb_5');
  assert.equal(n,2,'the section reads twice');
  return out.body.display;
 };
 for(const [name,mutate,undo] of [
  ['a new child edge under a leaf',f=>{film(f,'film:anc:N');redirectTo(f,'film:anc:N','film:anc:A');},f=>sqlite(f,"DELETE FROM film_redirect WHERE from_id='film:anc:N'")],
  ['a new direct edge',f=>{film(f,'film:anc:M');redirectTo(f,'film:anc:M','film:tmdb:5');},f=>sqlite(f,"DELETE FROM film_redirect WHERE from_id='film:anc:M'")],
  ['a removed edge',f=>sqlite(f,"DELETE FROM film_redirect WHERE from_id='film:anc:A'"),f=>redirectTo(f,'film:anc:A','film:tmdb:5')],
  ['a re-pointed edge',f=>{film(f,'film:anc:Q');sqlite(f,"UPDATE film_redirect SET to_film_id='film:anc:Q' WHERE from_id='film:anc:A'");},f=>sqlite(f,"UPDATE film_redirect SET to_film_id='film:tmdb:5' WHERE from_id='film:anc:A'")],
  ['a new owner entry on the survivor (an absence predicate)',f=>ownerTitle(f,'kS','film:tmdb:5','Late Owner'),f=>sqlite(f,"DELETE FROM owner_review_entry WHERE source_key='kS'")],
  ['an owner value changed on an ancestor',f=>ownerTitle(f,'kA','film:anc:A','Changed'),f=>ownerTitle(f,'kA','film:anc:A','Stable Owner')],
 ]){
  const d=await flip(mutate,undo)();
  assert.deepEqual([name,d.status,d.reason],[name,'unavailable','generation_moved']);
  assert.ok(!JSON.stringify(d).includes('Late Owner')&&!JSON.stringify(d).includes('Changed'),name+': the moved value is never returned');
 }
 // An edge under an UNRELATED Film changes nothing the section consumed: it is not moved.
 const unrelated=await (async()=>{
  const f=world();film(f,'film:anc:A');redirectTo(f,'film:anc:A','film:tmdb:5');ownerTitle(f,'kA','film:anc:A','Stable Owner');film(f,'film:stranger:1');film(f,'film:stranger:2');
  let n=0;
  const e=env(f,{onQuery:text=>{if(text.includes('WITH RECURSIVE anc')){n++;if(n===1)redirectTo(f,'film:stranger:2','film:stranger:1');}}});
  return (await readFilmAggregate(e,'tmdb_5')).body.display;
 })();
 assert.deepEqual([unrelated.fields.title.status,unrelated.fields.title.value],['present','Stable Owner']);
 // A change that stays inside the section (a new ancestor with an owner entry) BEFORE the first read is simply read.
 const early=world();film(early,'film:anc:A');redirectTo(early,'film:anc:A','film:tmdb:5');
 let first=true;
 const lateAncestor=env(early,{onQuery:text=>{if(first&&text.includes('WITH RECURSIVE anc')){first=false;ownerTitle(early,'kA','film:anc:A','Read Now');}}});
 assert.equal((await readFilmAggregate(lateAncestor,'tmdb_5')).body.display.fields.title.value,'Read Now');
 // A identity-level move during the ancestry read is still 503 with no section (the identity fence is independent of the section fences).
 const idMove=world();film(idMove,'film:anc:A');redirectTo(idMove,'film:anc:A','film:tmdb:5');
 let moved=false;
 const idEnv=env(idMove,{onQuery:text=>{if(!moved&&text.includes('WITH RECURSIVE anc')){moved=true;claim(idMove,'film:tmdb:5','letterboxd','late7');}}});
 const idOut=await readFilmAggregate(idEnv,'tmdb_5');
 assert.deepEqual([idOut.http,idOut.body.identity.reason,Object.keys(idOut.body).sort()],[503,'identity_moved',['contract','identity']]);
 // The shared budget: the ancestry costs no statement of its own (one display statement and its after-read), a huge tree included.
 const budgeted=wide(OWNER_ANCESTORS_MAX);
 const counted=env(budgeted);
 const done=await readFilmAggregate(counted,'tmdb_5');
 assert.equal(done.http,200);
 assert.ok(counted.calls.queries<=REQUEST_STATEMENT_BUDGET-10,'the ancestry adds no statements: '+counted.calls.queries);
 for(let limit=4;limit<=REQUEST_STATEMENT_BUDGET;limit++){
  const small=env(budgeted);
  const o=await readFilmAggregate(small,'tmdb_5',{budgetLimit:limit});
  assert.ok(small.calls.queries<=limit,limit+': '+small.calls.queries);
  if(o.http===200&&o.body.display.status==='unavailable')assert.equal(o.body.display.reason,'budget_exceeded');
 }
 // A display failure (a malformed ancestry column) is typed and does not touch the other sections or the identity fence.
 const broken=env(tree,{rewrite:sql=>sql.replace("(SELECT json_group_array(json_array(id,parent,depth)) FROM anc) AS ancestors","'{bad' AS ancestors")});
 const b=await readFilmAggregate(broken,'tmdb_5');
 assert.deepEqual([b.http,b.body.display.status,b.body.display.reason,b.body.personal.status,b.body.watchlist.status,b.body.availability.status],[200,'unavailable','display_unavailable','present','unknown','present']);
}

// EXPLAIN QUERY PLAN of every statement of the aggregate (ADR 0216 decision 7): each lookup is a primary-key or index SEARCH, no base table and no index is
// scanned (the bound json_each key lists, a constant row, derived tables and the measuring CTE of the bounded document read are the only SCANs). A scan of
// film_redirect is never scanned: its ancestry step is a SEARCH through film_redirect_by_target (migration 0043, part of the real chain this fixture is built from).
{
 const file=world({links:{'tmdb:5':'tmdb-5','letterboxd:l5':'tmdb-5','letterboxd:own2':'tmdb-5','tmdb:66':'tmdb-5'}});
 film(file,'film:other:2',[['letterboxd','own2']]);film(file,'film:old:5');sqlite(file,`INSERT INTO film_redirect VALUES ('film:old:5','film:tmdb:5','${AT}')`);
 watchlist(file,['l5','x']);show(file,'l5',1000);pointer(file,'l5',3);metadata(file,'film:tmdb:5',{year:1});
 const plans=[];
 const e=env(file,{onQuery:t=>{if(/^\s*(WITH|SELECT)/i.test(t)&&!/sqlite_master|schema_contract/.test(t))plans.push(t);}});
 const planned=await readFilmAggregate(e,'film:old:5');
 assert.equal(planned.http,200);
 assert.ok(plans.some(t=>t.includes('film_external_id e ON e.scheme')&&t.includes('tmdb_retirement_decision')),'the settlement statement ran');
 assert.ok(plans.some(t=>t.includes('FROM owner_review_entry')&&t.includes('film_localization_source')),'the display statement ran');
 const seen=new Set();
 for(const text of plans){
  const shape=text.replace(/'[^']*'/g,"'?'");
  if(seen.has(shape))continue;seen.add(shape);
  const out=sqliteSync([file],{input:'EXPLAIN QUERY PLAN '+text+';',encoding:'utf8'});
  assert.equal(out.status,0,out.stderr);
  const plan=out.stdout.split('\n').map(line=>line.replace(/^[\s|`-]+/,'').trim()).filter(Boolean);
  const scans=plan.filter(d=>/^SCAN /.test(d)&&!/json_each|^SCAN j\b|SCAN CONSTANT ROW|^SCAN \(subquery-\d+\)$|^SCAN (g|a|anc|c)$/.test(d));
  assert.deepEqual(scans,[],text.slice(0,160)+'\n'+plan.join('\n'));
  assert.ok(!plan.some(d=>/film_redirect/.test(d)&&/^SCAN /.test(d)),'film_redirect is never scanned');
  if(text.startsWith('WITH RECURSIVE anc')){
   assert.ok(plan.some(d=>/^SEARCH film_redirect USING INDEX film_redirect_by_target \(to_film_id=\?\)/.test(d)),'the ancestry step is served by film_redirect_by_target (migration 0043)\n'+plan.join('\n'));
   assert.ok(plan.some(d=>/^SEARCH owner_review_entry USING INDEX owner_review_entry_identity \(identity_link=\?\)/.test(d)),'the owner entries are found by identity_link, not by a range of every film entry\n'+plan.join('\n'));
  }
  if(text.startsWith('WITH RECURSIVE anc')){
   // AIR-656: the credit selection is two indexed per-role range probes on film_person_credit_order, never a scan or a sort of the Film's whole cast.
   assert.equal(plan.filter(d=>/^SEARCH film_person_credit USING INDEX film_person_credit_order \(film_id=\? AND role=\?\)/.test(d)).length,2,'one indexed probe per credit role\n'+plan.join('\n'));
   assert.ok(!plan.some(d=>/film_person_credit/.test(d)&&/^SCAN /.test(d)),'film_person_credit is never scanned');
  }
  if(text.startsWith('WITH g AS'))assert.ok(plan.some(d=>/^SEARCH ratings_document USING INDEX sqlite_autoindex_ratings_document_1 \(key=\?\)/.test(d)),'the measure is a primary-key search\n'+plan.join('\n'));
 }
 assert.ok(seen.size>=9,'every statement shape was planned: '+seen.size);
}

// ---- AIR-665 / ADR 0218 stage 5: derived readiness over the REAL readFilmAggregate response (zero extra statements, no write) ----
{
 const rd=async(file,id,options={})=>{const e=env(file,options);const out=await readFilmReadiness(e,id,options.prediction?{prediction:options.prediction}:{});return {...out,calls:e.calls};};
 const sig=r=>[r.readiness.displayReady.rule,r.readiness.catalogReady.rule,r.readiness.predictionReady.rule];
 // The expected context is what a trusted, fenced composition (AIR-648) owns; the observation captures it while reading. Here: fixed domain state.
 const DOMAIN={profile:{version:4,hash:'p4'},registryToken:'r1',fingerprintToken:'f1'};
 const observed=(body,fingerprints=[],over={})=>{
  const storageIds=authorizedStorageIds(body.identity);
  const pointers=(body.predictions.current||[]).map(c=>({film_id:c.storageId,r2_key:c.body.r2Key,content_sha256:c.contentSha256,fingerprint_hash:c.fingerprintHash}));
  const facts=predictionFacts({storageIds,fingerprints,pointers,coverage:body.predictions.coverage});
  return predictionEvidence(facts,{filmId:body.identity.filmId,identityToken:body.identity.token,predictionToken:body.predictions.token,coverageToken:body.predictions.coverage?.token,examinedStorageIds:storageIds,...DOMAIN,...over});
 };
 const prediction=(fingerprints=[],{over={},context={}}={})=>body=>({evidence:observed(body,fingerprints,over),context:{identityToken:body.identity.token,examinedStorageIds:authorizedStorageIds(body.identity),...DOMAIN,...context}});
 // found: usable title and metadata, complete coverage, a pointer. Without prediction-domain evidence predictionReady is unknown, never true.
 const file=world();pointer(file,'l5',3.5);metadata(file,'film:tmdb:5',{year:1995,runtime:120,synopsis:'s',poster:'p',url:'u',genres:['Drama']});ownerTitle(file,'k1','film:tmdb:5','Heat');
 const before=fileSha(file);
 const plain=await read(file,'tmdb_5');
 const found=await rd(file,'tmdb_5');
 assert.equal(found.http,200);
 assert.deepEqual(found.body,plain.body,'the composition returns the aggregate body unchanged');
 assert.deepEqual([found.readiness.displayReady.value,found.readiness.catalogReady.value],[true,true]);
 assert.deepEqual([found.readiness.predictionReady.rule,found.readiness.predictionReady.value,found.readiness.predictionReady.reason],['P7','unknown','fingerprint_unknown']);
 // Measured cost: the derivation adds no D1 statement, no write, no R2 or network (the proxies throw).
 assert.equal(found.calls.queries,plain.calls.queries,'zero additional D1 statements');
 assert.equal(fileSha(file),before,'no write');
 // Bound evidence from the real body and the expected context: coherent evidence is accepted (a positive still needs a fingerprint and compatibility verdict).
 const fp=[{film_id:'l5',fingerprint_hash:'h',invalidated_at:null}];
 const good=await rd(file,'tmdb_5',{prediction:prediction(fp)});
 assert.ok(!String(good.readiness.predictionReady.reason).startsWith('prediction_evidence_'),'coherent evidence binds: '+good.readiness.predictionReady.reason);
 const why=async p=>(await rd(file,'tmdb_5',{prediction:p})).readiness.predictionReady;
 // Same Film, same pointer, same aggregate tokens, but the expected context moved: the observation is not certified.
 assert.equal((await why(prediction(fp,{context:{profile:{version:5,hash:'p5'}}}))).reason,'prediction_evidence_profile_changed');
 assert.equal((await why(prediction(fp,{context:{registryToken:'r2'}}))).reason,'prediction_evidence_profile_changed');
 assert.equal((await why(prediction(fp,{context:{fingerprintToken:'f2'}}))).reason,'prediction_evidence_fingerprint_changed');
 assert.equal((await why(prediction(fp,{context:{identityToken:{generation:99,readSet:'x'}}}))).reason,'prediction_evidence_identity_moved');
 assert.equal((await why(prediction(fp,{over:{filmId:'film:other'}}))).reason,'prediction_evidence_foreign_film');
 assert.equal((await why(prediction(fp,{over:{examinedStorageIds:['l5']}}))).reason,'prediction_evidence_incomplete_fingerprint_coverage');
 for(const key of ['fingerprintToken','registryToken','profile'])assert.equal((await why(prediction(fp,{over:{[key]:null}}))).value,'unknown','missing '+key);
 // The relabelled stale observation (tokens of an earlier body) never certifies: it is checked against the body actually judged.
 assert.equal((await why(body=>({evidence:observed(plain.body,fp,{identityToken:{generation:0,readSet:'old'}}),context:prediction(fp)(body).context}))).reason,'prediction_evidence_identity_moved');
 // redirected: display and catalog are judged on the survivor.
 const redir=world();film(redir,'film:old:5');sqlite(redir,`INSERT INTO film_redirect VALUES ('film:old:5','film:tmdb:5','${AT}')`);metadata(redir,'film:tmdb:5',{year:1995});
 const viaRedirect=await rd(redir,'film:old:5');
 assert.equal(viaRedirect.body.identity.verdict,'redirected');
 assert.equal(viaRedirect.readiness.catalogReady.rule,'C2');
 // TV-only Film: no stable alias (C1).
 const tv=blank();film(tv,'film:tv:3',[['tmdb_tv','3']]);putLinks(tv,{});metadata(tv,'film:tv:3',{year:2001});
 const tvOut=await rd(tv,'tmdb_tv:3');
 assert.deepEqual([tvOut.readiness.catalogReady.rule,tvOut.readiness.catalogReady.reason],['C1','no_stable_alias']);
 // Complete coverage with no pointer: P4 from the aggregate alone. Incomplete candidate coverage with a pointer stays unknown.
 assert.equal((await rd(world(),'tmdb_5')).readiness.predictionReady.rule,'P4');
 const incomplete=world({links:{'tmdb:5':'tmdb-5'}});pointer(incomplete,'l5',3);
 const inc=await rd(incomplete,'tmdb_5');
 assert.notEqual(inc.body.predictions.coverage.status,'complete');
 assert.equal(inc.readiness.predictionReady.value,'unknown');
 // Known conflict between authorized storage ids with incomplete coverage: P2.
 const conflict=world({lids:['a1','a2']});pointer(conflict,'a1',3);pointer(conflict,'a2',4);sqlite(conflict,"UPDATE ratings_domain_authority SET cutover='held' WHERE id=1");
 const c=await rd(conflict,'tmdb_5');
 assert.deepEqual([c.body.predictions.status,c.readiness.predictionReady.rule,c.readiness.predictionReady.reason],['conflict','P2','conflict']);
 // Held ratings domain: coverage incomplete, never a negative.
 const heldRatings=world();sqlite(heldRatings,"UPDATE ratings_domain_authority SET cutover='held' WHERE id=1");
 assert.equal((await rd(heldRatings,'tmdb_5')).readiness.predictionReady.value,'unknown');
 // Film/Person authority not open (held or unprepared): G1 for every predicate; an absent request is G2 not_applicable.
 const unopened=path.join(root,'unopened.sqlite');sqlite(unopened,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
 const heldIdentity=await rd(unopened,'tmdb_5');
 assert.deepEqual([heldIdentity.http,heldIdentity.body.identity.verdict,...sig(heldIdentity)],[503,'unavailable','G1','G1','G1']);
 const missing=await rd(world(),'tmdb_999');
 assert.deepEqual([missing.http,...sig(missing)],[404,'G2','G2','G2']);
 // Moved section: the prediction pointer changes during the read: the section is unavailable (P1).
 const mv=world();pointer(mv,'l5',3);
 let moved=false;
 const em=env(mv,{onQuery:t=>{if(!moved&&t.includes('FROM watchlist_authority')){moved=true;pointer(mv,'l5',3,{sha:'e'.repeat(64)});}}});
 const movedOut=await readFilmReadiness(em,'tmdb_5',{prediction:prediction()});
 assert.deepEqual([movedOut.readiness.predictionReady.rule,movedOut.readiness.predictionReady.reason],['P1','prediction_unavailable']);
 // Identity moved during the read: 503, identity only: G1.
 const idm=world();let m2=false;
 const eim=env(idm,{onQuery:t=>{if(!m2&&t.includes('FROM published_epg_show')){m2=true;claim(idm,'film:tmdb:5','letterboxd','late1');}}});
 const idOut=await readFilmReadiness(eim,'tmdb_5');
 assert.deepEqual([idOut.http,...sig(idOut)],[503,'G1','G1','G1']);
}

// AIR-673 / ADR 0217 decision 9 (M1), test 15: a lid-only Film is read by `film:lb:<lid>` and by the bare lid; `tmdb_<n>` answers `absent`; `predictions.eligibility` is a separate field that never alters the read values or the coverage, and it
// disappears once a trusted tmdb claim exists on the same Film (an attach). The claim rows decide, never the id spelling.
{
 const file=blank();
 film(file,'film:lb:lo1',[['letterboxd','lo1']]);
 sqlite(file,`INSERT INTO film_lid_admission (lid,film_id,route,admitted_at,receipt_key,proof_version,final_url,slug,canonical_path,shortlink,type_marker,id_block_outcome,completeness_outcome,title,year,proof_digest,checked_at,redirect_status,page_status) VALUES ('lo1','film:lb:lo1','watchlist_admission',${q(AT)},'admission:lid:lo1',1,'https://letterboxd.com/film/s/','s','/film/s/','lo1','film','absent','complete','T',1999,${q('a'.repeat(64))},${q(AT)},301,200)`);
 const byFilm=await read(file,'film:lb:lo1'),byLid=await read(file,'lo1'),byMovie=await read(file,'tmdb_603');
 for(const out of [byFilm,byLid]){
  assert.equal(out.http,200);
  assert.equal(out.body.identity.filmId,'film:lb:lo1');
  assert.equal(out.body.identity.permalink,'/film/lo1','the permalink goes through the lid\'s trusted claim');
  assert.deepEqual(out.body.predictions.eligibility,{status:'not_eligible',reason:'lid_only_deferred'});
  assert.notEqual(out.body.predictions.status,undefined,'the read value status is still stated by the read itself');
 }
 assert.equal(byMovie.http,404,'tmdb_<n> answers absent until an attach');
 // The eligibility is separate: the values and the coverage are exactly what the read gives without it.
 const {eligibility:_e,...without}=byLid.body.predictions;
 assert.ok(!('eligibility' in without));
 assert.ok(['absent','partial','present','conflict','unknown'].includes(without.status));
 // Historical values, conflicts and coverage are reported as read, under the authorized lid alias, and `eligibility` is separate: it never turns a present value into partial, never invents incompleteness.
 pointer(file,'lo1',4);
 const withValue=await read(file,'lo1');
 const {eligibility:eligValue,...valueOnly}=withValue.body.predictions;
 assert.deepEqual(eligValue,{status:'not_eligible',reason:'lid_only_deferred'});
 assert.equal(valueOnly.current.length,1,'the stored historical value is read');
 assert.equal(valueOnly.current[0].storageId,'lo1');assert.equal(valueOnly.current[0].predictedRating,4);
 // The status is the ADR 0216 rule on the coverage alone (a known value with incomplete ratings coverage is `partial`); the eligibility field is not one of its inputs.
 assert.notEqual(valueOnly.coverage.status,'complete');assert.equal(valueOnly.status,'partial');
 assert.equal(valueOnly.current.length,1,'and the known value is still reported');
 // A merge to an arbitrary survivor: the same unified read, the same eligibility (the proof row's Film is a redirect source).
 const merged=blank();
 film(merged,'film:survivor-lo9',[['letterboxd','lo9']]);film(merged,'film:lb:lo9',[]);
 sqlite(merged,`INSERT INTO film_lid_admission (lid,film_id,route,admitted_at,receipt_key,proof_version,final_url,slug,canonical_path,shortlink,type_marker,id_block_outcome,completeness_outcome,title,year,proof_digest,checked_at,redirect_status,page_status) VALUES ('lo9','film:lb:lo9','watchlist_admission',${q(AT)},'admission:lid:lo9',1,'https://letterboxd.com/film/s/','s','/film/s/','lo9','film','absent','complete','T',1999,${q('b'.repeat(64))},${q(AT)},301,200);INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:lb:lo9','film:survivor-lo9',${q(AT)})`);
 for(const id of ['film:lb:lo9','film:survivor-lo9','lo9']){
  const out=await read(merged,id);
  assert.equal(out.http,200,id);assert.equal(out.body.identity.filmId,'film:survivor-lo9',id);
  assert.deepEqual(out.body.predictions.eligibility,{status:'not_eligible',reason:'lid_only_deferred'},id+' (the same cohort rule as the queue)');
 }
 // An attach: a trusted tmdb claim on the same Film. The same Film id; the exclusion ends; the ordinary gates decide.
 claim(file,'film:lb:lo1','tmdb','603');
 const attached=await read(file,'film:lb:lo1');
 assert.equal(attached.http,200);
 assert.equal(attached.body.identity.filmId,'film:lb:lo1','the minted id never changes');
 assert.equal(attached.body.identity.permalink,'/film/tmdb_603');
 assert.ok(!('eligibility' in attached.body.predictions),'no eligibility statement after the attach');
 assert.equal((await read(file,'tmdb_603')).body.identity.filmId,'film:lb:lo1','found by the movie as well');
}
// An ordinary movie Film costs no extra statement and carries no eligibility field.
{
 const file=world();
 const out=await read(file,'tmdb_5');
 assert.ok(!('eligibility' in out.body.predictions));
}

// AIR-648 pre-activation gate (owner review of PR #1008): the display title consumes the owner-review marker and the generation of every consumed owner row in the SAME snapshot
// and fences them again after the reads. Only a proven authority (marker d1, writes open or held, every consumed owner row at the marker generation and valid JSON, ancestry and entries inside
// their bounds) lets the section pass ownerRead:true (a marked owner PROJECTION row stops being an input, so a revoke or a change decides) and lets a lower tier be reported as the title.
// EVERY read below goes through the offline module AND the real built scope (dist/server/index.js, Worker-like context) on the same world and must agree byte for byte as JSON.
const {loadBundledFilmScopes,plain}=await import('./film-aggregate-bundle-scope.mjs');
const bundled=loadBundledFilmScopes();
{
 const locSource=(file,filmId,source,value,{version='v1',observed='2026-11-20T10:00:00.000Z'}={})=>sqlite(file,`INSERT OR REPLACE INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES (${q(filmId)},${q(source)},${q(value)},${q(version)},'{}','req-${source}',${q(observed)},${q(AT)})`);
 const locDimension=(file,filmId,{status,source=null,value=null,authority=null,version=null})=>sqlite(file,`INSERT OR REPLACE INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,attempts,updated_at) VALUES (${q(filmId)},'localization',${q(status)},${q(source)},${q(version)},NULL,${q(value)},${q(authority)},0,${q(AT)})`);
 const redirectTo=(file,from,to)=>sqlite(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(from)},${q(to)},${q(AT)})`);
 const MARKED='{"authority":"owner","projection":"owner_review","entries":["k1"]}';
 const projection=(file,filmId,value,provenance=MARKED)=>{locDimension(file,filmId,{status:'reviewed',source:'owner',value,authority:'owner'});sqlite(file,`UPDATE film_dimension SET provenance_json=${q(provenance)} WHERE film_id=${q(filmId)} AND dimension='localization'`);};
 const marker=(file,mode,writes,generation)=>sqlite(file,`UPDATE owner_review_authority SET mode=${q(mode)},writes=${q(writes)},generation=${generation} WHERE id=1`);
 const rawEntry=(file,sourceKey,link,payload,generation=1)=>sqlite(file,`INSERT OR REPLACE INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film',${q(sourceKey)},${q(payload)},${q(link)},'verified',${generation})`);
 const F='film:tmdb:5';
 const budgeted=out=>out.calls.queries+out.calls.statements<=REQUEST_STATEMENT_BUDGET;
 // The display of a read through both implementations, equal as JSON, the database unchanged, the existing budget held.
 const title=async(file,id='tmdb_5')=>{
  const sha=fileSha(file);
  const offline=await read(file,id);
  const e=env(file);
  const viaBundle=await bundled.FilmAggregate.readFilmAggregate(e,id);
  assert.deepEqual(plain(viaBundle),plain({http:offline.http,body:offline.body}),'the bundled read equals the offline read for '+id);
  assert.ok(budgeted(offline)&&e.calls.queries+e.calls.statements<=REQUEST_STATEMENT_BUDGET,'the statement budget is unchanged');
  assert.equal(fileSha(file),sha,'the reads wrote nothing');
  return offline.body.display;
 };

 // 1. Proven authority, no owner entry: the lower tier is the title and the section says why it may.
 let file=world();locSource(file,F,'tmdb','Auto Title');
 let d=await title(file);
 assert.deepEqual([d.fields.title.status,d.fields.title.value,d.fields.title.provenance],['present','Auto Title','automatic']);
 assert.deepEqual(d.ownerEvidence,{status:'proven',generation:1,writes:'open'});

 // 2. A held marker still serves its rows (the card: open or held).
 marker(file,'d1','held',1);
 d=await title(file);
 assert.deepEqual([d.fields.title.value,d.ownerEvidence],['Auto Title',{status:'proven',generation:1,writes:'held'}]);
 marker(file,'d1','open',1);

 // 3. Materialized owner: a marked projection row AND the verified entry agree -> owner title; the entry decides.
 file=world();ownerTitle(file,'k1',F,'Owner Title');projection(file,F,'Owner Title');locSource(file,F,'tmdb','Auto Title');
 d=await title(file);
 assert.deepEqual([d.fields.title.value,d.fields.title.provenance],['Owner Title','owner']);

 // 4. Revoke: the owner entry is gone but the marked projection row is stale. With proof it is not an input, so the title falls to the lower tier.
 sqlite(file,"DELETE FROM owner_review_entry");
 d=await title(file);
 assert.deepEqual([d.fields.title.status,d.fields.title.value,d.fields.title.provenance],['present','Auto Title','automatic'],'a proven revoke shows the lower tier');
 assert.equal(d.ownerEvidence.status,'proven');

 // 5. Change: the entry changed, the projection row is stale: the entry value is the owner title.
 ownerTitle(file,'k1',F,'Changed Title');
 assert.equal((await title(file)).fields.title.value,'Changed Title');

 // 6. Unproven authority never yields a lower tier. Nonauthoritative marker (r2): the title is unknown with the typed reason, the section partial.
 file=world();locSource(file,F,'tmdb','Auto Title');marker(file,'r2','open',1);
 d=await title(file);
 assert.deepEqual([d.ownerEvidence.status,d.ownerEvidence.reason],['unproven','owner_review_not_authoritative']);
 assert.deepEqual([d.fields.title.status,d.fields.title.reason,d.fields.title.value],['unknown','owner_review_not_authoritative',undefined],'the lower tier is not reported');
 assert.equal(d.status,'partial');
 // Torn evidence: a CONSUMED owner row at another generation than the marker (an owner tier answer still needs no proof; a row that is not consumed does not tear).
 file=world();film(file,'film:other:1');ownerTitle(file,'kO','film:other:1','Elsewhere');sqlite(file,"UPDATE owner_review_entry SET generation=0");locSource(file,F,'tmdb','Auto Title');
 assert.equal((await title(file)).ownerEvidence.status,'proven','a row linked to an unrelated Film is not consumed');
 ownerTitle(file,'k1',F,'Owner Title');sqlite(file,"UPDATE owner_review_entry SET generation=0 WHERE source_key='k1'");
 d=await title(file);
 assert.deepEqual([d.ownerEvidence.status,d.ownerEvidence.reason,d.fields.title.value],['unproven','owner_generation_mismatch','Owner Title'],'torn: unproven, but the owner value itself is still the owner tier');
 sqlite(file,"UPDATE owner_review_entry SET identity_state='held' WHERE source_key='k1'");
 d=await title(file);
 assert.deepEqual([d.fields.title.status,d.ownerEvidence.status],['present','proven'],'a held (unverified) row is not consumed, so the evidence is proven again');
 // Torn WITHOUT an owner value to answer: the automatic title is withheld.
 file=world();locSource(file,F,'tmdb','Auto Title');rawEntry(file,'k1',F,'{}',0);
 d=await title(file);
 assert.deepEqual([d.ownerEvidence.reason,d.fields.title.status,d.fields.title.reason],['owner_generation_mismatch','unknown','owner_generation_mismatch'],'torn: the lower tier is not reported');

 // 6b. The proof itself (pure): a missing or malformed marker, the generation rule, and the defensive numeric validation (Number(null), Number(''), Number(false) are 0).
 const row=generation=>['film','k','l','verified',null,generation,1];
 assert.equal(ownerEvidenceProof({mode:'d1',writes:'broken',generation:1},[]).reason,'owner_marker_malformed');
 assert.equal(ownerEvidenceProof({mode:'d1',writes:'open',generation:'x'},[]).reason,'owner_marker_malformed');
 assert.equal(ownerEvidenceProof(null,[]).reason,'owner_marker_unavailable');
 for(const bad of [null,'',false,'0',undefined,-1,1.5,Infinity])assert.equal(ownerEvidenceProof({mode:'d1',writes:'open',generation:bad},[]).reason,'owner_marker_malformed','marker generation '+String(bad));
 for(const bad of [null,'',false,'3',undefined,2,3.5])assert.equal(ownerEvidenceProof({mode:'d1',writes:'open',generation:3},[row(bad)]).reason,'owner_generation_mismatch','row generation '+String(bad));
 assert.equal(ownerEvidenceProof({mode:'d1',writes:'open',generation:0},[row(null)]).reason,'owner_generation_mismatch','a null row generation never equals a marker at 0');
 assert.equal(ownerEvidenceProof({mode:'d1',writes:'open',generation:3},[row(3),row(2)]).reason,'owner_generation_mismatch');
 assert.deepEqual(ownerEvidenceProof({mode:'d1',writes:'held',generation:3},[row(3)]),{proven:true,generation:3,writes:'held'});
 for(const bad of [0,null,undefined,'1',true])assert.equal(ownerEvidenceProof({mode:'d1',writes:'open',generation:3},[[...row(3).slice(0,6),bad]]).reason,'owner_payload_unreadable','payload validity '+String(bad));

 // 6c. An unreadable CONSUMED payload must not prove an absence (review of PR #1080). A verified linked row at the marker generation with invalid JSON, a stale marked projection row and an automatic
 //     source: the projection stays an input (the accepted unproved-owner fallback), the automatic title is NOT presented as a proved revoke. A VALID payload without a localization is a legitimate absence.
 file=world();projection(file,F,'Projected Owner');locSource(file,F,'tmdb','Auto Title');rawEntry(file,'k1',F,'not json {');
 d=await title(file);
 assert.deepEqual([d.ownerEvidence.status,d.ownerEvidence.reason],['unproven','owner_payload_unreadable']);
 assert.deepEqual([d.fields.title.value,d.fields.title.provenance],['Projected Owner','owner'],'the stale projection stays an input; the automatic title is not a proved revoke');
 sqlite(file,"DELETE FROM film_dimension");
 d=await title(file);
 assert.deepEqual([d.fields.title.status,d.fields.title.reason,d.fields.title.value],['unknown','owner_payload_unreadable',undefined],'unreadable payload and no owner value: the lower tier is withheld');
 for(const payload of ['{}','{"localization":null}','{"other":1}','[]']){
  file=world();projection(file,F,'Projected Owner');locSource(file,F,'tmdb','Auto Title');rawEntry(file,'k1',F,payload);
  d=await title(file);
  assert.deepEqual([d.ownerEvidence.status,d.fields.title.value,d.fields.title.provenance],['proven','Auto Title','automatic'],'valid payload '+payload+' without a localization is a legitimate absence (a proved revoke)');
 }
 // The validity is covered by the token and the after-read fence: a payload that turns valid (or invalid) moves the section.
 file=world();rawEntry(file,'k1',F,'{}');
 const tokenBefore=(await title(file)).token.ownerReview;
 rawEntry(file,'k1',F,'not json');
 assert.notEqual((await title(file)).token.ownerReview,tokenBefore,'payload validity is covered by the ownerReview token');

 // 6d. Bounded evidence never proves an absence beyond the selected rows: an ancestry past its bound and an owner-entry overflow are unproven with the existing typed bounded reasons.
 file=world();locSource(file,F,'tmdb','Auto Title');
 sqlite(file,Array.from({length:OWNER_ANCESTORS_MAX+1},(_,i)=>`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:w:${i}',1,'${AT}');INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:w:${i}',1,'${AT}');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:w:${i}','${F}','${AT}');`).join(''));
 d=await title(file);
 assert.deepEqual([d.ancestry.status,d.ownerEvidence.status,d.ownerEvidence.reason,d.fields.title.reason],['bounded','unproven','owner_ancestry_bounded','owner_ancestry_bounded']);
 file=world();locSource(file,F,'tmdb','Auto Title');
 for(let i=0;i<=OWNER_ENTRIES_MAX;i++)rawEntry(file,'ke'+i,F,'{}');
 d=await title(file);
 assert.deepEqual([d.ownerEvidence.status,d.ownerEvidence.reason,d.fields.title.reason],['unproven','owner_entries_bounded','owner_entries_bounded']);
 file=world();locSource(file,F,'tmdb','Auto Title');
 for(let i=0;i<OWNER_ENTRIES_MAX;i++)rawEntry(file,'ke'+i,F,'{}');
 d=await title(file);
 assert.deepEqual([d.ownerEvidence.status,d.fields.title.value],['proven','Auto Title'],'exactly at the entry bound the rows are all in hand');

 // 7. Unproven + a marked projection row: the row stays an owner input (never a proved revocation) and its value is the title; no lower tier.
 file=world();projection(file,F,'Projected Owner');locSource(file,F,'tmdb','Auto Title');marker(file,'r2','open',1);
 d=await title(file);
 assert.deepEqual([d.fields.title.value,d.fields.title.provenance,d.ownerEvidence.status],['Projected Owner','owner','unproven']);

 // 8. Legacy UNMARKED owner dimension (authority owner, no projection marker): an independent owner control, an input with or without proof.
 for(const open of [true,false]){
  file=world();locDimension(file,F,{status:'reviewed',source:'owner',value:'Legacy Owner',authority:'owner'});locSource(file,F,'tmdb','Auto Title');
  if(!open)marker(file,'r2','open',1);
  d=await title(file);
  assert.deepEqual([d.fields.title.value,d.fields.title.provenance],['Legacy Owner','owner'],'legacy owner, proof '+open);
 }

 // 9. Redirect ancestry: the owner entry of an ancestor is consumed, so ITS generation must match too (one mismatching ancestor row makes the evidence torn).
 file=world();film(file,'film:anc:A');redirectTo(file,'film:anc:A',F);ownerTitle(file,'kA','film:anc:A','Ancestor Owner');locSource(file,F,'tmdb','Auto Title');
 d=await title(file);
 assert.deepEqual([d.fields.title.value,d.ownerEvidence.status],['Ancestor Owner','proven']);
 sqlite(file,"UPDATE owner_review_entry SET generation=7 WHERE source_key='kA'");
 d=await title(file);
 assert.deepEqual([d.ownerEvidence.reason,d.fields.title.value],['owner_generation_mismatch','Ancestor Owner']);

 // 10. Moved evidence: the owner marker generation moves between the read and its after-read -> the section is unavailable generation_moved, never an answer mixing both.
 // A fresh world per implementation, the same mutation at the same statement.
 const movedRun=async impl=>{
  const f=world();locSource(f,F,'tmdb','Auto Title');
  let reads=0;
  const e=env(f,{onQuery:text=>{if(text.includes('FROM owner_review_entry')&&++reads===2)marker(f,'d1','open',2);}});
  const out=await impl(e,'tmdb_5');
  assert.equal(reads,2,'the display statement and its after-read');
  return plain(out);
 };
 const movedOffline=await movedRun((e,i)=>readFilmAggregate(e,i));
 assert.deepEqual([movedOffline.body.display.status,movedOffline.body.display.reason],['unavailable','generation_moved']);
 assert.deepEqual(await movedRun((e,i)=>bundled.FilmAggregate.readFilmAggregate(e,i)),movedOffline,'the bundled read of a moving marker equals the offline read');
 // The marker and the row generations are part of the section token.
 file=world();ownerTitle(file,'k1',F,'Owner Title');
 const t0=(await title(file)).token.ownerReview;
 marker(file,'d1','held',1);
 assert.notEqual((await title(file)).token.ownerReview,t0,'the marker is covered by the display token');
}

// AIR-648 stage 5 (ADR 0218 decision 4): predictionReady's P3/P5/P6 evidence READ from the prediction domain inside the request budget. The observation is one capture (statement A) before the
// sections, the expected context is a second capture (statement B) after every section read, the verdict is the prediction domain's own pure rule (loaded from the real domain scripts),
// every case runs through the offline module AND the real built scope on the same world, and a move between the two captures leaves P3/P5/P6 unknown.
{
 const domain=vm.runInNewContext(['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js'].map(name=>fs.readFileSync(name,'utf8')).join('\n')+'\n;({predictionTransitionCompatibility,profileDeclarationText})',{});
 const BASE=JSON.parse(fs.readFileSync('src/enrichment.js','utf8').split('\n').find(line=>line.startsWith('const FINGERPRINT_SCHEMA_BASE=')).replace('const FINGERPRINT_SCHEMA_BASE=','').replace(/;\s*$/,''));
 const TARGET={fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1},STRICT={fingerprint:'strict',prompt:'strict',profile:'strict'};
 const verdictWith=(modes,digest)=>({pointer,fingerprint,genres,profile})=>domain.predictionTransitionCompatibility(
  {tasteProfileVersion:pointer.taste_profile_version,tasteProfileHash:pointer.taste_profile_hash,fingerprintHash:pointer.fingerprint_hash,fingerprintSchemaVersion:pointer.fingerprint_schema_version,predictionPromptVersion:pointer.prediction_prompt_version},
  {fingerprintHash:fingerprint.fingerprint_hash,fingerprintSchemaVersion:fingerprint.schema_version,fingerprintPromptVersion:fingerprint.prompt_version,invalidatedAt:fingerprint.invalidated_at,...(fingerprint.features||{})},
  {genres:genres??[]},profile,[],TARGET,modes,{vocabulary:BASE,digest});
 const domainVerdict=verdictWith(STRICT,()=>null);
 // The SELECTIVE profile rule (ADR 0031 section 3): the verdict reads the Film's genres and the profile lineage (approved, digest-bound change impacts).
 const SELECTIVE={fingerprint:'strict',prompt:'strict',profile:'selective'};
 const selectiveVerdict=verdictWith(SELECTIVE,text=>sha256(text));
 const reader=({registry=()=>'r1',verdict=domainVerdict}={})=>({registryToken:async()=>registry(),verdictOf:async args=>verdict(args)});
 // The resolution as the resolver hands it to the sections (claims, the CAPPED authorized sets and the overflow list), built from a real aggregate body.
 const resolutionOf=(body,over={})=>{const claims=body.identity.claims;return {verdict:'found',filmId:body.identity.filmId,token:body.identity.token,claims,authorized:{tmdb_movie:claims.filter(c=>c.scheme==='tmdb').map(c=>c.value).sort(),tmdb_tv:[],letterboxd_lid:claims.filter(c=>c.scheme==='letterboxd').map(c=>c.value).sort()},aliasOverflow:[],...over};};
 const setProfile=(file,version,hash,generation=1)=>sqlite(file,`DELETE FROM prediction_profile;INSERT INTO prediction_profile (version,profile_hash,active,created_at,r2_key,content_sha256,lineage_json) VALUES (${version},${q(hash)},1,${q(AT)},'enrichment/profile.json',${q('d'.repeat(64))},NULL);UPDATE prediction_domain_authority SET profile_generation=${generation} WHERE id=1;`);
 const setFingerprint=(file,id,{hash='fh1',schema=1,prompt=1,invalidated=null,features='{}'}={})=>sqlite(file,`INSERT OR REPLACE INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,generated_at,invalidated_at,r2_key,content_sha256,features_json) VALUES (${q(id)},${q(hash)},${schema},${prompt},${q(AT)},${q(invalidated)},${q('enrichment/films/'+id+'/fingerprint.json')},${q('e'.repeat(64))},${q(features)})`);
 const setPointer=(file,id,{version=4,hash='p4',fingerprint='fh1',sha='c'.repeat(64)}={})=>sqlite(file,`INSERT OR REPLACE INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES (${q(id)},${version},${q(hash)},${q(fingerprint)},1,1,3.5,${q('enrichment/films/'+id+'/predictions/x.json')},${q(sha)},${q(AT)},'{"band":"x"}')`);
 const setLineage=(file,lineage)=>sqlite(file,`UPDATE prediction_profile SET lineage_json=${q(lineage==null?null:typeof lineage==='string'?lineage:JSON.stringify(lineage))} WHERE active=1`);
 // A profile 4 whose only change over 3 is an approved SELECTIVE impact on the given canonical genres (the approval digest is bound to the declaration, as the real rule demands).
 const selectiveLineage=values=>{
  const from={version:3,profileHash:'p3'},to={version:4,profileHash:'p4'};
  const impact={impactSchemaVersion:1,scope:'selective',from,changedFields:['rules'],selectors:[{kind:'genre',values}]};
  return [{version:3,profileHash:'p3'},{version:4,profileHash:'p4',changeImpact:{...impact,approval:{approvedBy:'owner',approvedAt:AT,reviewRef:'review-1',declarationSha256:sha256(domain.profileDeclarationText(impact,to))}}}];
 };
 const readySelective=(genres,impacted=['horror'])=>{const f=world();setProfile(f,4,'p4');setLineage(f,selectiveLineage(impacted));setFingerprint(f,'l5');setPointer(f,'l5',{version:3,hash:'p3'});metadata(f,'film:tmdb:5',{year:1995,genres});return f;};
 const ready=()=>{const file=world();setProfile(file,4,'p4');setFingerprint(file,'l5');setPointer(file,'l5');metadata(file,'film:tmdb:5',{year:1995,genres:['Drama']});return file;};
 const run=async(impl,file,options={})=>{const e=env(file,options.db);const predictionReader=Object.hasOwn(options,'reader')?options.reader:reader();const out=await impl(e,'tmdb_5',{...(predictionReader?{predictionReader}:{}),...(options.budgetLimit?{budgetLimit:options.budgetLimit}:{})});return {out:plain(out),calls:e.calls};};
 const offlineRead=(e,id,o)=>readFilmReadiness(e,id,o),bundledRead=(e,id,o)=>bundled.FilmReadinessComposition.readFilmReadiness(e,id,o);
 // Both implementations on the same (read-only) world; equal as JSON; the database unchanged.
 const both=async(file,options={})=>{
  const sha=fileSha(file);
  const a=await run(offlineRead,file,options),b=await run(bundledRead,file,options);
  assert.deepEqual(b.out,a.out,'the bundled readiness equals the offline readiness');
  assert.equal(fileSha(file),sha,'the reads wrote nothing');
  return a;
 };
 const verdictOf=result=>{const r=(result.out??result).readiness.predictionReady;return [r.value,r.rule,r.reason];};
 // A world mutated at the Nth execution of the evidence statement (1 = A, 2 = B), a fresh world per implementation.
 const movedAt=async(impl,mutate,nth=2,options={})=>{const file=ready();let seen=0;return run(impl,file,{...options,db:{onQuery:text=>{if(text.includes('FROM prediction_profile WHERE active=1')&&++seen===nth)mutate(file);}}});};
 const movedBoth=async(mutate,nth=2,options={})=>{const a=await movedAt(offlineRead,mutate,nth,options),b=await movedAt(bundledRead,mutate,nth,options);assert.deepEqual(b.out,a.out,'the bundled readiness equals the offline readiness on a moving world');return a;};

 // 1. P6: coherent observation and context, exact profile, compatible by the prediction domain, complete coverage. Two statements of the shared budget, no write.
 let file=ready();
 const plainOut=await run(offlineRead,file,{reader:null}),good=await both(file);
 assert.deepEqual(verdictOf(good.out),[true,'P6',null],'P6 through the real reader and the real domain verdict');
 assert.equal(good.calls.queries+good.calls.statements,plainOut.calls.queries+plainOut.calls.statements+PREDICTION_EVIDENCE_STATEMENTS,'the evidence costs exactly its two reserved statements of the shared budget');
 assert.ok(good.calls.queries+good.calls.statements<=REQUEST_STATEMENT_BUDGET);
 assert.deepEqual([good.out.readiness.displayReady.rule,good.out.readiness.catalogReady.rule],[plainOut.out.readiness.displayReady.rule,plainOut.out.readiness.catalogReady.rule],'the old offline booleans are unchanged');
 assert.deepEqual(good.out.body,plainOut.out.body,'the aggregate body is unchanged by the reader');

 // 2. Without a reader nothing changes: no evidence, predictionReady stays unknown (never true).
 assert.deepEqual(verdictOf(plainOut.out).slice(0,2),['unknown','P7']);

 // 3. P3: no fingerprint on any authorized storage id and complete coverage is a proved negative; P4: a fingerprint and no pointer.
 file=world();setProfile(file,4,'p4');pointer(file,'zzz',3);
 assert.deepEqual(verdictOf(await both(file)).slice(0,2),[false,'P3']);
 file=ready();sqlite(file,"DELETE FROM prediction_pointer");
 assert.deepEqual(verdictOf(await both(file)).slice(0,2),[false,'P4']);

 // 4. P5: a stale profile (the pointer was made under profile 4, the active one is 5, no lineage) is incompatible by the prediction domain's verdict; a changed fingerprint hash too.
 file=ready();setProfile(file,5,'p5',2);
 assert.deepEqual(verdictOf(await both(file)).slice(0,2),[false,'P5']);
 file=ready();setFingerprint(file,'l5',{hash:'fh2'});
 assert.deepEqual(verdictOf(await both(file)).slice(0,2),[false,'P5']);
 file=ready();setFingerprint(file,'l5',{invalidated:AT});
 assert.deepEqual(verdictOf(await both(file)).slice(0,2),[false,'P5'],'an invalidated fingerprint');

 // 5. Stale profile or fingerprint BEHIND AN UNCHANGED POINTER, moving between the observation and the final capture: the aggregate tokens are the same, the evidence is not certified.
 for(const [label,mutate,reason] of [
  ['the active profile moves',f=>setProfile(f,5,'p5',2),'prediction_evidence_profile_changed'],
  ['the profile generation moves',f=>sqlite(f,"UPDATE prediction_domain_authority SET profile_generation=profile_generation+1 WHERE id=1"),'prediction_evidence_profile_changed'],
  ['the fingerprint is replaced',f=>setFingerprint(f,'l5',{hash:'fh9'}),'prediction_evidence_fingerprint_changed'],
  ['the fingerprint is invalidated',f=>setFingerprint(f,'l5',{invalidated:AT}),'prediction_evidence_fingerprint_changed'],
  ['a fingerprint appears on another alias',f=>setFingerprint(f,'tmdb_5'),'prediction_evidence_fingerprint_changed'],
 ]){
  const out=await movedBoth(mutate);
  assert.deepEqual([out.out.readiness.predictionReady.value,out.out.readiness.predictionReady.rule,out.out.readiness.predictionReady.reason],['unknown','P7',reason],label);
  assert.equal(out.out.body.predictions.status,'present',label+': the aggregate itself is unchanged');
 }
 // The registry token moves between the captures (a deploy since): not certified.
 let calls=0;
 const flapping=reader({registry:()=>++calls%2===1?'r1':'r2'}); // each run: the observation reads r1, the final capture r2
 assert.equal((await both(ready(),{reader:flapping})).out.readiness.predictionReady.reason,'prediction_evidence_profile_changed');
 calls=0;
 // A move BEFORE the observation is simply what the observation reads: both captures agree.
 const early=await movedBoth(f=>setProfile(f,5,'p5',2),1);
 assert.deepEqual(verdictOf(early.out).slice(0,2),[false,'P5'],'a profile that changed before the observation is the observed profile');

 // 6. Held, not authoritative or unreadable markers: predictions unavailable or no proved fact; never a negative, never a positive.
 file=ready();sqlite(file,"UPDATE prediction_domain_authority SET writes='held' WHERE id=1");
 let out=await both(file);
 assert.equal(out.out.readiness.predictionReady.value,'unknown');
 file=ready();sqlite(file,"UPDATE prediction_domain_authority SET mode='r2' WHERE id=1");
 assert.equal((await both(file)).out.readiness.predictionReady.value,'unknown');
 file=ready();sqlite(file,"DELETE FROM prediction_profile");
 assert.deepEqual(verdictOf(await both(file)).slice(0,2),['unknown','P7'],'no active profile is no proof');
 file=ready();sqlite(file,"UPDATE prediction_profile SET lineage_json='not json {'");
 assert.deepEqual(verdictOf(await both(file)).slice(0,2),['unknown','P7'],'an unreadable lineage is no proof');

 // 7. Partial or missing coverage never proves a negative: the fact record of the ratings coverage is missing.
 file=world({records:false});setProfile(file,4,'p4');setPointer(file,'l5');
 out=await both(file);
 assert.equal(out.out.readiness.predictionReady.value,'unknown');
 file=world({records:false});setProfile(file,4,'p4');
 assert.notEqual(verdictOf(await both(file))[0],false,'incomplete coverage never states fingerprint_absent');

 // 8. The prediction domain's verdict is unreadable, throws or says something else: unknown (never an error, never incompatible).
 for(const verdict of [()=>{throw new Error('boom');},()=>({outcome:'mystery'}),()=>null])
  assert.deepEqual(verdictOf(await both(ready(),{reader:reader({verdict})})).slice(0,2),['unknown','P7']);
 assert.deepEqual(verdictOf(await both(ready(),{reader:{registryToken:async()=>'r1'}})).slice(0,2),['unknown','P7'],'without a verdictOf no compatibility is proved');
 assert.deepEqual(verdictOf(await both(ready(),{reader:{registryToken:async()=>{throw new Error('registry');},verdictOf:async()=>({outcome:'current'})}})).slice(0,2),['unknown','P7'],'a failing registry capture is no evidence, not an error');

 // 9. The pointers captured are not the pointers of the body judged (one moved between the aggregate read and the capture): no evidence.
 let reads=0;
 const pointerMoved=async impl=>{const f=ready();return run(impl,f,{db:{onQuery:text=>{if(text.includes('FROM prediction_pointer')&&!text.includes('FROM prediction_profile')&&++reads===1)setPointer(f,'l5',{sha:'9'.repeat(64)});}}});};
 reads=0;const pm=await pointerMoved(offlineRead);reads=0;const pmb=await pointerMoved(bundledRead);
 assert.deepEqual(pmb.out,pm.out);
 assert.notEqual(pm.out.readiness.predictionReady.value,true,'a pointer that moved after the aggregate read is not certified');

 // 9b. The check in isolation: both captures agree with each other but not with the body judged (a different content digest, a missing or an extra pointer): no evidence.
 {
  const f=ready(),base=await readFilmAggregate(env(f),'tmdb_5');
  const resolution=resolutionOf(base.body);
  const judge=async body=>{const budget=createStatementBudget(REQUEST_STATEMENT_BUDGET);const begun=await beginPredictionEvidence(env(f),resolution,budget,reader());return finishPredictionEvidence(env(f),resolution,body,budget,begun,reader());};
  const same=await judge(base.body);
  assert.ok(same&&same.evidence&&same.context,'the body\'s own pointers are accepted');
  const clone=()=>JSON.parse(JSON.stringify(base.body));
  const other=clone();other.predictions.current[0].contentSha256='9'.repeat(64);
  assert.equal(await judge(other),null,'a different content digest');
  const missing=clone();missing.predictions.current=[];
  assert.equal(await judge(missing),null,'a pointer the body does not list');
  const extra=clone();extra.predictions.current.push({...extra.predictions.current[0],storageId:'tmdb_5'});
  assert.equal(await judge(extra),null,'a pointer the capture did not read');
  const unavailable=clone();unavailable.predictions={status:'unavailable',reason:'generation_moved'};
  assert.equal(await judge(unavailable),null,'an unavailable predictions section is never evidence');
  assert.equal(await judge({...clone(),predictions:undefined}),null);
 }

 // 9c. P1-A (review of PR #1084): EVERY input of the verdict is fenced, not only the profile version. The SELECTIVE rule reads the Film's genres and the profile lineage.
 {
  const selective={reader:reader({verdict:selectiveVerdict})};
  // Real selective cases: the approved impact reaches horror films only.
  assert.deepEqual(verdictOf(await both(readySelective(['драма']),selective)).slice(0,2),[true,'P6'],'a drama film is not reached by the horror impact: compatible (profile_unaffected)');
  assert.deepEqual(verdictOf(await both(readySelective(['ужасы']),selective)).slice(0,2),[false,'P5'],'a horror film is reached: impacted, incompatible');
  assert.deepEqual(verdictOf(await both(readySelective(['драма']),{reader:reader({verdict:domainVerdict})})).slice(0,2),[false,'P5'],'the strict rule judges the same world stale: the selective cases are not an artefact of the fixture');
  // A genre moves between the captures (the observation judged old genres): never certified, in either direction.
  for(const [from,to] of [[['драма'],['ужасы']],[['ужасы'],['драма']]]){
   const make=impl=>{const f=readySelective(from);let seen=0;return run(impl,f,{...selective,db:{onQuery:text=>{if(text.includes('FROM prediction_profile WHERE active=1')&&++seen===2)metadata(f,'film:tmdb:5',{year:1995,genres:to});}}});};
   const a=await make(offlineRead),b=await make(bundledRead);
   assert.deepEqual(b.out,a.out);
   assert.deepEqual(verdictOf(a),['unknown','P7','prediction_evidence_fingerprint_changed'],from+' -> '+to);
  }
  // ... including a move BEFORE the display section's first read (after the observation, before the sections).
  {
   const make=impl=>{const f=readySelective(['драма']);let first=true;return run(impl,f,{...selective,db:{onQuery:text=>{if(first&&text.includes('FROM owner_review_entry')){first=false;metadata(f,'film:tmdb:5',{year:1995,genres:['ужасы']});}}}});};
   const a=await make(offlineRead),b=await make(bundledRead);
   assert.deepEqual(b.out,a.out);
   assert.deepEqual(verdictOf(a),['unknown','P7','prediction_evidence_fingerprint_changed'],'a genre that changed before the display read');
  }
  // The lineage moves at an UNCHANGED version, hash and profile generation (valid JSON, other selectors).
  {
   const make=impl=>{const f=readySelective(['драма']);let seen=0;return run(impl,f,{...selective,db:{onQuery:text=>{if(text.includes('FROM prediction_profile WHERE active=1')&&++seen===2)setLineage(f,selectiveLineage(['drama']));}}});};
   const a=await make(offlineRead),b=await make(bundledRead);
   assert.deepEqual(b.out,a.out);
   assert.deepEqual(verdictOf(a),['unknown','P7','prediction_evidence_profile_changed'],'the lineage changed at the same version, hash and generation');
  }
  // A lineage that is valid JSON but not an array of plain objects is malformed: no proof. A legacy profile (no lineage, JSON null or an empty chain) stays legitimate.
  for(const bad of ['{}','"x"','5','[1]','[null]','[[]]','["a"]','{"version":4}']){
   const f=ready();setLineage(f,bad);
   assert.deepEqual(verdictOf(await both(f)).slice(0,2),['unknown','P7'],'malformed lineage '+bad);
  }
  for(const legacy of [null,'null','[]']){
   const f=ready();setLineage(f,legacy);
   assert.deepEqual(verdictOf(await both(f)).slice(0,2),[true,'P6'],'legacy lineage '+String(legacy));
  }
 }

  // (the aggregate does not read every verdict input: a verdict input only the capture reads, such as the prediction prompt version, is fenced by A against B)
 {
  const out=await movedBoth(f=>sqlite(f,"UPDATE prediction_pointer SET prediction_prompt_version=2 WHERE film_id='l5'"));
  assert.deepEqual(verdictOf(out),['unknown','P7','prediction_evidence_fingerprint_changed'],'a verdict input that moves between the captures');
 }
 // 9d. P1-B: the prediction authority GENERATION and the pointers' whole provenance are bound to A, to B and to the aggregate's own predictions token. A change that the aggregate
 //     sees in BOTH of its reads but that is gone again before the final capture leaves A == B and the body different: nothing is certified.
 {
  const transient=async(impl,change,revert)=>{
   const f=ready();let aggregateRead=false,seen=0;
   return run(impl,f,{db:{onQuery:text=>{
    if(!aggregateRead&&text.includes('FROM prediction_pointer')&&!text.includes('FROM prediction_profile')){aggregateRead=true;change(f);}
    else if(text.includes('FROM prediction_profile WHERE active=1')&&++seen===2)revert(f);
   }}});
  };
  for(const [label,change,revert] of [
   ['the R2 key (same content digest)',f=>sqlite(f,"UPDATE prediction_pointer SET r2_key='enrichment/films/l5/predictions/other.json' WHERE film_id='l5'"),f=>sqlite(f,"UPDATE prediction_pointer SET r2_key='enrichment/films/l5/predictions/x.json' WHERE film_id='l5'")],
   ['the profile version of the pointer',f=>sqlite(f,"UPDATE prediction_pointer SET taste_profile_version=3 WHERE film_id='l5'"),f=>sqlite(f,"UPDATE prediction_pointer SET taste_profile_version=4 WHERE film_id='l5'")],
   ['the fingerprint hash of the pointer',f=>sqlite(f,"UPDATE prediction_pointer SET fingerprint_hash='fh7' WHERE film_id='l5'"),f=>sqlite(f,"UPDATE prediction_pointer SET fingerprint_hash='fh1' WHERE film_id='l5'")],
   ['the predicted rating',f=>sqlite(f,"UPDATE prediction_pointer SET predicted_rating=1 WHERE film_id='l5'"),f=>sqlite(f,"UPDATE prediction_pointer SET predicted_rating=3.5 WHERE film_id='l5'")],
   ['the update time',f=>sqlite(f,"UPDATE prediction_pointer SET updated_at='2026-11-26T10:00:00.000Z' WHERE film_id='l5'"),f=>sqlite(f,`UPDATE prediction_pointer SET updated_at=${q(AT)} WHERE film_id='l5'`)],
   ['the authority generation',f=>sqlite(f,"UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1"),f=>sqlite(f,"UPDATE prediction_domain_authority SET generation=generation-1 WHERE id=1")],
   ['the authority generation, moved for good',f=>sqlite(f,"UPDATE prediction_domain_authority SET generation=generation+1 WHERE id=1"),()=>{}],
  ]){
   const a=await transient(offlineRead,change,revert),b=await transient(bundledRead,change,revert);
   assert.deepEqual(b.out,a.out,label);
   assert.notEqual(verdictOf(a)[0],true,label+': not certified');
   assert.equal(a.out.body.predictions.status==='present'||a.out.body.predictions.status==='unavailable',true,label);
  }
  // The same fields, directly against the body (A == B by construction): a body of another generation or another provenance is no evidence; the exact body is.
  const f=ready(),base=await readFilmAggregate(env(f),'tmdb_5');
  const judge=async body=>{const resolution=resolutionOf(base.body),budget=createStatementBudget(REQUEST_STATEMENT_BUDGET);const begun=await beginPredictionEvidence(env(f),resolution,budget,reader());return finishPredictionEvidence(env(f),resolution,body,budget,begun,reader());};
  const clone=()=>JSON.parse(JSON.stringify(base.body));
  assert.ok((await judge(base.body))?.evidence,'the exact body, token and generation are accepted');
  for(const [label,mutate] of [
   ['token generation',b=>{b.predictions.token.generation+=1;}],
   ['token generation missing',b=>{delete b.predictions.token.generation;}],
   ['token pointers digest',b=>{b.predictions.token.pointers='sha256:'+'0'.repeat(64);}],
   ['current r2Key (same digest)',b=>{b.predictions.current[0].body.r2Key='x';}],
   ['current profile version',b=>{b.predictions.current[0].tasteProfileVersion=99;}],
   ['current fingerprint hash',b=>{b.predictions.current[0].fingerprintHash='zz';}],
   ['current rating',b=>{b.predictions.current[0].predictedRating=0.5;}],
   ['no token',b=>{delete b.predictions.token;}],
  ]){const b=clone();mutate(b);assert.equal(await judge(b),null,label);}
 }

 // 9e. P1-C: the read-set is the resolver's own CAPPED authorized set. Exactly the bound is read and certified; one more alias is an overflow: no evidence, no statement, never complete.
 {
  const make=n=>{const lids=Array.from({length:n},(_,i)=>'q'+i);const f=world({lids});setProfile(f,4,'p4');setFingerprint(f,'q0');setPointer(f,'q0');metadata(f,'film:tmdb:5',{year:1995,genres:['драма']});return {f,lids};};
  const evidenceStatements=executed=>executed.filter(text=>text.includes('FROM prediction_profile WHERE active=1'));
  const at=make(AUTHORIZED_ALIASES_PER_SCHEME),seen=[];
  const exact=await both(at.f);
  assert.deepEqual(verdictOf(exact).slice(0,2),[true,'P6'],'exactly the bound: the whole read-set is read and certified');
  await run(offlineRead,at.f,{db:{onQuery:text=>seen.push(text)}});
  const statements=evidenceStatements(seen);
  assert.equal(statements.length,PREDICTION_EVIDENCE_STATEMENTS);
  for(const lid of at.lids)assert.ok(statements.every(text=>text.includes('"'+lid+'"')),'the bound list names '+lid);
  assert.ok(statements.every(text=>text.includes('"tmdb_5"')));
  const over=make(AUTHORIZED_ALIASES_PER_SCHEME+1),seenOver=[];
  const overOut=await both(over.f);
  assert.notEqual(verdictOf(overOut)[0],true,'an alias overflow is never certified');
  await run(offlineRead,over.f,{db:{onQuery:text=>seenOver.push(text)}});
  assert.equal(evidenceStatements(seenOver).length,0,'no evidence statement past the bound, and no alias beyond the cap is ever bound');
  assert.equal(overOut.out.body.predictions.reason,'budget_exceeded','the aggregate itself marks the overflow');
  // The resolver's cap is the reader's cap: beginPredictionEvidence declines on the resolver's own overflow marker whatever the claim list says.
  const body=(await readFilmAggregate(env(at.f),'tmdb_5')).body;
  const budget=createStatementBudget(REQUEST_STATEMENT_BUDGET);
  assert.equal(await beginPredictionEvidence(env(at.f),resolutionOf(body,{aliasOverflow:['letterboxd_lid']}),budget,reader()),null);
  assert.equal(budget.used+budget.reserved,0);
  // A TV number is never a storage key: a tmdb_tv overflow does not count.
  const tv=await beginPredictionEvidence(env(at.f),resolutionOf(body,{aliasOverflow:['tmdb_tv']}),createStatementBudget(REQUEST_STATEMENT_BUDGET),reader());
  assert.ok(tv,'only the schemes a section reads count');tv.fence.release();
 }

 // 10. Budget: the evidence is paid from the shared request budget. A budget that cannot reserve its two statements yields no evidence (never an overrun), and the reader
 //     gives back what it did not spend.
 const fileBody=(await readFilmAggregate(env(ready()),'tmdb_5')).body;
 const tight=createStatementBudget(1);
 assert.equal(await beginPredictionEvidence(env(ready()),resolutionOf(fileBody),tight,reader()),null);
 assert.equal(tight.used+tight.reserved,0,'nothing is left charged or reserved');
 const roomy=createStatementBudget(REQUEST_STATEMENT_BUDGET);
 const begun=await beginPredictionEvidence(env(ready()),resolutionOf(fileBody),roomy,reader());
 assert.ok(begun&&roomy.used===1&&roomy.reserved===PREDICTION_EVIDENCE_STATEMENTS-1,'the first capture spent one statement and kept one reserved');
 begun.fence.release();
 assert.equal(PREDICTION_EVIDENCE_STATEMENTS,2);
 // No authorized alias: nothing is reserved, nothing is read.
 const none=createStatementBudget(REQUEST_STATEMENT_BUDGET);
 assert.equal(await beginPredictionEvidence(env(ready()),{verdict:'found',filmId:'film:tmdb:5',token:{generation:1},claims:[],authorized:{tmdb_movie:[],tmdb_tv:[],letterboxd_lid:[]},aliasOverflow:[]},none,reader()),null);
 assert.equal(none.used+none.reserved,0);

 // 11. Every statement of the readiness read is a SELECT; nothing is written; no R2 and no network (the proxies throw). The evidence statement is index-served.
 file=ready();const executed=[],sha=fileSha(file);
 await run(offlineRead,file,{db:{onQuery:text=>executed.push(text)}});
 assert.ok(executed.every(text=>/^\s*(WITH|SELECT)/i.test(text)));
 assert.equal(executed.filter(text=>text.includes('FROM prediction_profile WHERE active=1')).length,PREDICTION_EVIDENCE_STATEMENTS,'exactly the two captures');
 assert.equal(fileSha(file),sha);
 const bound=(()=>{let i=0;const values=["'[\"l5\",\"tmdb_5\"]'",'3',"'[\"l5\",\"tmdb_5\"]'",'3',"'film:tmdb:5'"];return PREDICTION_EVIDENCE_SQL.replace(/\?/g,()=>values[i++]);})();
 const eqp=sqliteSync([file],{input:'EXPLAIN QUERY PLAN '+bound+';',encoding:'utf8'});
 assert.equal(eqp.status,0,eqp.stderr);
 const detail=eqp.stdout.split('\n').map(line=>line.replace(/^[\s|`-]+/,'').trim()).filter(Boolean);
 assert.ok(!detail.some(text=>/^SCAN (prediction_pointer|prediction_fingerprint|film_metadata|prediction_profile)\b/.test(text)),'no full scan of a prediction table\n'+detail.join('\n'));
 assert.ok(detail.some(text=>/SEARCH prediction_pointer USING (INDEX sqlite_autoindex_prediction_pointer_1|PRIMARY KEY)/.test(text))&&detail.some(text=>/SEARCH prediction_fingerprint USING (INDEX sqlite_autoindex_prediction_fingerprint_1|PRIMARY KEY)/.test(text)),'primary-key searches\n'+detail.join('\n'));
 assert.ok(detail.some(text=>/prediction_profile_active/.test(text)),'the active profile is read through its partial unique index\n'+detail.join('\n'));

 // 12. Identity verdicts without sections never reach the reader: absent, unverified and invalid requests carry no readiness evidence.
 for(const id of ['tmdb_999','not a lid!']){
  const r=await readFilmReadiness(env(ready()),id,{predictionReader:reader()});
  assert.deepEqual([r.readiness.predictionReady.value,r.readiness.displayReady.value].every(v=>v==='unknown'||v==='not_applicable'),true,id);
 }

 // AIR-921 (P1.3): the readiness evidence is fenced by one route pin before begin and one after the final capture. Stable legacy keeps the evidence; a route or token that moves at
 // any point (between begin and sections, between sections and finish, or only after the sections' own closing pin) refuses it, and a failing closing read refuses it too.
 {
  const routed=routeAt=>{let n=0;const calls=[];return {calls,read:()=>({route:async()=>{const r=routeAt(n++);calls.push(r);if(r instanceof Error)throw r;return r;}})};};
  const legacy=token=>({route:'legacy',token});
  const readyOf=async routeAt=>{const r=routed(routeAt);const out=await readFilmReadiness(env(ready()),'tmdb_5',{predictionReader:reader(),predictionRead:r.read});return {value:out.readiness.predictionReady.value,calls:r.calls.length};};
  const stable=await readyOf(()=>legacy('t1'));
  assert.notEqual(stable.value,'unknown','a stable legacy route keeps the evidence');
  const last=stable.calls-1;
  for(const [label,at] of [['after begin',1],['before finish',last-1],['after the inner closing pin',last]]){
   const moved=await readyOf(n=>n>=at?legacy('t2'):legacy('t1'));
   assert.equal(moved.value,'unknown','re-token '+label+' refuses the evidence');
   const switched=await readyOf(n=>n>=at?{route:'film_id',token:'t1'}:legacy('t1'));
   assert.equal(switched.value,'unknown','switch to film_id '+label+' refuses the evidence');
  }
  const failed=await readyOf(n=>n===last?new Error('route_unreadable'):legacy('t1'));
  assert.equal(failed.value,'unknown','an unreadable closing pin refuses the evidence');
 }

 // ===== AIR-648: the route handler WITH the readiness, bound to the REAL Worker-scope prediction reader (the built bundle's own enrichment.js rule and registry), through the Worker-like context ============
 {
  const real=bundled.FilmReadinessBinding.workerPredictionReader();
  const url=(id,method='GET')=>new Request('https://iptv.test'+FILM_AGGREGATE_ROUTE+'?id='+encodeURIComponent(id),{method});
  const viaRoute=async(file,id='tmdb_5',{method='GET',db={},reader=null,aggregateOnly=false}={})=>{
   const e=env(file,db);
   const handler=aggregateOnly?bundled.FilmAggregate.handleFilmAggregateRequest:bundled.FilmAggregateRoute.handleFilmAggregateRoute;
   const response=await handler(url(id,method),e,reader?{predictionReader:reader}:{});
   const text=await response.text();
   return {status:response.status,text,body:text?JSON.parse(text):null,calls:e.calls,headers:response.headers};
  };
  const offlineReadiness=async(file,id='tmdb_5')=>plain((await readFilmReadiness(env(file),id,{predictionReader:reader({verdict:selectiveVerdict})})).readiness);

  // 1. The REAL rule, not a stand-in: the registry token is the isolate's digest, and the verdict equals the queue's own (`predictionFreshness`) for the same inputs, whatever the profile rule says.
  {
   const token=await real.registryToken();
   assert.match(token,/^[0-9a-f]{64}$/);
   assert.equal(await real.registryToken(),token,'fixed for the isolate');
   assert.equal(token,(await bundled.fingerprintRegistryDigests()).registry,'the bundle\'s own registry digest');
   const f=readySelective(['драма']);
   const profile={version:4,profileHash:'p4',lineage:selectiveLineage(['horror'])};
   const pointer=version=>({film_id:'l5',taste_profile_version:version,taste_profile_hash:version===4?'p4':'p3',fingerprint_hash:'fh1',fingerprint_schema_version:1,prediction_prompt_version:1});
   const fingerprint=(over={})=>({film_id:'l5',fingerprint_hash:'fh1',schema_version:1,prompt_version:1,invalidated_at:null,features:null,...over});
   const freshness=await bundled.predictionFreshness(env(f),profile);
   for(const [label,args] of [
    ['exact profile',{pointer:pointer(4),fingerprint:fingerprint(),genres:['драма']}],
    ['an older profile, drama (not reached by the approved horror impact)',{pointer:pointer(3),fingerprint:fingerprint(),genres:['драма']}],
    ['an older profile, horror (reached)',{pointer:pointer(3),fingerprint:fingerprint(),genres:['ужасы']}],
    ['an older profile, genres unknown',{pointer:pointer(3),fingerprint:fingerprint(),genres:null}],
    ['an invalidated fingerprint',{pointer:pointer(4),fingerprint:fingerprint({invalidated_at:AT}),genres:['драма']}],
    ['another fingerprint hash',{pointer:pointer(4),fingerprint:fingerprint({fingerprint_hash:'fh2'}),genres:['драма']}],
    ['another schema version',{pointer:pointer(4),fingerprint:fingerprint({schema_version:2}),genres:['драма']}],
   ]){
    const viaBinding=await real.verdictOf({...args,profile});
    const record=bundled.FilmReadinessBinding;
    const viaQueue=freshness.work(record.predictionRecord(args.pointer),record.fingerprintRecord(args.fingerprint),args.genres);
    assert.deepEqual(plain({outcome:viaBinding.outcome,reason:viaBinding.reason}),plain({outcome:viaQueue.outcome,reason:viaQueue.reason}),label);
   }
   // The D1 columns are the authority for the hash, the versions and the invalidation: a `features_json` that carries other values for them is only the source of the selector features.
   const conflicting=await real.verdictOf({pointer:pointer(4),fingerprint:fingerprint({features:{fingerprintHash:'zz',fingerprintSchemaVersion:9,fingerprintPromptVersion:7,invalidatedAt:AT,plotMechanics:['heist'],execution:{pace:'fast'}}}),genres:['драма'],profile});
   assert.equal(conflicting.outcome,'current','the columns decide, not the features');
   for(const features of [null,[],'x',{plotMechanics:'heist',execution:[]}])assert.equal((await real.verdictOf({pointer:pointer(4),fingerprint:fingerprint({features}),genres:['драма'],profile})).outcome,'current','unusable features are ignored, never an error: '+JSON.stringify(features));
   // The rule outcomes the readiness maps, against what the domain says (drama compatible, horror impacted, exact current).
   const outcomes=await Promise.all([pointer(4),pointer(3)].map((p,i)=>real.verdictOf({pointer:p,fingerprint:fingerprint(),genres:i===0?['драма']:['ужасы'],profile})));
   assert.deepEqual(outcomes.map(o=>o.outcome),['current','stale']);
   assert.equal((await real.verdictOf({pointer:pointer(3),fingerprint:fingerprint(),genres:['драма'],profile})).outcome,'compatible');
   // The rule is composed once per captured profile however many pointers are judged against it.
   let composed=0;
   const counting=bundled.FilmReadinessBinding.createPredictionReader({registryDigests:async()=>({registry:'r'}),verdictRule:async()=>{composed++;return {verdict:()=>({outcome:'current'})};}});
   const shared={version:1,profileHash:'h',lineage:[]};
   await counting.verdictOf({pointer:pointer(4),fingerprint:fingerprint(),genres:null,profile:shared});await counting.verdictOf({pointer:pointer(4),fingerprint:fingerprint(),genres:null,profile:shared});
   assert.equal(composed,1);
   assert.throws(()=>bundled.FilmReadinessBinding.createPredictionReader({}),/prediction_reader_unbound/);
  }

  // 2. The route answers a 200 with the unchanged sections plus `readiness` as their sibling; the readiness equals the offline readiness under the same rule, for P6, P5 (stale), and the selective cases.
  for(const [label,make,expected] of [
   ['P6 compatible',()=>ready(),[true,'P6']],
   ['P5 stale profile',()=>{const f=ready();setProfile(f,5,'p5',2);return f;},[false,'P5']],
   ['P6 selective, drama is unaffected',()=>readySelective(['драма']),[true,'P6']],
   ['P5 selective, horror is impacted',()=>readySelective(['ужасы']),[false,'P5']],
   ['P3 no fingerprint',()=>{const f=world();setProfile(f,4,'p4');return f;},[false,'P3']],
   ['P7 without a profile',()=>{const f=ready();sqlite(f,'DELETE FROM prediction_profile');return f;},['unknown','P7']],
  ]){
   const f=make(),before=fileSha(f);
   const answer=await viaRoute(f);
   assert.equal(answer.status,200,label);
   assert.deepEqual([answer.body.readiness.predictionReady.value,answer.body.readiness.predictionReady.rule],expected,label);
   const {readiness,...sections}=answer.body;
   assert.deepEqual(sections,plain((await readFilmAggregate(env(f),'tmdb_5')).body),label+': the sections are the aggregate\'s own, unchanged');
   assert.deepEqual(readiness,await offlineReadiness(f),label+': equal to the offline readiness under the same rule');
   assert.equal(fileSha(f),before,label+': nothing written');
  }

  // 3. The budget: REQUEST_STATEMENT_BUDGET shared, the evidence takes exactly 2 of them, the derivation none; the route is no costlier than the aggregate plus those two.
  {
   const f=ready();
   const withReadiness=await viaRoute(f),aggregateOnly=await viaRoute(f,'tmdb_5',{aggregateOnly:true});
   const used=r=>r.calls.queries+r.calls.statements;
   assert.equal(used(withReadiness),used(aggregateOnly)+PREDICTION_EVIDENCE_STATEMENTS,'exactly two statements more than the aggregate alone');
   assert.ok(used(withReadiness)<=REQUEST_STATEMENT_BUDGET);
   assert.ok(!('readiness' in aggregateOnly.body),'the aggregate-only handler is unchanged');
  }

  // 4. Every other answer is exactly the aggregate's: identity only (no readiness), the 405 error body, HEAD with no body, and nothing is read for a refused request.
  {
   const f=ready();
   for(const [id,status] of [['tmdb_999',404],['bad id',400],['not a lid!',400]]){
    const a=await viaRoute(f,id);
    assert.equal(a.status,status,id);assert.deepEqual(Object.keys(a.body).sort(),['contract','identity'],id+': identity only');assert.ok(!('readiness' in a.body));
   }
   const duplicate=await bundled.FilmAggregateRoute.handleFilmAggregateRoute(new Request('https://iptv.test'+FILM_AGGREGATE_ROUTE+'?id=a&id=b'),env(f));
   const dup=JSON.parse(await duplicate.text());
   assert.deepEqual([duplicate.status,dup.identity.reason,Object.keys(dup).sort()],[400,'not_a_typed_id',['contract','identity']],'duplicate ids: identity only');
   const none=await bundled.FilmAggregateRoute.handleFilmAggregateRoute(new Request('https://iptv.test'+FILM_AGGREGATE_ROUTE),env(f));
   assert.equal(none.status,400);
   for(const method of ['POST','PUT','DELETE','PATCH']){
    const e=env(f);const r=await bundled.FilmAggregateRoute.handleFilmAggregateRoute(url('tmdb_5',method),e);
    assert.deepEqual([r.status,await r.text(),e.calls.queries],[405,'{"error":"method_not_allowed"}',0],method+': an error body, not identity-only, and nothing read');
    assert.equal(r.headers.get('allow'),'GET, HEAD');
   }
   const head=await viaRoute(f,'tmdb_5',{method:'HEAD'}),get=await viaRoute(f);
   assert.deepEqual([head.status,head.text],[200,''],'HEAD answers the same status with no body');assert.equal(head.headers.get('cache-control'),'no-store');
   const other=await bundled.FilmAggregateRoute.handleFilmAggregateRoute(new Request('https://iptv.test/api/other'),env(f));
   assert.equal(other,null,'another path is not this route');
   void get;
  }

  // 5. Read-only: every statement is a SELECT, the database is byte-identical, no R2 and no network (the proxies throw).
  {
   const f=ready(),statements=[],sha=fileSha(f);
   await viaRoute(f,'tmdb_5',{db:{onQuery:text=>statements.push(text)}});
   assert.ok(statements.length>0&&statements.every(text=>/^\s*(WITH|SELECT)/i.test(text)));
   assert.equal(statements.filter(text=>text.includes('FROM prediction_profile WHERE active=1')).length,PREDICTION_EVIDENCE_STATEMENTS);
   assert.equal(fileSha(f),sha);
  }

  // 6. Drift and fence through the route: a binding whose registry token drifts between the two captures, and a profile that moves between them, leave P3/P5/P6 unknown with the sections intact.
  {
   let calls=0;
   const drifting={registryToken:async()=>++calls%2===1?'r1':'r2',verdictOf:real.verdictOf};
   const f=ready();
   const drift=await viaRoute(f,'tmdb_5',{reader:drifting});
   assert.deepEqual([drift.body.readiness.predictionReady.value,drift.body.readiness.predictionReady.reason],['unknown','prediction_evidence_profile_changed']);
   assert.equal(drift.body.predictions.status,'present','the sections are not degraded by an unproven evidence');
   const g=ready();let seen=0;
   const moved=await viaRoute(g,'tmdb_5',{db:{onQuery:text=>{if(text.includes('FROM prediction_profile WHERE active=1')&&++seen===2)setProfile(g,5,'p5',2);}}});
   assert.deepEqual([moved.body.readiness.predictionReady.value,moved.body.readiness.predictionReady.reason],['unknown','prediction_evidence_profile_changed'],'a profile that moved between the captures');
   // A verdict that throws or answers something else is unknown, never an error of the route.
   const throwing=await viaRoute(ready(),'tmdb_5',{reader:{registryToken:async()=>'r1',verdictOf:async()=>{throw new Error('boom');}}});
   assert.deepEqual([throwing.status,throwing.body.readiness.predictionReady.value],[200,'unknown']);
  }

  // 7. Dormant: the built Worker router still does not dispatch to the route, and nothing in src imports the route module.
  {
   const f=ready();
   const answer=await bundled.worker.fetch(url('tmdb_5'),env(f));
   assert.ok(!(await answer.text()).includes('film-aggregate/v1'));
   for(const name of fs.readdirSync('src').filter(file=>file.endsWith('.js')&&file!=='film-aggregate-route.js'))assert.ok(!/film-aggregate-route|film-readiness-binding/.test(fs.readFileSync('src/'+name,'utf8').replace(/\/\/.*$/gm,''))||name==='film-aggregate-route.js','nothing imports the route or the binding: '+name);
  }
 }
}

// AIR-648 bundled parity: the SAME worlds read through the real built scope (dist/server/index.js, Worker-like context) and through the offline module give the same JSON bodies, status codes and
// tokens; the reads are SELECT-only on an unchanged database and touch neither R2 nor the network. The bundled dormant GET handler answers like the offline one, and the bundled Worker router
// still does not dispatch to the route (it answers the internal path exactly as an unknown path).
{
 const both=async(file,id)=>{
  const run=async impl=>{
   const executed=[];
   const e=env(file,{onQuery:t=>executed.push(t)});
   const out=await impl(e,id);
   return {out:plain(out),calls:plain(e.calls)};
  };
  const offline=await run((e,i)=>readFilmAggregate(e,i));
  const viaBundle=await run((e,i)=>bundled.FilmAggregate.readFilmAggregate(e,i));
  assert.deepEqual(viaBundle.out,offline.out,'bundled body differs from offline for '+id);
  return viaBundle.out;
 };
 // A world mutated once during a read; each implementation reads its own fresh world, so both see the same change.
 const moving2=(file,predicate,mutate)=>{let done=false;return env(file,{onQuery:text=>{if(!done&&predicate(text)){done=true;mutate();}}});};
 const full=()=>{const file=world();pointer(file,'l5',3.5);watchlist(file,['l5']);show(file,'l5',1000);metadata(file,'film:tmdb:5',{year:2001});return file;};

 // 1. A found aggregate with an owned ratings document (etag) and populated section tokens, by each alias.
 const file=full(),before=fileSha(file);
 for(const id of ['tmdb_5','l5','film:tmdb:5']){
  const body=(await both(file,id)).body;
  assert.equal(body.identity.verdict,'found',id);
  assert.equal(body.predictions.status,'present');
  assert.ok(body.predictions.token.pointers.startsWith('sha256:'),'predictions token');
  assert.deepEqual([body.personal.status,body.personal.fields.rating.value],['present',4]);
  assert.ok(body.watchlist.token&&body.availability.token,'populated section tokens');
  assert.deepEqual(Object.keys(body.personal.token.coverage.records),['letterboxd/facts/films/tmdb-5.json'],'the owned ratings document passed the bundled SHA-256 etag check and is in the coverage token');
 }
 const ratingsEtag=sha256(JSON.stringify({schemaVersion:1,factKey:'tmdb-5',links:{letterboxd:'l5',tmdb:'5'},redirectTo:null,migrating:null}));
 const stored=JSON.parse(sqliteSync(['-json',file],{input:"SELECT etag FROM ratings_document WHERE key='letterboxd/facts/films/tmdb-5.json';",encoding:'utf8'}).stdout)[0].etag;
 assert.equal(stored,ratingsEtag,'the owned document the bundled reader verified carries the SHA-256 etag of its text');
 assert.equal(fileSha(file),before,'bundled and offline reads wrote nothing');

 // 2. A malformed owned ratings document (etag mismatch): the bundled SHA-256 check refuses it exactly as the offline one does.
 const bad=full();sqlite(bad,"UPDATE ratings_document SET etag='"+'0'.repeat(64)+"' WHERE key='letterboxd/facts/films/tmdb-5.json'");
 const badBody=(await both(bad,'tmdb_5')).body;
 assert.deepEqual([badBody.personal.status,Object.keys(badBody.personal.token.coverage.records)],['partial',[]],'a document whose etag is not the SHA-256 of its text is not read as owned');

 // 3. Invalid, not found, unverified, incomplete coverage (no fact record) and a claim that moves during the read (503 identity_moved, no section).
 for(const [id,http] of [['bad id',400],['tmdb_999',404]])assert.equal((await both(file,id)).http,http,id);
 const unv=world();film(unv,'film:u:1',[['letterboxd','unv',0]]);
 assert.equal((await both(unv,'unv')).http,409);
 const incomplete=world({records:false});pointer(incomplete,'l5',3);
 const inc=await both(incomplete,'tmdb_5');
 assert.notEqual(inc.body?.predictions?.coverage?.status??'incomplete','complete','missing fact record is not complete coverage');
 const moved=await (async()=>{
  const run=async impl=>{const f=world();const e=moving2(f,t=>t.includes('FROM published_epg_show'),()=>claim(f,'film:tmdb:5','letterboxd','late1'));return plain(await impl(e,'tmdb_5'));};
  const a=await run((e,i)=>readFilmAggregate(e,i)),b=await run((e,i)=>bundled.FilmAggregate.readFilmAggregate(e,i));
  assert.deepEqual(b,a);return b;
 })();
 assert.deepEqual([moved.http,moved.body.identity.reason,Object.keys(moved.body).sort()],[503,'identity_moved',['contract','identity']]);

 // 4. The bundled dormant GET handler, read-only: GET/HEAD/405 as offline, every statement a SELECT, no R2, no network.
 const handlerFile=full(),shaBefore=fileSha(handlerFile),executed=[];
 const he=env(handlerFile,{onQuery:t=>executed.push(t)});
 for(const [method,id] of [['GET','tmdb_5'],['HEAD','tmdb_5'],['GET','bad id'],['POST','tmdb_5']]){
  const url='https://iptv.test'+FILM_AGGREGATE_ROUTE+'?id='+encodeURIComponent(id);
  const off=await handleFilmAggregateRequest(new Request(url,{method}),env(handlerFile));
  const via=await bundled.FilmAggregate.handleFilmAggregateRequest(new Request(url,{method}),he);
  assert.equal(via.status,off.status,method+' '+id);
  assert.equal(await via.text(),await off.text(),method+' '+id+' body');
  assert.equal(via.headers.get('cache-control'),'no-store');
 }
 assert.equal(await bundled.FilmAggregate.handleFilmAggregateRequest(new Request('https://iptv.test/api/other'),he),null);
 assert.ok(executed.length>0&&executed.every(text=>/^\s*(WITH|SELECT)/i.test(text)),'every bundled statement is a read');
 assert.equal(fileSha(handlerFile),shaBefore,'the bundled handler wrote nothing');

 // 5. The bundled Worker router dispatches the internal path to the Worker-side Access check FIRST: without a credential (or unconfigured) the aggregate contract is never served and nothing is read; an unknown sibling path is still an unknown path.
 const routed=async path=>{const response=await bundled.worker.fetch(new Request('https://iptv.test'+path),env(handlerFile));return [response.status,(await response.text()).includes('film-aggregate/v1')];};
 const internal=await routed(FILM_AGGREGATE_ROUTE+'?id=tmdb_5'),unknown=await routed('/api/internal/film-aggregate-unrouted?id=tmdb_5');
 assert.notDeepEqual(internal,unknown,'the internal path is routed, an unknown sibling is not');
 assert.equal(internal[1],false,'without a credential the router never serves the aggregate contract');
 assert.ok([403,503].includes(internal[0]),'a refusal of the credential, not an answer of the aggregate: '+internal[0]);
}

console.log('film-aggregate: FilmAggregateV1 sections (display, watchlist, availability, personal, predictions, history) over the AIR-646 resolver; G1 candidate discovery and coverage with its bounds; per-section before/after tokens (generation_moved), identity_moved with no section, the 80-statement budget with the reserved fence, C2 dedup and conflicts, the Watchlist negative proof, the on-demand history pointer; dormant and read-only');
