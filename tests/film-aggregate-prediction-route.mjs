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
import {readFilmAggregate} from '../src/film-aggregate.js';
import {REQUEST_STATEMENT_BUDGET} from '../src/film-aggregate-resolver.js';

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

import {createPredictionReadFacade,DORMANT_ROUTE} from '../src/film-prediction-read-facade.js';
import {createFilmPredictionRepository} from '../src/film-prediction-repository.js';

const H=c=>c.repeat(64).slice(0,64);
// A relational current prediction written straight into the 0064 tables (the schema constraints still apply): content, generation, version, pointer.
function relational(file,filmId,{rating=4,conflict=false}={}){
 const gen='gen-'+filmId,hash=H('a'),vid=H('b'),G=q(gen),F=q(filmId),T=q(AT);
 sqlite(file,`INSERT INTO film_prediction_fingerprint (film_id,fingerprint_hash,features_json,content_sha256,created_at) VALUES (${F},'${hash}','{}','${H('c')}',${T});`
  +`INSERT INTO film_prediction_fingerprint_generation (film_id,generation_event_id,fingerprint_hash,schema_version,prompt_version,origin,produced,created_at) VALUES (${F},${G},'${hash}',1,1,'legacy_import','unknown',${T});`
  +`INSERT INTO film_prediction_version (film_id,version_id,predicted_rating,probability_4plus,confidence,profile_version,profile_hash,prediction_prompt_version,bound_fingerprint_generation_id,bound_fingerprint_hash,bound_fingerprint_schema_version,payload_json,payload_sha256,created_at) VALUES (${F},'${vid}',${rating},0.6,'medium',3,'${H('d')}',1,${G},'${hash}',1,'{}','${H('e')}',${T});`
  +(conflict?`INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,reason,updated_at) VALUES (${F},'conflict',NULL,${G},'incomparable_holders',${T});`
   :`INSERT INTO film_prediction_pointer (film_id,state,version_id,current_fingerprint_generation_id,updated_at) VALUES (${F},'present','${vid}',${G},${T});`));
}
const envOf=(file,options)=>{const DB=d1Standin(file,options);return {DB,BUCKET:noR2,R2:noR2,calls:DB.calls};};
let routeNow={route:'film_id',token:'m1'};
const factory=(spy=null)=>db=>{spy?.push(db);return createPredictionReadFacade({repository:createFilmPredictionRepository(db),readRoute:async()=>routeNow});};
const readWith=async(file,id,predictionRead,options={})=>{const e=envOf(file,options);const out=await readFilmAggregate(e,id,{predictionRead,...options});return {...out,calls:e.calls};};
const worldOf=({lids=['l5'],ratings=true}={})=>{
 const file=blank();
 film(file,'film:tmdb:5',[['tmdb','5'],...lids.map(l=>['letterboxd',l])]);
 putLinks(file,Object.fromEntries([['tmdb:5','tmdb-5'],...lids.map(l=>['letterboxd:'+l,'tmdb-5'])]));
 putRecord(file,'tmdb-5',{letterboxd:lids[0],tmdb:'5'});
 if(ratings){view(file,'tmdb_5','tmdb-5',{watched:1,rating:4,known:1});for(const l of lids)view(file,l,'tmdb-5',{watched:1,rating:4,known:1});}
 return file;
};

// 1. Default (no facade): the legacy section serves unchanged and costs no extra statement.
{
 const file=worldOf();pointer(file,'l5',3.5);
 const a=await readWith(file,'tmdb_5',null),b=await readWith(file,'tmdb_5',undefined);
 assert.equal(a.body.predictions.source,'d1:prediction_pointer');
 assert.equal(a.calls.queries+a.calls.statements,b.calls.queries+b.calls.statements);
 // a facade whose route is `legacy` serves the same legacy section, and reads no relational row
 routeNow={route:'legacy',token:'m0'};
 const c=await readWith(file,'tmdb_5',factory());
 assert.deepEqual(c.body.predictions,a.body.predictions,'route legacy = the old authority, unchanged');
}
// 2. Route film_id, present: by film.id, no alias needed, no storage id, statements counted in the request budget
{
 routeNow={route:'film_id',token:'m1'};
 const file=worldOf();relational(file,'film:tmdb:5');pointer(file,'l5',1);       // the legacy pointer says 1; the relational one says 4: only the selected authority answers
 const out=await readWith(file,'tmdb_5',factory());
 assert.equal(out.http,200,JSON.stringify(out.body));
 const p=out.body.predictions;
 assert.equal(p.status,'present');assert.equal(p.source,'d1:film_id_prediction');assert.equal(p.filmId,'film:tmdb:5');
 assert.deepEqual(p.current.map(x=>[x.filmId,x.predictedRating,x.confidence]),[['film:tmdb:5',4,'medium']]);
 assert.equal(p.current[0].storageId,undefined,'a film.id is never presented as a legacy storage id');
 assert.ok(!('coverage' in p),'the section does not carry ratings coverage');
 assert.ok(p.token.pointer.startsWith('sha256:')&&p.token.route==='film_id');
 assert.ok(out.calls.queries+out.calls.statements<=REQUEST_STATEMENT_BUDGET);
 assert.deepEqual([out.body.personal.status,out.body.personal.reason],['unavailable','personal_unavailable'],'before the flip the Personal section refuses (AIR-1039)');
}
// 3. Independence from aliases and from ratings coverage: a Film with no authorized alias and no ratings still reads its prediction by film.id
{
 const file=blank();film(file,'film:solo',[]);relational(file,'film:solo',{rating:3});
 const out=await readWith(file,'film:solo',factory());
 assert.equal(out.body.predictions.status,'present',JSON.stringify(out.body.predictions));
 // legacy would have said unknown / no_authorized_alias
 const legacy=await readWith(file,'film:solo',null);
 assert.equal(legacy.body.predictions.reason,'no_authorized_alias');
 // incomplete ratings evidence (ratings held) never turns a relational prediction partial or erases it
 const held=worldOf({ratings:false});relational(held,'film:tmdb:5');
 sqlite(held,"UPDATE ratings_domain_authority SET mode='r2' WHERE id=1");
 const h=await readWith(held,'tmdb_5',factory());
 assert.equal(h.body.predictions.status,'present');
}
// 4. absent / conflict are typed states; an id the facade does not know is unavailable, never absent
{
 const none=worldOf();
 const a=await readWith(none,'tmdb_5',factory());
 assert.deepEqual([a.body.predictions.status,a.body.predictions.reason,a.body.predictions.current],['absent','none',[]]);
 const cf=worldOf();relational(cf,'film:tmdb:5',{conflict:true});
 const c=await readWith(cf,'tmdb_5',factory());
 assert.deepEqual([c.body.predictions.status,c.body.predictions.reason,c.body.predictions.current],['conflict','incomparable_holders',[]]);
 // a failing relational read is unavailable, not absent
 const broken=worldOf();
 const e=envOf(broken,{rewrite:sql=>/film_prediction_pointer/.test(sql)?'SELECT * FROM missing_table':sql});
 const out=await readFilmAggregate(e,'tmdb_5',{predictionRead:factory()});
 assert.equal(out.body.predictions.status,'unavailable');
}
// 5. Route problems are typed and never fall back to the legacy section
{
 const file=worldOf();pointer(file,'l5',3.5);
 const bad=db=>createPredictionReadFacade({repository:createFilmPredictionRepository(db),readRoute:async()=>{throw new Error('boom');}});
 const out=await readWith(file,'tmdb_5',bad);
 assert.deepEqual([out.body.predictions.status,out.body.predictions.reason],['unavailable','prediction_unavailable']);
 const thrower=()=>{throw new Error('factory');};
 assert.equal((await readWith(file,'tmdb_5',thrower)).body.predictions.status,'unavailable');
}
// 6. A route (or pointer) that moves during the read is generation_moved
{
 const file=worldOf();relational(file,'film:tmdb:5');
 let reads=0;
 const moving=db=>createPredictionReadFacade({repository:createFilmPredictionRepository(db),readRoute:async()=>({route:'film_id',token:'m'+(reads++>=3?'x':'')})});
 const out=await readWith(file,'tmdb_5',moving);
 assert.equal(out.body.predictions.status,'unavailable');
 const file2=worldOf();relational(file2,'film:tmdb:5');
 let armed=true;
 const e=envOf(file2,{onBatch:async()=>{}});
 const out2=await readFilmAggregate(e,'tmdb_5',{predictionRead:db=>{const f=createPredictionReadFacade({repository:createFilmPredictionRepository(db),readRoute:async()=>routeNow});const cur=f.current;f.current=async ids=>{const r=await cur(ids);if(armed){armed=false;sqlite(file2,"UPDATE film_prediction_pointer SET updated_at='2026-11-26T10:00:00.000Z' WHERE film_id='film:tmdb:5'");}return r;};return f;}});
 assert.deepEqual([out2.body.predictions.status,out2.body.predictions.reason],['unavailable','generation_moved']);
}
// 7. The branch is read-only and the other sections are unaffected by the route
{
 const file=worldOf();relational(file,'film:tmdb:5');
 const before=fs.readFileSync(file);
 const out=await readWith(file,'tmdb_5',factory());
 assert.ok(Buffer.compare(before,fs.readFileSync(file))===0,'the aggregate wrote nothing');
 for(const name of ['display','watchlist','availability','personal','history'])assert.ok(out.body[name],name+' is still served');
 assert.equal(out.body.availability.source,'published_epg');
}
// 8. The route is pinned across the whole read (review P1.3)
{
 const file=worldOf();relational(file,'film:tmdb:5');pointer(file,'l5',1);
 const seq=list=>{let i=0;return db=>createPredictionReadFacade({repository:createFilmPredictionRepository(db),readRoute:async()=>list[Math.min(i++,list.length-1)]});};
 // legacy chosen, then film_id before the readback: the legacy answer is never served as current
 const moved=await readWith(file,'tmdb_5',seq([{route:'legacy',token:'a'},{route:'film_id',token:'b'}]));
 assert.deepEqual([moved.body.predictions.status,moved.body.predictions.reason],['unavailable','generation_moved'],JSON.stringify(moved.body.predictions));
 // legacy chosen, token only changes
 const tokenOnly=await readWith(file,'tmdb_5',seq([{route:'legacy',token:'a'},{route:'legacy',token:'b'}]));
 assert.equal(tokenOnly.body.predictions.status,'unavailable');
 // legacy stable: unchanged legacy section
 const stable=await readWith(file,'tmdb_5',seq([{route:'legacy',token:'a'}]));
 assert.equal(stable.body.predictions.source,'d1:prediction_pointer');
 // film_id chosen, the token changes before the first keyed read: a moved route, not a fresh selection
 const first=await readWith(file,'tmdb_5',seq([{route:'film_id',token:'a'},{route:'film_id',token:'b'},{route:'film_id',token:'b'}]));
 assert.deepEqual([first.body.predictions.status,first.body.predictions.reason],['unavailable','route_moved'],JSON.stringify(first.body.predictions));
 // film_id chosen, the token changes between the first read and the after-read
 const late=await readWith(file,'tmdb_5',seq([{route:'film_id',token:'a'},{route:'film_id',token:'a'},{route:'film_id',token:'a'},{route:'film_id',token:'c'},{route:'film_id',token:'c'}]));
 assert.deepEqual([late.body.predictions.status,late.body.predictions.reason],['unavailable','generation_moved'],JSON.stringify(late.body.predictions));
 // a DB-backed counted route reader: its statements are charged to the request budget, the after-read reserves them, and a budget that cannot hold them is typed, never half an answer
 const counted=db=>createPredictionReadFacade({repository:createFilmPredictionRepository(db),readRoute:async()=>db.prepare("SELECT 'film_id' AS route, 'g'||mode AS token FROM prediction_domain_authority WHERE id=1").first()});
 const ok=await readWith(file,'tmdb_5',counted);
 assert.equal(ok.body.predictions.status,'present',JSON.stringify(ok.body.predictions));
 assert.ok(ok.calls.queries+ok.calls.statements<=REQUEST_STATEMENT_BUDGET);
 const plain=await readWith(file,'tmdb_5',factory());
 assert.ok(ok.calls.queries+ok.calls.statements>plain.calls.queries+plain.calls.statements,'the route statements are paid by the request');
 const tight=await readWith(file,'tmdb_5',counted,{budgetLimit:12});
 assert.ok(['unavailable'].includes(tight.body?.predictions?.status)||tight.http===503,JSON.stringify(tight.body?.predictions||tight.body));
}
fs.rmSync(root,{recursive:true,force:true});
console.log('film aggregate prediction route: legacy default unchanged, film_id branch by film.id without aliases or ratings coverage, typed absent/conflict/unavailable, moved route fails closed, counted and read-only');
