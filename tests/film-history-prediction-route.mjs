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
// A relational prediction written straight into the 0064 tables with a CONSISTENT payload (digest and version identity hold). `replaced` are lineage versions:
// [rating, day, {confidence, runId, detail, bigPayload}]. `pointer:false` leaves no pointer row (lineage evidence only).
function relational(file,filmId,{rating=4,replaced=[],conflict=false,pointer=true,day=28,currentGen=null,currentRun=null}={}){
 const F=q(filmId),hash=H('a'),G=q('gen-'+filmId),G2=q('gen2-'+filmId);
 const payloadOf=(r,d,extra={})=>({filmId,predictedRating:r,probability4Plus:0.6,confidence:extra.confidence||'medium',generatedAt:'2026-09-'+String(d).padStart(2,'0')+'T10:00:00.000Z',fingerprintHash:hash,fingerprintSchemaVersion:1,...(extra.bigPayload?{blob:'x'.repeat(extra.bigPayload)}:{})});
 const version=(payload,extra={})=>{const text=JSON.stringify(payload),id=versionIdOf(payload);
  return {id,sql:`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,run_id,generated_at,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${F},'${id}',${payload.predictedRating},0.6,${q(payload.confidence)},3,'${H('d')}',2,${q(extra.runId||'run-x')},${q(payload.generatedAt)},${extra.gen?q(extra.gen):extra.current?q(currentGen||'gen-'+filmId):G},'${hash}',1,${q(text)},'${sha256(text)}',${T});`};};
 let sql=`INSERT INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES (${F},'${hash}','{}','${sha256('{}')}',${T});`
  +`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,created_at) VALUES (${F},${G},'${hash}',1,1,'legacy_import','unknown',${T});`
  +`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,created_at) VALUES (${F},${G2},'${hash}',1,1,'legacy_import','unknown',${T});`;
 const old=replaced.map(([r,d,extra={}])=>{const v=version(payloadOf(r,d,extra),extra);
  if(extra.gen)sql+=`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,run_id,input_digest,produced,produced_fields_json,generated_at,created_at) VALUES (${F},${q(extra.gen)},'${hash}',1,1,'submit',${q(extra.genRun||'run-g')},'digest','partial',${q(JSON.stringify(Array.from({length:100},(_,k)=>'field'+k)))},${T},${T});`;
  sql+=v.sql+`INSERT INTO film_prediction_lineage (film_id,version_id,replaced_at,reason,detail_json) VALUES (${F},'${v.id}','2026-09-${String(d+1).padStart(2,'0')}T10:00:00.000Z','${extra.reason||'superseded'}',${extra.detail?q(JSON.stringify({note:extra.detail})):'NULL'});`;return v.id;});
 if(currentGen)sql+=`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,run_id,input_digest,produced,produced_fields_json,generated_at,created_at) VALUES (${F},${q(currentGen)},'${hash}',1,1,'submit',${q(currentRun||'run-c')},'digest','partial',${q(JSON.stringify(Array.from({length:100},(_,k)=>'field'+k)))},${T},${T});`;
 const cur=version(payloadOf(rating,day),{runId:currentRun||'run-cur',current:true});
 sql+=cur.sql;
 if(pointer)sql+=conflict?`INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,reason,updated_at) VALUES (${F},'conflict',NULL,${currentGen?q(currentGen):G2},'incomparable_holders',${T});`
  :`INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,updated_at) VALUES (${F},'present','${cur.id}',${currentGen?q(currentGen):G2},${T});`;
 sqlite(file,sql);
 return {current:cur.id,old};
}
globalThis.fetch=()=>{throw new Error('network must not be touched');};
let routeNow={route:'film_id',token:'m1'};
const factory=db=>createPredictionReadFacade({repository:createFilmPredictionRepository(db),readRoute:async()=>routeNow});
const worldOf=({aliases=true}={})=>{
 const file=blank();
 film(file,'film:tmdb:5',aliases?[['tmdb','5'],['letterboxd','l5']]:[]);
 if(aliases){
  putLinks(file,{'tmdb:5':'tmdb-5','letterboxd:l5':'tmdb-5'});
  putRecord(file,'tmdb-5',{letterboxd:'l5',tmdb:'5'});
  view(file,'tmdb_5','tmdb-5',{watched:1,rating:4,known:1});view(file,'l5','tmdb-5',{watched:1,rating:4,known:1});
 }
 return file;
};
const historyOf=async(file,{predictionRead=factory,options={},limit=100,cursor,tweak,id='tmdb_5',budgetLimit}={})=>{
 const DB=d1Standin(file,options);const env={DB,BUCKET:noBucket};
 const sources=createFilmHistorySources(env,{predictionRead});
 const wrapped=tweak?tweak(sources):sources;
 const out=await readFilmHistory(env,id,{limit,cursor,sources:wrapped,...(budgetLimit?{budgetLimit}:{})});
 return {...out,calls:DB.calls};
};
const predictionEvents=out=>out.body.history.events.filter(e=>e.type==='prediction');
const sqlSeen=[];

// 1. Default sources and a legacy-route facade: the legacy envelope is exact (no new source key, same events); only the pinned route joins the sources digest.
{
 const file=worldOf();
 const a=await historyOf(file,{predictionRead:null});
 assert.equal(a.http,200,JSON.stringify(a.body));
 assert.deepEqual(Object.keys(a.body.history.sources),['predictions','legacyLog','profile','diaryHistory','diaryState'],'no relational key in the legacy envelope');
 assert.ok(!('route' in a.body.history)&&!('personal' in a.body.history));
 routeNow={route:'legacy',token:'m0'};
 const b=await historyOf(file);
 assert.deepEqual(b.body.history.events,a.body.history.events);
 assert.deepEqual(Object.keys(b.body.history.sources),Object.keys(a.body.history.sources));
 assert.equal(b.body.history.status,a.body.history.status);
 // legacy route pinned: legacy chosen, film_id at the readback
 let reads=0;
 const moved=await historyOf(file,{predictionRead:db=>createPredictionReadFacade({repository:createFilmPredictionRepository(db),readRoute:async()=>reads++<1?{route:'legacy',token:'m0'}:{route:'film_id',token:'m1'}})});
 assert.deepEqual([moved.body.history.status,moved.body.history.reason],['unavailable','generation_moved'],JSON.stringify(moved.body.history));
 // legacy chosen, only the token moves
 reads=0;
 const tokenOnly=await historyOf(file,{predictionRead:db=>createPredictionReadFacade({repository:createFilmPredictionRepository(db),readRoute:async()=>({route:'legacy',token:reads++<1?'a':'b'})})});
 assert.deepEqual([tokenOnly.body.history.status,tokenOnly.body.history.reason],['unavailable','generation_moved']);
}
// 2. Route film_id, present with lineage: version facts, provenance, stable version identity, typed lineage reason.
{
 routeNow={route:'film_id',token:'m1'};
 const file=worldOf();
 const ids=relational(file,'film:tmdb:5',{rating:4.5,replaced:[[3,1,{confidence:'low',runId:'run-a',reason:'superseded'}],[3.5,5,{confidence:'high',runId:'run-b',reason:'reconciled_dominated',detail:'because'}]]});
 const out=await historyOf(file);
 assert.equal(out.http,200,JSON.stringify(out.body));
 const h=out.body.history,events=predictionEvents(out);
 assert.equal(events.length,3);
 assert.deepEqual(Object.keys(h.sources),['filmPredictions','legacyLog','diaryHistory','diaryState']);
 assert.ok(events.every(e=>e.storageId==='film:tmdb:5'&&e.identity==='film:tmdb:5|prediction|version|'+e.provenance.versionId),'one bundle of the canonical Film, identity by version');
 const byRating=Object.fromEntries(events.map(e=>[e.predictedRating,e]));
 assert.equal(byRating[4.5].position,'current');assert.equal(byRating[4.5].provenance.versionId,ids.current);
 assert.equal(byRating[4.5].runId,'run-cur');assert.equal(byRating[4.5].predictionPromptVersion,2);assert.equal(byRating[4.5].provenance.boundGenerationId,'gen-film:tmdb:5');assert.equal(byRating[4.5].provenance.currentGenerationId,'gen2-film:tmdb:5','the independent current generation is kept apart from the bound one');
 assert.equal(byRating[3].confidence,'low');assert.equal(byRating[3].runId,'run-a');assert.equal(byRating[3].replacedAt,'2026-09-02T10:00:00.000Z');assert.equal(byRating[3].provenance.lineageReason,'superseded');
 assert.equal(byRating[3.5].confidence,'high');assert.equal(byRating[3.5].provenance.lineageReason,'reconciled_dominated');assert.deepEqual(byRating[3.5].provenance.lineageDetail,{note:'because'});
 assert.equal(byRating[3].generatedAt,'2026-09-01T10:00:00.000Z');assert.equal(byRating[3].tasteProfileVersion,3);assert.equal(byRating[3].fingerprintHash,H('a'));
 assert.ok(events.every(e=>e.version.status==='none'&&e.version.r2Key===null));
 assert.deepEqual(h.current.prediction.status,'present');
 assert.deepEqual(h.current.prediction.values.map(v=>[v.filmId,v.value.predictedRating,v.provenance.versionId]),[['film:tmdb:5',4.5,ids.current]]);
 assert.deepEqual(h.route,{route:'film_id',token:'m1'});
 // identity is stable when a newer lineage row enters the window
 const before=new Set(events.map(e=>e.identity));
 sqlite(file,`INSERT INTO film_prediction_version SELECT film_id,'${H('f')}',2,0.6,'low',3,profile_hash,2,'run-n','2026-09-30T10:00:00.000Z',bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at FROM film_prediction_version WHERE version_id='${ids.old[0]}';INSERT INTO film_prediction_lineage (film_id,version_id,replaced_at,reason,detail_json) VALUES ('film:tmdb:5','${H('f')}','2026-09-30T11:00:00.000Z','superseded',NULL);`);
 const after=await historyOf(file);
 const afterIds=new Set(predictionEvents(after).map(e=>e.identity));
 for(const id of before)assert.ok(afterIds.has(id),'an earlier event keeps its identity: '+id);
 assert.equal(afterIds.size,before.size+1);
 // pagination over relational events
 const p1=await historyOf(file,{limit:2});
 assert.equal(p1.body.history.events.length,2);assert.ok(p1.body.history.page.nextCursor);
 const p2=await historyOf(file,{limit:2,cursor:p1.body.history.page.nextCursor});
 assert.equal(p2.http,200,JSON.stringify(p2.body));
 assert.equal(p2.body.history.events.length,p1.body.history.page.total-2);
 assert.ok(out.calls.queries+out.calls.statements<=40,'inside the request statement budget');
}
// 3. Bounds: an ignored huge payload body and a huge detail are never read or returned; the recheck reports its real rows and bytes.
{
 routeNow={route:'film_id',token:'m1'};
 const file=worldOf();
 relational(file,'film:tmdb:5',{replaced:[[3,1,{bigPayload:300000,detail:'Q'.repeat(5000)}]]});
 const seen=[];let readback=null;
 const out=await historyOf(file,{options:{onQuery:async text=>{seen.push(text);}},tweak:sources=>({...sources,recheck:async(list,ctx)=>{const r=await sources.recheck(list,ctx);if(list.some(item=>item.source==='filmPredictions'))readback=r;return r;}})});
 assert.equal(out.http,200,JSON.stringify(out.body));
 assert.ok(!seen.some(text=>/payload_json/.test(text)),'the payload body is never selected');
 assert.ok(!JSON.stringify(out.body).includes('xxxxxxxx')&&!JSON.stringify(out.body).includes('QQQQQ'),'neither the payload nor the oversized detail is returned');
 const old=predictionEvents(out).find(e=>e.position==='history');
 assert.equal(old.provenance.lineageDetailOmitted,true);assert.ok(old.provenance.lineageDetailBytes>2000);
 const rf=readback.tokens.find(item=>item.source==='filmPredictions');
 assert.equal(rf.status,'recorded');
 assert.ok(readback.bytes>0&&readback.scanned>=2,'the recheck charges the lineage and generation rows and bytes it read: '+JSON.stringify([readback.bytes,readback.scanned]));
 // the cumulative ceiling refuses instead of admitting silently
 putRecord(file,'tmdb-5',{letterboxd:'l5',tmdb:'5'},{rating:{value:4,observedAt:AT,source:'owner',observationId:'o1'},ratingHistory:[{kind:'first_observed',recordedAt:AT,value:4,observedAt:AT,source:'owner',observationId:'o1'}]});
 const tight=await historyOf(file,{tweak:sources=>({...sources,async predictionByFilm(args,ctx){return sources.predictionByFilm(args,{...ctx,limits:{maxBytes:50,maxScanned:5000}});}})});
 assert.deepEqual([tight.body.history.status,tight.body.history.reason,tight.body.history.predictions,tight.body.history.personal],['partial','history_source_over_cap',{status:'unavailable',reason:'history_source_over_cap'},{status:'read'}],JSON.stringify(tight.body.history));
 assert.deepEqual([tight.body.history.current.prediction,predictionEvents(tight),tight.body.history.sources.filmPredictions],[{status:'unknown',reason:'history_source_over_cap',values:[]},[],[]],'an unread prediction is unknown, never absent');
 assert.equal(tight.body.history.current.rating.status,'present','AIR-651: the proved Personal part is not hidden by the Predictions source');
}
// 4. The Predictions substate is proved by its own read: absent, conflict (with and without lineage), absent pointer with lineage evidence, unknown.
{
 routeNow={route:'film_id',token:'m1'};
 const none=await historyOf(worldOf());
 assert.equal(none.http,200);assert.deepEqual(none.body.history.current.prediction,{status:'absent',values:[]});assert.deepEqual(none.body.history.sources.filmPredictions,['missing']);
 const c=worldOf();relational(c,'film:tmdb:5',{conflict:true});
 const conflict=await historyOf(c);
 assert.equal(conflict.http,200,JSON.stringify(conflict.body));
 assert.deepEqual([conflict.body.history.current.prediction.status,conflict.body.history.current.prediction.reason,conflict.body.history.current.prediction.values],['conflict','incomparable_holders',[]],'a proven conflict is never reported as absent');
 const l=worldOf();relational(l,'film:tmdb:5',{pointer:false,replaced:[[3,1]]});
 const lineageOnly=await historyOf(l);
 assert.equal(lineageOnly.body.history.current.prediction.status,'absent');
 assert.equal(predictionEvents(lineageOnly).length,1,'a missing current does not erase the lineage evidence');
 assert.deepEqual(lineageOnly.body.history.sources.filmPredictions,['recorded']);
 const f=worldOf();relational(f,'film:tmdb:5');
 const failing=await historyOf(f,{options:{rewrite:sql=>/film_prediction_pointer/.test(sql)?'SELECT * FROM no_such_table':sql}});
 assert.equal(failing.body.history.current.prediction.status,'unknown');
 assert.equal(failing.body.history.current.prediction.reason,'prediction_source_unreadable');
 assert.equal(failing.body.history.status,'partial');assert.equal(predictionEvents(failing).length,0,'an unreadable read serves no current value');
}
// 5. Independence from aliases and ratings: the Personal part is withdrawn and typed, the Predictions history stays.
{
 routeNow={route:'film_id',token:'m1'};
 const noAlias=worldOf({aliases:false});relational(noAlias,'film:tmdb:5',{replaced:[[3,1]]});
 const a=await historyOf(noAlias,{id:'film:tmdb:5'});
 assert.equal(a.http,200,JSON.stringify(a.body));
 assert.deepEqual([a.body.history.status,a.body.history.reason],['partial','no_authorized_alias']);
 assert.deepEqual(a.body.history.personal,{status:'unavailable',reason:'no_authorized_alias'});
 assert.equal(a.body.history.current.prediction.status,'present');
 assert.deepEqual(a.body.history.events.map(e=>e.type),['prediction','prediction'],'no Personal fact is manufactured');
 // ratings not open
 const unopened=worldOf();relational(unopened,'film:tmdb:5');
 sqlite(unopened,"UPDATE ratings_domain_authority SET cutover='held' WHERE id=1");
 const u=await historyOf(unopened);
 assert.equal(u.http,200,JSON.stringify(u.body));
 assert.equal(u.body.history.personal.status,'unavailable');assert.equal(u.body.history.status,'partial');
 assert.equal(u.body.history.current.prediction.status,'present');
 // ratings moved during the read: the Personal facts are withdrawn, the independently fenced Predictions part stays
 const moved=worldOf();relational(moved,'film:tmdb:5');
 let flipped=false;
 const m=await historyOf(moved,{tweak:sources=>({...sources,recheck:async(list,ctx)=>{sqlite(moved,"UPDATE ratings_view SET actual_rating=2 WHERE alias_id='l5';UPDATE ratings_document SET etag='moved' WHERE key='letterboxd/facts/links.json'");flipped=true;return sources.recheck(list,ctx);}})});
 assert.equal(m.http,200,JSON.stringify(m.body));
 assert.ok(flipped);
 assert.equal(m.body.history.current.prediction.status,'present');
 assert.equal(m.body.history.status,'partial');
 assert.deepEqual(m.body.history.events.map(e=>e.type),['prediction'],'no Personal fact survives a moved ratings read');
}
// 6. Route problems and a moved route: the Predictions are typed unavailable, no legacy fallback, no mixed answer. AIR-651: an unreadable route hides no proved Personal fact; a route that MOVES still refuses the page.
{
 const file=worldOf();relational(file,'film:tmdb:5');putRecord(file,'tmdb-5',{letterboxd:'l5',tmdb:'5'},{rating:{value:4,observedAt:AT,source:'owner',observationId:'o1'},ratingHistory:[{kind:'first_observed',recordedAt:AT,value:4,observedAt:AT,source:'owner',observationId:'o1'}]});
 const bad=await historyOf(file,{predictionRead:db=>createPredictionReadFacade({repository:createFilmPredictionRepository(db),readRoute:async()=>{throw new Error('boom');}})});
 assert.deepEqual([bad.body.history.status,bad.body.history.reason],['partial','prediction_unavailable'],JSON.stringify(bad.body.history));
 const seenBad=[];
 const boom=db=>createPredictionReadFacade({repository:createFilmPredictionRepository(db),readRoute:async()=>{throw new Error('boom');}});
 pointer(file,'tmdb_5',1);
 for(const out of [await historyOf(file,{predictionRead:boom,options:{onQuery:async text=>{seenBad.push(String(text));}}})]){
  const h=out.body.history;
  assert.deepEqual([out.http,h.status,h.reason,h.predictions,h.personal,h.route],[200,'partial','prediction_unavailable',{status:'unavailable',reason:'prediction_unavailable'},{status:'read'},{route:null,problem:'prediction_unavailable'}],JSON.stringify(h));
  assert.deepEqual(h.events.map(event=>[event.type,event.value]),[['rating',4]],'the proved rating stays');
  assert.deepEqual([h.current.prediction,predictionEvents(out)],[{status:'unknown',reason:'prediction_unavailable',values:[]},[]],'no legacy fallback, no mixed answer');
  assert.equal(h.current.rating.status,'present');
 }
 assert.deepEqual(seenBad.filter(text=>/FROM (film_)?prediction_(pointer|lineage|profile)/.test(text)),[],'no prediction authority is read under an unreadable route');
 // Neither part: no history, both reasons.
 const heldRatings=worldOf();sqlite(heldRatings,"UPDATE ratings_domain_authority SET cutover='held' WHERE id=1");
 const nothing=await historyOf(heldRatings,{predictionRead:boom});
 assert.deepEqual([nothing.http,nothing.body.history.status,nothing.body.history.reason,nothing.body.history.events,nothing.body.history.personal],[200,'unavailable','prediction_unavailable',undefined,{status:'unavailable',reason:'ratings_held'}]);
 let reads=0;
 const moving=db=>createPredictionReadFacade({repository:createFilmPredictionRepository(db),readRoute:async()=>({route:'film_id',token:'m'+(reads++>=3?'2':'1')})});
 const moved=await historyOf(file,{predictionRead:moving});
 assert.deepEqual([moved.body.history.status,moved.body.history.reason],['unavailable','generation_moved'],JSON.stringify(moved.body.history));
 // film_id chosen, the token changes before the first keyed read
 reads=0;
 const early=db=>createPredictionReadFacade({repository:createFilmPredictionRepository(db),readRoute:async()=>({route:'film_id',token:reads++<1?'a':'b'})});
 const e=await historyOf(file,{predictionRead:early});
 assert.deepEqual([e.body.history.status,e.body.history.reason],['unavailable','generation_moved'],JSON.stringify(e.body.history));
 // a DB-backed counted route reader pays its statements in the request budget
 const counted=db=>createPredictionReadFacade({repository:createFilmPredictionRepository(db),readRoute:async()=>db.prepare("SELECT 'film_id' AS route, 'g'||mode AS token FROM prediction_domain_authority WHERE id=1").first()});
 const ok=await historyOf(file,{predictionRead:counted});
 assert.equal(ok.body.history.current.prediction.status,'present',JSON.stringify(ok.body.history));
 const plain=await historyOf(file);
 assert.ok(ok.calls.queries+ok.calls.statements>plain.calls.queries+plain.calls.statements,'route statements are paid by the request');
 assert.ok(ok.calls.queries+ok.calls.statements<=40);
}
// 7. Read-only.
{
 routeNow={route:'film_id',token:'m1'};
 const file=worldOf();relational(file,'film:tmdb:5',{replaced:[[3,1]]});
 const before=fs.readFileSync(file);
 await historyOf(file);
 assert.ok(before.equals(fs.readFileSync(file)),'a read writes nothing');
}
// 8. Second-review residuals: occurrence provenance, Personal failure separation, zero old-authority statements, real counted-budget refusals.
{
 routeNow={route:'film_id',token:'m1'};
 // P1.1a: the same content under a distinct occurrence is stated as such; an invalidated occurrence is visible; the movement of an occurrence is a moved read.
 const file=worldOf();relational(file,'film:tmdb:5',{replaced:[[3,1]]});
 const a=await historyOf(file);
 const cur=predictionEvents(a).find(e=>e.position==='current').provenance;
 assert.equal(cur.boundGeneration.state,'present');assert.equal(cur.currentGeneration.state,'present');
 assert.equal(cur.currentGeneration.sameOccurrenceAsBound,false);assert.equal(cur.currentGeneration.sameContentAsBound,true);
 assert.equal(cur.currentGeneration.invalidatedAt,null);
 sqlite(file,"UPDATE film_prediction_fingerprint_generation SET invalidated_at='2026-11-30T00:00:00.000Z' WHERE generation_event_id='gen2-film:tmdb:5'");
 const inv=await historyOf(file);
 assert.equal(predictionEvents(inv).find(e=>e.position==='current').provenance.currentGeneration.invalidatedAt,'2026-11-30T00:00:00.000Z');
 const mover=worldOf();relational(mover,'film:tmdb:5');
 const mv=await historyOf(mover,{tweak:sources=>({...sources,recheck:async(list,ctx)=>{sqlite(mover,"UPDATE film_prediction_fingerprint_generation SET invalidated_at='2026-11-30T00:00:00.000Z' WHERE generation_event_id='gen2-film:tmdb:5'");return sources.recheck(list,ctx);}})});
 assert.notEqual(mv.body.history.status,'present',JSON.stringify(mv.body.history));
 assert.ok(!(mv.body.history.events||[]).some(e=>e.type==='prediction'&&e.position==='current'&&e.provenance?.currentGeneration?.invalidatedAt===null),'a moved occurrence is never served as the earlier fact');
 // P1.2a: a failing Personal document is a Personal failure; the Predictions survive and say so.
 const broken=worldOf();relational(broken,'film:tmdb:5',{replaced:[[3,1]]});
 const pb=await historyOf(broken,{tweak:sources=>({...sources,async legacyLog(){throw new Error('legacy log document unreadable');}})});
 assert.equal(pb.http,200,JSON.stringify(pb.body));
 assert.equal(pb.body.history.current.prediction.status,'present',JSON.stringify(pb.body.history));
 assert.equal(pb.body.history.personal.status,'unavailable',JSON.stringify(pb.body.history.personal));
 assert.ok(predictionEvents(pb).length>=2,'the prediction events survive a Personal failure');
 assert.notEqual(pb.body.history.status,'present');
 // P1.3a/b: on the film_id route (injected non-legacy route reader) no statement touches the real old Predictions authority tables, an attempt would throw, and the object store is never asked for a Predictions key.
 const OLD=/\bprediction_(domain_authority|pointer|lineage|profile|version|bundle|document|queue|run|lease)\b/;
 const seen=[],keys=[];
 const bucket={head:async key=>{keys.push(key);return null;},get:async key=>{keys.push(key);return null;},list:async()=>{keys.push('list');return {objects:[]};}};
 const clean=worldOf();relational(clean,'film:tmdb:5',{replaced:[[3,1]]});
 const watch=text=>{seen.push(text);if(OLD.test(text))throw new Error('old Predictions authority read: '+text.slice(0,80));};
 const DB=d1Standin(clean,{onQuery:async text=>watch(text),onBatch:async statements=>{for(const statement of statements)watch(statement.text);}});
 const env={DB,BUCKET:bucket};
 const out=await readFilmHistory(env,'tmdb_5',{limit:100,sources:createFilmHistorySources(env,{predictionRead:factory})});
 assert.equal(out.body.history.current.prediction.status,'present',JSON.stringify(out.body.history));
 assert.ok(seen.some(text=>/film_prediction_pointer/.test(text)),'the relational pointer was read (the probe sees statements)');
 assert.ok(!seen.some(text=>OLD.test(text)),'no old Predictions authority statement: '+seen.filter(text=>OLD.test(text)).join(' | '));
 assert.ok(!keys.some(key=>/prediction/i.test(String(key))),'no object store read of a Predictions key: '+keys.join(','));
 // P1.4a: the request statement budget refuses typed at every stage (initial route, pointer/lineage, recheck) and never throws or serves a partial prediction.
 const counted=db=>createPredictionReadFacade({repository:createFilmPredictionRepository(db),readRoute:async()=>db.prepare("SELECT 'film_id' AS route, 'g'||mode AS token FROM prediction_domain_authority WHERE id=1").first()});
 const world=worldOf();relational(world,'film:tmdb:5',{replaced:[[3,1]]});
 const full=await historyOf(world,{predictionRead:counted});
 const used=full.calls.queries+full.calls.statements;
 assert.ok(used<=40,'a normal film stays at half of the request ceiling: '+used);
 const reasons=new Set();
 for(let limit=1;limit<=used+1;limit++){
  const r=await historyOf(world,{predictionRead:counted,budgetLimit:limit});
  if(r.http===503){assert.equal(r.body.identity.reason,'budget_exceeded','limit '+limit+' '+JSON.stringify(r.body).slice(0,300));reasons.add('identity:budget_exceeded');continue;}
  assert.equal(r.http,200,'limit '+limit+' '+JSON.stringify(r.body).slice(0,300));
  const h=r.body.history;
  if(h?.status==='unavailable'){assert.equal(typeof h.reason,'string');reasons.add(h.reason);assert.ok(!h.events,'no partial answer at limit '+limit);}
  assert.ok(r.calls.queries+r.calls.statements<=limit,'accounting holds at limit '+limit+': '+(r.calls.queries+r.calls.statements));
  if(h?.status!=='unavailable')assert.ok(['present','partial'].includes(h.status),'a non-refusal is a served answer at limit '+limit+': '+JSON.stringify(h).slice(0,200));
 }
 assert.ok(reasons.has('budget_exceeded')&&reasons.has('identity:budget_exceeded'),'a counted refusal is typed budget_exceeded: '+[...reasons]);
 // Statement accounting: the same normal read at the full budget serves the Film and stays within it.
 assert.ok(['present','partial'].includes(full.body.history.status),JSON.stringify(full.body.history));
}
// 9. Third-review residuals: Personal containment at the final fence, no-alias pagination, honest bounded accounting.
{
 routeNow={route:'film_id',token:'m1'};
 const budgetError=()=>Object.assign(new Error('budget'),{code:'budget_exceeded'});
 // P1.2b: a Predictions-only history (no authorized alias) pages on; an alias change is refused by the alias comparison.
 const bare=worldOf({aliases:false});relational(bare,'film:tmdb:5',{replaced:[[2,1],[3,2],[4,3],[5,4]]});
 const first=await historyOf(bare,{limit:2,id:'film:tmdb:5'});
 assert.equal(first.http,200,JSON.stringify(first.body));
 assert.equal(first.body.history.personal.reason,'no_authorized_alias');
 assert.ok(first.body.history.page.total>=5&&first.body.history.page.nextCursor,JSON.stringify(first.body.history.page));
 let walked=first.body.history.events.map(e=>e.identity),cursor=first.body.history.page.nextCursor,pages=1;
 while(cursor){
  const next=await historyOf(bare,{limit:2,cursor,id:'film:tmdb:5'});
  assert.equal(next.http,200,JSON.stringify(next.body));
  walked=walked.concat(next.body.history.events.map(e=>e.identity));cursor=next.body.history.page.nextCursor;pages++;
 }
 assert.ok(pages>=3&&new Set(walked).size===walked.length&&walked.length===first.body.history.page.total,'stable no-alias pagination walks every event once: '+pages);
 claim(bare,'film:tmdb:5','letterboxd','l9');
 const changed=await historyOf(bare,{limit:2,cursor:first.body.history.page.nextCursor,id:'film:tmdb:5'});
 assert.ok([409,503].includes(changed.http),'an alias change refuses the old cursor: '+changed.http+' '+JSON.stringify(changed.body).slice(0,200));
 // The final ratings statement fails: a withdrawn Personal part, Predictions kept, coverage and sources stated incomplete/withdrawn, no stale cursor.
 const finalFail=async({cursor,limit=100}={})=>{
  const file=worldOf();relational(file,'film:tmdb:5',{replaced:[[3,1],[2,2]]});
  let armed=false;
  const out=await historyOf(file,{limit,cursor,options:{onQuery:async text=>{if(armed&&/ratings_domain_authority/.test(text))throw new Error('ratings final statement failed');}},
   tweak:sources=>({...sources,recheck:async(list,ctx)=>{const r=await sources.recheck(list,ctx);if(list.some(item=>item.source==='filmPredictions'))armed=true;return r;}})});
  return out;
 };
 const ff=await finalFail();
 assert.equal(ff.http,200,JSON.stringify(ff.body).slice(0,400));
 assert.equal(ff.body.history.personal.status,'unavailable',JSON.stringify(ff.body.history.personal));
 assert.equal(ff.body.history.current.prediction.status,'present');
 assert.equal(ff.body.history.coverage.status,'incomplete');
 assert.ok(ff.body.history.coverage.reason,'the public coverage states why');
 assert.deepEqual(ff.body.history.sources.legacyLog.concat(ff.body.history.sources.diaryHistory,ff.body.history.sources.diaryState),[],'no withdrawn source claim');
 assert.deepEqual([...new Set(ff.body.history.events.map(e=>e.type))],['prediction'],'only the Predictions survive');
 assert.equal(ff.body.history.status,'partial');
 // the same at the final fence with a cursor issued before the withdrawal: refused, never re-issued
 const ok=await historyOf((()=>{const f=worldOf();relational(f,'film:tmdb:5',{replaced:[[3,1],[2,2]]});return f;})(),{limit:1});
 assert.ok(ok.body.history.page.nextCursor);
 // (a cursor from another file's read would not match its tokens, so build both reads on one file)
 const same=worldOf();relational(same,'film:tmdb:5',{replaced:[[3,1],[2,2]]});
 const p1=await historyOf(same,{limit:1});
 let armed2=false;
 const p2=await historyOf(same,{limit:1,cursor:p1.body.history.page.nextCursor,options:{onQuery:async text=>{if(armed2&&/ratings_domain_authority/.test(text))throw new Error('ratings final statement failed');}},
  tweak:sources=>({...sources,recheck:async(list,ctx)=>{const r=await sources.recheck(list,ctx);if(list.some(item=>item.source==='filmPredictions'))armed2=true;return r;}})});
 assert.deepEqual([p2.http,p2.body.error,p2.body.reason],[409,'history_changed','source_changed'],JSON.stringify(p2.body).slice(0,300));
 // A failing Personal recheck (head) withdraws only the Personal part; a shared budget refusal stays typed.
 const pr=worldOf();relational(pr,'film:tmdb:5',{replaced:[[3,1]]});
 const headFail=await historyOf(pr,{tweak:sources=>({...sources,recheck:async(list,ctx)=>{if(!list.some(item=>item.source==='filmPredictions')&&list.some(item=>item.source!=='predictionRoute'))throw new Error('personal head failed');return sources.recheck(list,ctx);}})});
 assert.equal(headFail.http,200,JSON.stringify(headFail.body).slice(0,300));
 assert.equal(headFail.body.history.personal.status,'unavailable');assert.equal(headFail.body.history.current.prediction.status,'present');
 assert.ok(predictionEvents(headFail).length>=2);
 const headBudget=await historyOf(pr,{tweak:sources=>({...sources,recheck:async(list,ctx)=>{if(!list.some(item=>item.source==='filmPredictions')&&list.some(item=>item.source!=='predictionRoute'))throw budgetError();return sources.recheck(list,ctx);}})});
 assert.equal(headBudget.body.history.status,'unavailable');assert.equal(headBudget.body.history.reason,'budget_exceeded');
 // P1.4b: the accounting is that of the bounded projections actually read, absent and conflict included.
 const {HISTORY_WINDOW}=await import('../src/film-prediction-repository.js');
 assert.equal(HISTORY_WINDOW,80,'the sources pre-admission mirrors the repository window');
 const capture=async(file,{limits}={})=>{
  let read=null,again=null,refusedRecheck=null;
  const out=await historyOf(file,{tweak:sources=>({...sources,
   async predictionByFilm(args,ctx){read=await sources.predictionByFilm(args,ctx);return read;},
   recheck:async(list,ctx)=>{const r=await sources.recheck(list,ctx);if(list.some(item=>item.source==='filmPredictions')){again=r;refusedRecheck=await sources.recheck(list,{...ctx,limits:{maxBytes:10,maxScanned:5}});}return r;}})});
  return {out,read,again,refusedRecheck};
 };
 const absent=worldOf();
 const ab=await capture(absent);
 assert.equal(ab.read.status,'missing');assert.equal(ab.read.scanned,1,'the pointer lookup is charged even when the answer is absent');assert.ok(ab.read.bytes>0);
 const cf=worldOf();relational(cf,'film:tmdb:5',{conflict:true,replaced:[[3,1]]});
 const cc=await capture(cf);
 assert.equal(cc.read.status,'recorded');assert.ok(cc.read.scanned>=1+1+1+1,'pointer row (conflict too), window row, probe entry and generation rows: '+cc.read.scanned);
 assert.ok(cc.again.scanned>0&&cc.again.bytes>0,'the recheck charges its token projections');
 // a recheck under a cap too small for the bounded worst case is refused before any read
 const ref=cc.refusedRecheck.tokens.find(item=>item.source==='filmPredictions');
 assert.equal(ref.status,'over_cap');assert.equal(cc.refusedRecheck.scanned,0);assert.equal(cc.refusedRecheck.bytes,0);
 // a large lineage: the whole window with a 1900-byte detail on every row stays under the stated worst case, and the probe is bounded by window + 1
 const big=worldOf();relational(big,'film:tmdb:5',{replaced:Array.from({length:84},(_,i)=>[1+(i%5),1+(i%27),{detail:'Q'.repeat(1900),reason:'superseded'}])});
 const bg=await capture(big);
 assert.equal(bg.read.status,'recorded');
 assert.ok(bg.read.scanned<=1+80+81+82,'bounded scans: '+bg.read.scanned);
 assert.ok(bg.read.bytes<=2000+80*3500+82*2500&&bg.read.bytes>80*1900,'bounded bytes: '+bg.read.bytes);
 assert.ok(bg.again.scanned<=256&&bg.again.bytes<=100000,'the recheck stays under its own caps: '+JSON.stringify([bg.again.bytes,bg.again.scanned]));
 // the cumulative request ceiling refuses instead of admitting silently
 let calls=0,refusal=null;
 await historyOf(big,{budgetLimit:100000,tweak:sources=>({...sources,async predictionByFilm(args,ctx){
  let r;
  for(;calls<400;){r=await sources.predictionByFilm(args,ctx);calls++;if(r.status==='over_cap'){refusal=r;break;}}
  return r;}})});
 assert.ok(refusal,'the cumulative ceiling refuses within 400 reads');
 assert.ok(refusal.bytes<1000000&&calls>5,'refused by the cumulative request ceiling, not by the per-source cap: '+JSON.stringify([calls,refusal.bytes]));
}
// 10. UI QA fixtures: with FILM_HISTORY_QA_DUMP=<dir> the real responses of representative film_id states (real 0064 fixtures, real aggregate) are written for scripts/qa/film-history-film-id-qa.mjs. Without it nothing is written.
if(process.env.FILM_HISTORY_QA_DUMP){
 routeNow={route:'film_id',token:'m1'};
 const out=process.env.FILM_HISTORY_QA_DUMP;fs.mkdirSync(out,{recursive:true});
 const PAGE=Number(process.env.FILM_HISTORY_QA_PAGE||20);
 const chain=async(name,file,{id='tmdb_5',options={},tweak}={})=>{
  const pages=[];let cursor;
  for(let i=0;i<20;i++){
   const r=await historyOf(file,{limit:PAGE,cursor,id,options,tweak});
   pages.push({cursor:cursor||null,http:r.http,body:r.body});
   cursor=r.body?.history?.page?.nextCursor;if(!cursor)break;
  }
  fs.writeFileSync(path.join(out,name+'.json'),JSON.stringify(pages));
 };
 const many=Array.from({length:30},(_,i)=>[1+(i%5),1+(i%27),{reason:'superseded'}]);
 const full=worldOf();relational(full,'film:tmdb:5',{replaced:many});await chain('present-paginated',full);
 const conflict=worldOf();relational(conflict,'film:tmdb:5',{conflict:true,replaced:[[3,1],[4,2]]});await chain('conflict',conflict);
 const bare=worldOf({aliases:false});relational(bare,'film:tmdb:5',{replaced:[[3,1],[4,2]]});await chain('partial-no-alias',bare,{id:'film:tmdb:5'});
 const withdrawn=worldOf();relational(withdrawn,'film:tmdb:5',{replaced:[[3,1]]});
 await chain('partial-personal-withdrawn',withdrawn,{tweak:sources=>({...sources,async legacyLog(){throw new Error('legacy log unreadable');}})});
 const none=worldOf();await chain('absent',none);
 routeNow={route:'film_id',token:'m1'};
}
// 11. Fourth-review residuals (P1.4c): bounds that hold for the legal widest rows, no materialization beyond the allowance, one recheck allowance.
{
 routeNow={route:'film_id',token:'m1'};
 const WIDE='\u{20000}'.repeat(300);       // 300 characters (the 0064 bound), 4 octets each
 const CJK='\u6f22'.repeat(300);           // 300 characters, 3 octets each
 const longId=i=>String(i).padStart(3,'0')+CJK.slice(3);
 const longRun=i=>('\u6f22'.repeat(97)+String(i).padStart(3,'0'));
 const escaped='"\\\u0001\n\t/'.repeat(100);
 const versions=Array.from({length:80},(_,i)=>[1+(i%5),1+(i%27),{gen:longId(i),genRun:longRun(i),runId:longRun(i),detail:escaped.slice(0,1500),reason:'superseded'}]);
 const wideFile=worldOf();relational(wideFile,'film:tmdb:5',{replaced:versions,currentGen:WIDE,currentRun:'\u{20000}'.repeat(100)});
 const dbOf=(file,options={})=>d1Standin(file,options);
 // the pointer row, widest legal (300-character 4-octet ids, 100-character 4-octet run): below the reserved constant
 {
  const db=dbOf(wideFile);
  const facade=createPredictionReadFacade({repository:createFilmPredictionRepository(db),readRoute:async()=>routeNow});
  const only=worldOf();relational(only,'film:tmdb:5',{currentGen:WIDE,currentRun:'\u{20000}'.repeat(100)});
  const b=await createPredictionReadFacade({repository:createFilmPredictionRepository(dbOf(only)),readRoute:async()=>routeNow}).historyBundle('film:tmdb:5',{tokensOnly:true,generationIds:()=>[],maxBytes:1000000});
  assert.equal(b.bundle.outcome.state,'present');
  assert.ok(b.bundle.bytes>2000&&b.bundle.bytes<8192,'the widest legal pointer row stays under the reserved allowance: '+b.bundle.bytes);
  void facade;
 }
 // no materialization beyond the allowance: the statements themselves cut the rows
 {
  const rowStats={read:0,written:0};
  const repo=createFilmPredictionRepository(dbOf(wideFile,{rowStats}));
  const full=await repo.readLineageFacts('film:tmdb:5',{tokensOnly:true,maxBytes:10000000});
  assert.equal(full.truncated,false);assert.equal(full.rows.length,80);
  const allowance=30000;
  rowStats.read=0;
  const cut=await repo.readLineageFacts('film:tmdb:5',{tokensOnly:true,maxBytes:allowance});
  assert.equal(cut.truncated,true,'an allowance below the window is reported as a cut');
  assert.ok(cut.rows.length<80&&cut.bytes<=allowance,'rows and probe stay inside the allowance: '+JSON.stringify([cut.rows.length,cut.bytes]));
  assert.ok(rowStats.read<=cut.rows.length+81+1,'the database returned no row beyond the allowance: '+rowStats.read+' rows for '+cut.rows.length);
  const ids=full.rows.map(row=>row.bound_fingerprint_generation_id);
  const genFull=await repo.readGenerationFacts('film:tmdb:5',ids,{tokensOnly:true,maxBytes:10000000});
  assert.equal(genFull.truncated,false);assert.equal(genFull.rows.length,80);
  rowStats.read=0;
  const genCut=await repo.readGenerationFacts('film:tmdb:5',ids,{tokensOnly:true,maxBytes:20000});
  assert.equal(genCut.truncated,true);assert.ok(genCut.rows.length<80&&genCut.bytes<=20000,JSON.stringify([genCut.rows.length,genCut.bytes]));
  assert.ok(rowStats.read<=genCut.rows.length+1,'generation rows beyond the allowance were not returned: '+rowStats.read);
  const none=await repo.readGenerationFacts('film:tmdb:5',ids,{tokensOnly:true,maxBytes:0});
  assert.equal(none.rows.length,0);assert.equal(none.truncated,true,'an allowance that leaves no row is a cut, not an empty answer');
 }
 // the first read of this legal long-id window is served; the recheck of it does not fit its 100 KB ceiling and is refused typed, never read past
 const first=await historyOf(wideFile,{id:'film:tmdb:5'});
 assert.deepEqual([first.body.history.status,first.body.history.reason],['unavailable','history_source_over_cap'],JSON.stringify(first.body.history).slice(0,300));
 // cumulative request ceiling: pre-refused with ZERO statements once the remainder cannot hold the pointer row
 const sized=worldOf();relational(sized,'film:tmdb:5',{replaced:Array.from({length:60},(_,i)=>[1+(i%5),1+(i%27),{detail:'Q'.repeat(1900)}])});
 let statements=0;const results=[];
 await historyOf(sized,{budgetLimit:100000,options:{onQuery:async()=>{statements++;},onBatch:async list=>{statements+=list.length;}},tweak:sources=>({...sources,async predictionByFilm(args,ctx){
  let r;
  for(let i=0;i<600;i++){const before=statements;r=await sources.predictionByFilm(args,ctx);results.push({status:r.status,delta:statements-before,bytes:r.bytes});if(r.status==='over_cap'&&results.filter(x=>x.status==='over_cap'&&x.delta===0).length>=2)break;}
  return r;}})});
 const refusedWithoutReads=results.filter(x=>x.status==='over_cap'&&x.delta===0);
 assert.ok(refusedWithoutReads.length>=1,'a remainder that cannot hold the pointer row is refused with zero extra bundle reads: '+JSON.stringify(results.slice(-4)));
 assert.ok(results.some(x=>x.status==='over_cap'&&x.delta>0&&x.bytes>0),'the first refusal was a cut inside the statements and its materialized bytes were charged');
 // ONE recheck allowance: the Personal portion gets what the Predictions portion left, never a second full ceiling
 const shared=worldOf();relational(shared,'film:tmdb:5',{replaced:[[3,1],[2,2]]});
 const calls=[];
 const ok=await historyOf(shared,{tweak:sources=>({...sources,recheck:async(list,ctx)=>{const r=await sources.recheck(list,ctx);calls.push({predictions:list.some(item=>item.source==='filmPredictions'),limits:ctx.limits,bytes:r.bytes,scanned:r.scanned});return r;}})});
 assert.equal(ok.http,200);
 assert.equal(calls.length,2);assert.equal(calls[0].predictions,true,'the Predictions portion is read first');
 assert.equal(calls[1].limits.maxBytes,100000-calls[0].bytes);assert.equal(calls[1].limits.maxScanned,256-calls[0].scanned);
 assert.ok(calls[0].bytes+calls[1].bytes<=100000&&calls[0].scanned+calls[1].scanned<=256,'one allowance in total');
 // an exhausted allowance withdraws the Personal part typed and keeps the Predictions
 const spent=await historyOf(shared,{tweak:sources=>({...sources,recheck:async(list,ctx)=>{const r=await sources.recheck(list,ctx);return list.some(item=>item.source==='filmPredictions')?{...r,bytes:100000,scanned:r.scanned}:r;}})});
 assert.equal(spent.http,200,JSON.stringify(spent.body).slice(0,300));
 assert.equal(spent.body.history.personal.status,'unavailable');assert.equal(spent.body.history.personal.reason,'history_source_over_cap');
 assert.equal(spent.body.history.current.prediction.status,'present');
}
console.log('film-history-prediction-route: ok');
