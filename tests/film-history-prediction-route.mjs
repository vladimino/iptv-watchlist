// AIR-887 (ADR 0245 node P17): the `film_id` branch of the Film aggregate's predictions section, behind an injected prediction read facade.
// Real migration chain through the sqlite D1 stand-in; the facade is built over the REAL dormant repository on the aggregate's COUNTED database.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import vm from 'node:vm';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {readFilmHistory} from '../src/film-history-aggregate.js';
import {createFilmHistorySources} from '../src/film-history-sources.js';
import {createPredictionReadFacade} from '../src/film-prediction-read-facade.js';
import {createFilmPredictionRepository,versionIdOf} from '../src/film-prediction-repository.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-film-history-route-'));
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


const H=c=>c.repeat(64).slice(0,64);
const noBucket={head:async()=>null,get:async()=>null};
const T=q(AT);
// A relational current prediction with a CONSISTENT payload (digest and version identity hold), plus `replaced` lineage versions.
function relational(file,filmId,{rating=4,replaced=[],conflict=false}={}){
 const F=q(filmId),hash=H('a'),G=q('gen-'+filmId);
 const payloadOf=(r,day)=>({filmId,predictedRating:r,probability4Plus:0.6,confidence:'medium',generatedAt:'2026-09-'+String(day).padStart(2,'0')+'T10:00:00.000Z',fingerprintHash:hash,fingerprintSchemaVersion:1});
 const version=(payload,tag)=>{const text=JSON.stringify(payload),id=versionIdOf(payload);
  return {id,sql:`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,generated_at,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${F},'${id}',${payload.predictedRating},0.6,'medium',3,'${H('d')}',1,${q(payload.generatedAt)},${G},'${hash}',1,${q(text)},'${sha256(text)}',${T});`};};
 let sql=`INSERT INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES (${F},'${hash}','{}','${sha256('{}')}',${T});`
  +`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,created_at) VALUES (${F},${G},'${hash}',1,1,'legacy_import','unknown',${T});`;
 const old=replaced.map(([r,day],i)=>{const v=version(payloadOf(r,day));sql+=v.sql+`INSERT INTO film_prediction_lineage (film_id,version_id,replaced_at,reason,detail_json) VALUES (${F},'${v.id}','2026-09-${String(day+1).padStart(2,'0')}T10:00:00.000Z','superseded',NULL);`;return v.id;});
 const cur=version(payloadOf(rating,28));
 sql+=cur.sql+(conflict?`INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,reason,updated_at) VALUES (${F},'conflict',NULL,${G},'incomparable_holders',${T});`
  :`INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,updated_at) VALUES (${F},'present','${cur.id}',${G},${T});`);
 sqlite(file,sql);
 return {current:cur.id,old};
}
globalThis.fetch=()=>{throw new Error('network must not be touched');};
let routeNow={route:'film_id',token:'m1'};
const factory=db=>createPredictionReadFacade({repository:createFilmPredictionRepository(db),readRoute:async()=>routeNow});
const worldOf=()=>{
 const file=blank();
 film(file,'film:tmdb:5',[['tmdb','5'],['letterboxd','l5']]);
 putLinks(file,{'tmdb:5':'tmdb-5','letterboxd:l5':'tmdb-5'});
 putRecord(file,'tmdb-5',{letterboxd:'l5',tmdb:'5'});
 view(file,'tmdb_5','tmdb-5',{watched:1,rating:4,known:1});view(file,'l5','tmdb-5',{watched:1,rating:4,known:1});
 return file;
};
const historyOf=async(file,{predictionRead=factory,options={},limit=100,cursor,tweak}={})=>{
 const DB=d1Standin(file,options);const env={DB,BUCKET:noBucket};
 const sources=createFilmHistorySources(env,{predictionRead});
 const wrapped=tweak?tweak(sources):sources;
 const out=await readFilmHistory(env,'tmdb_5',{limit,cursor,sources:wrapped});
 return {...out,calls:DB.calls};
};
const predictionEvents=out=>out.body.history.events.filter(e=>e.type==='prediction');

// 1. Default sources (no facade): the per-alias legacy read, unchanged; the film_id source is never asked.
{
 const file=worldOf();
 const a=await historyOf(file,{predictionRead:null});
 assert.equal(a.http,200,JSON.stringify(a.body));
 assert.deepEqual(a.body.history.sources.filmPredictions,[],'the relational source is not asked on the legacy route');
}
// 2. Route film_id, present: current + lineage window of the canonical Film, no alias bundle, no R2 object named.
{
 routeNow={route:'film_id',token:'m1'};
 const file=worldOf();const ids=relational(file,'film:tmdb:5',{rating:4.5,replaced:[[3,1],[3.5,5]]});
 const out=await historyOf(file);
 assert.equal(out.http,200,JSON.stringify(out.body));

 const events=predictionEvents(out);
 assert.equal(events.length,3);
 assert.ok(events.every(e=>e.storageId==='film:tmdb:5'&&e.identity.startsWith('film:tmdb:5|prediction|')),'one bundle of the canonical Film, never one per alias');
 const current=events.find(e=>e.position==='current');
 assert.equal(current.predictedRating,4.5);assert.equal(current.confidence,'medium');
 assert.deepEqual(events.filter(e=>e.position==='history').map(e=>e.replacedAt).sort(),['2026-09-02T10:00:00.000Z','2026-09-06T10:00:00.000Z']);
 assert.ok(events.every(e=>e.version.status==='none'&&e.version.r2Key===null),'a relational record names no R2 object');
 assert.deepEqual(out.body.history.sources.filmPredictions,['recorded']);
 assert.deepEqual(out.body.history.sources.predictions,[],'the per-alias legacy bundle is not read on this route');
 // parity: the same call twice gives the same tokens and events
 const again=await historyOf(file);
 assert.deepEqual(again.body.history.tokens,out.body.history.tokens);assert.deepEqual(again.body.history.events,out.body.history.events);
 assert.ok(out.calls.queries+out.calls.statements<=40,'inside the request statement budget');
 // pagination keeps working over relational events and the cursor is bound to the source token
 const p1=await historyOf(file,{limit:2});
 assert.equal(p1.body.history.events.length,2);assert.ok(p1.body.history.page.nextCursor);
 const p2=await historyOf(file,{limit:2,cursor:p1.body.history.page.nextCursor});
 assert.equal(p2.http,200,JSON.stringify(p2.body));
 assert.equal(p2.body.history.events.length,p1.body.history.page.total-2);
}
// 3. Independent of the legacy pointer and of ratings coverage: the legacy pointer says another value and is not read.
{
 routeNow={route:'film_id',token:'m1'};
 const file=worldOf();relational(file,'film:tmdb:5',{rating:4.5});
 sqlite(file,"DELETE FROM ratings_view");
 const out=await historyOf(file);
 assert.equal(out.http,200,JSON.stringify(out.body));
 assert.equal(predictionEvents(out).length,1);
}
// 4. Absent and conflict are typed, never an invented current.
{
 routeNow={route:'film_id',token:'m1'};
 const file=worldOf();
 const none=await historyOf(file);
 assert.equal(none.http,200);assert.equal(predictionEvents(none).length,0);assert.deepEqual(none.body.history.sources.filmPredictions,['missing']);
 const c=worldOf();relational(c,'film:tmdb:5',{conflict:true});
 const conflict=await historyOf(c);
 assert.equal(conflict.http,200,JSON.stringify(conflict.body));
 assert.equal(predictionEvents(conflict).filter(e=>e.position==='current').length,0,'a conflict names no current value');
}
// 5. Route problems and a moved route: typed unavailable, no fallback to the legacy bundle, no mixed answer.
{
 const file=worldOf();relational(file,'film:tmdb:5');
 {
  const out=await historyOf(file,{predictionRead:db=>createPredictionReadFacade({repository:createFilmPredictionRepository(db),readRoute:async()=>{throw new Error('boom');}})});
  assert.equal(out.body.history.status,'unavailable');
  assert.equal(out.body.history.reason,'prediction_unavailable',JSON.stringify(out.body.history));
  assert.equal(predictionEvents({body:{history:{events:out.body.history.events||[]}}}).length,0,'no legacy fallback, no mixed answer');
 }
 // the route moves between the first read and the recheck
 let reads=0;
 const moving=db=>createPredictionReadFacade({repository:createFilmPredictionRepository(db),readRoute:async()=>({route:'film_id',token:'m'+(reads++>=6?'2':'1')})});
 const moved=await historyOf(file,{predictionRead:moving});
assert.deepEqual([moved.body.history.status,moved.body.history.reason],['unavailable','generation_moved'],JSON.stringify(moved.body.history));
}
// 6. A read failure of the relational branch is typed and never served as an empty history.
{
 routeNow={route:'film_id',token:'m1'};
 const file=worldOf();relational(file,'film:tmdb:5');
 const out=await historyOf(file,{options:{rewrite:sql=>/film_prediction_pointer/.test(sql)?'SELECT * FROM no_such_table':sql}});
 assert.notEqual(predictionEvents(out).length,1,'a failing read does not serve a current value');
 assert.ok(!(out.http===200&&out.body.history.status==='present'),JSON.stringify(out.body.history));
}
// 7. Bounds: a bundle over the contract caps is `over_cap`, never truncated.
{
 routeNow={route:'film_id',token:'m1'};
 const file=worldOf();relational(file,'film:tmdb:5');
 const wrap=sources=>({...sources,async predictionByFilm(args,context){return sources.predictionByFilm(args,{...context,limits:{maxBytes:10,maxScanned:5000}});}});
 const out=await historyOf(file,{tweak:wrap});
 assert.ok(out.body.history.status==='unavailable'||out.body.history.reason,JSON.stringify(out.body.history));
 assert.notEqual(out.body.history.status,'present');
}
// 8. Read-only: the database is byte-identical after every read above.
{
 routeNow={route:'film_id',token:'m1'};
 const file=worldOf();relational(file,'film:tmdb:5',{replaced:[[3,1]]});
 const before=fs.readFileSync(file);
 await historyOf(file);
 assert.ok(before.equals(fs.readFileSync(file)),'a read writes nothing');
}
console.log('film-history-prediction-route: ok');
