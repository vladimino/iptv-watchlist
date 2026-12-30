// ADR 0305: a Film whose trusted TMDB movie id answers 404 moves to its successor only on a single IMDb proof. Real migrated schema, injected responses, synthetic ids.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as S from '../src/catalog-enrichment-store.js';
import * as PR from '../src/catalog-enrichment-producer.js';
import {catalogCanonicalFilmFromD1} from '../src/canonical-catalog-reader.js';
import {filmDetailVerdict,filmPageVerdict} from '../src/film-detail-route.js';
import {resolveAdmissionFilm} from '../src/film-admission.js';
import {planAdmissionFilm,discoveryLocalizationUnit} from '../src/canonical-discovery-admission-producer.js';
import {planUnifiedAdmission} from '../src/film-admission-unified.js';
import {resolveSourceIdentitiesEach} from '../src/canonical-producer-workflow.js';
import {res,tools,movie} from './catalog-enrichment-fixtures.mjs';
import {migratedCopy} from './schema-template.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-enrich-dead-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
migratedCopy(template);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
const T='2026-11-26T10:00:00.000Z';
const at=s=>new Date(Date.parse(T)+s*1000).toISOString();
const FILM='film:tmdb:603';
let n=0;
async function world({lid='abc',tmdb='603',control=true,scope='rated'}={}){
 const file=path.join(root,'w-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 for(const text of [VERIFY,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",BASELINE])assert.equal(sqlite(file,text).status,0);
 assert.equal(sqlite(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${FILM}',2,NULL,'Kept','${T}');`+(tmdb?`INSERT INTO film_external_id VALUES ('${FILM}','tmdb','${tmdb}',1,0,NULL);`:'')+(lid?`INSERT INTO film_external_id VALUES ('${FILM}','letterboxd','${lid}',1,0,NULL);`:'')+"DELETE FROM enrichment_signal;").status,0);
 const env={DB:d1Standin(file)};
 let generation=0;
 if(control){
  assert.equal(sqlite(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('${scope}',1,1,1,'${T}');INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('admitted','tmdb:${tmdb||'0'}','${scope==='discovery'?'discovery':'rated'}','',1,'pending','${T}');`).status,0);
  generation=rows(file,'SELECT generation FROM catalog_enrichment_control')[0].generation;
 }
 const lease=await S.acquireLease(env,{leaseId:'lease-'+n+'-aaaaaaaa',now:T});
 if(control&&tmdb){const [signal]=await S.runnableSignals(env,{now:at(1)});assert.equal((await S.consumeSignal(env,{signal,generation,leaseId:lease.leaseId,now:at(1)})).consumed,true);}
 return {file,env,generation,leaseId:lease.leaseId};
}
const step=(w,fetchImpl,now=at(10),over={})=>PR.processFilm(w.env,{filmId:FILM,leaseId:w.leaseId,generation:w.generation,now,tools,fetchImpl,env:w.env,...over});
const DEAD='603',NEW='999';
function upstream({wd=['tt1111111'],successor={},during=null,find={movie_results:[{id:Number(NEW)}],tv_results:[]},merged={}}={}){
 const calls=[];
 const impl=async url=>{
  url=String(url);calls.push(url);
  if(url.startsWith('https://www.imdb.com/title/'))return merged.status?res(merged.status,'',merged.location?{location:merged.location}:{}):res(403,'Forbidden');
  if(url.startsWith('https://api.themoviedb.org/3/find/'))return res(200,JSON.stringify(merged.to&&url.includes(merged.from)?{movie_results:[],tv_results:[]}:find));
  if(url.startsWith('https://api.themoviedb.org/3/movie/'+NEW)){
   if(during&&url.includes('alternative_titles')&&!url.includes('images'))during();
   return res(200,JSON.stringify(movie({id:Number(NEW),original_title:'Kept',...successor})));
  }
  if(url.startsWith('https://api.themoviedb.org/'))return res(404,'{}');
  if(url.startsWith('https://query.wikidata.org/'))return res(200,JSON.stringify({results:{bindings:decodeURIComponent(url).includes('P345')?wd.map(value=>({imdb:{value}})):[]}}));
  throw new Error('unexpected '+url);
 };
 impl.calls=calls;
 return impl;
}
const claims=file=>rows(file,'SELECT film_id,scheme,value,trusted FROM film_external_id ORDER BY film_id,scheme,value').map(r=>[r.film_id,r.scheme,r.value,r.trusted].join(' '));
const untouched=[FILM+' tmdb '+DEAD+' 1'];
// the Film reaches the state of the four production cases: anchor checked, rows created by a 404, core part in deferred repair
async function dead(){
 const w=await world({lid:null});
 assert.equal((await step(w,upstream())).state,'replan');
 await step(w,upstream(),at(11));
 sqlite(w.file,"UPDATE catalog_enrichment_state SET status='deferred_repair',failure_class='repairable',failures=8,retry_at=NULL WHERE part<>'film' AND source='tmdb'");
 return w;
}
const attempt=(w,up,seconds=20,over)=>step(w,up,at(seconds),over);
const later=days=>days*86400;
const reset=w=>sqlite(w.file,"UPDATE catalog_enrichment_state SET retry_at=NULL WHERE part<>'film'");

// ADR 0219 amendment 2026-12-26: the answer that stops the part still runs the lookup, and a proven successor reopens the stopped rows.
for(const failures of [19,155]){
 const w=await dead(),up=upstream();
 sqlite(w.file,"UPDATE catalog_enrichment_state SET failures="+failures+",failure_signature='not_found' WHERE part<>'film' AND source='tmdb'");
 assert.deepEqual((await attempt(w,up)).reason,'tmdb_successor');
 assert.equal((await attempt(w,up,21)).state,'replan');
 assert.deepEqual(rows(w.file,"SELECT DISTINCT status,failures FROM catalog_enrichment_state WHERE part NOT IN ('film','release') AND source='tmdb'").map(r=>[r.status,r.failures]),[['due',0]]);
}
// Wikidata proof: the same film.id takes the successor, the dead id is kept untrusted and still opens the Film.
{
 const w=await dead(),up=upstream();
 const result=await attempt(w,up);
 assert.deepEqual([result.state,result.reason],['replan','tmdb_successor']);
 assert.deepEqual(claims(w.file),[FILM+' tmdb '+NEW+' 1',FILM+' tmdb_dead '+DEAD+' 0']);
 assert.equal(up.calls.some(url=>url.includes('letterboxd.com')),false);
 const proof=JSON.parse(rows(w.file,"SELECT provenance_json AS p FROM film_external_id WHERE scheme='tmdb'")[0].p);
 assert.deepEqual([proof.imdb,proof.evidence,proof.replaced],['tt1111111',['wikidata'],DEAD]);
 // the ordinary enrichment then re-checks the anchors and refreshes the Film from the successor
 assert.equal((await attempt(w,up,21)).state,'replan');
 await attempt(w,up,22);
 assert.equal(rows(w.file,"SELECT status FROM catalog_enrichment_state WHERE part='core' AND source='tmdb'")[0].status,'complete');
 const found=await catalogCanonicalFilmFromD1(w.env,DEAD);
 assert.deepEqual([found.state,found.film.tmdbId],['found',NEW]);
 // Decision 6 on the Film page read too (AIR-1302): the old address opens the Film and its document redirects to the permalink.
 const page=await filmDetailVerdict(w.env,'tmdb_'+DEAD);
 assert.deepEqual([page.verdict,page.filmId,page.apiStatus,page.requested],['found',FILM,200,{scheme:'tmdb_movie',value:DEAD}]);
 const doc=await filmPageVerdict(w.env,'tmdb_'+DEAD);
 assert.deepEqual([doc.htmlStatus,doc.permalink],[200,'/film/tmdb:603'],'the document redirects to the Film permalink, not to the old id');
 assert.equal((await filmDetailVerdict(w.env,'tmdb_5550001')).verdict,'absent','an id no Film ever had stays absent');
 // Negative: two Films keeping the same dead id name none; a successor that is a TV id (ADR 0327) is not followed.
 sqlite(w.file,`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:other',2,'${T}');INSERT INTO film_external_id VALUES ('film:other','tmdb_dead','${DEAD}',0,0,NULL);`);
 assert.equal((await filmDetailVerdict(w.env,'tmdb_'+DEAD)).verdict,'absent');
 assert.equal((await catalogCanonicalFilmFromD1(w.env,DEAD)).state,'absent');
 sqlite(w.file,`DELETE FROM film_external_id WHERE film_id='film:other';UPDATE film_external_id SET scheme='tmdb_tv' WHERE film_id='${FILM}' AND scheme='tmdb';`);
 assert.equal((await filmDetailVerdict(w.env,'tmdb_'+DEAD)).verdict,'absent','a bare movie id of a Film now on TV names no Film');
}
// A merged IMDb title: the old id resolves to nothing, IMDb's redirect names the surviving one.
{
 const w=await dead();
 const merged={from:'tt1111111',to:true,status:301,location:'/title/tt3333333/?ref_=x'};
 assert.equal((await attempt(w,upstream({merged}))).reason,'tmdb_successor');
 const proof=JSON.parse(rows(w.file,"SELECT provenance_json AS p FROM film_external_id WHERE scheme='tmdb'")[0].p);
 assert.deepEqual([proof.imdb,proof.imdbRedirectedFrom],['tt3333333','tt1111111']);
}
// A refusal, a plain page or a foreign or same-id target is no evidence.
for(const merged of [{},{status:200},{status:301,location:'https://example.com/title/tt3333333/'},{status:301,location:'/title/tt1111111/'}]){
 const w=await dead();
 const up=upstream({find:{movie_results:[],tv_results:[]},merged});
 assert.equal((await attempt(w,up)).report.deadTmdb.reason,'imdb_unresolved');
 assert.equal(up.calls.filter(url=>url.startsWith('https://www.imdb.com/')).length,1);
 assert.deepEqual(claims(w.file),untouched);
}
// Every doubt moves nothing.
for(const [name,options,reason] of [
 ['no IMDb id anywhere',{wd:[]},'no_imdb_evidence'],
 ['two different IMDb ids',{wd:['tt1111111','tt2222222']},'imdb_ids_disagree'],
 ['the IMDb id resolves to nothing',{find:{movie_results:[],tv_results:[]}},'imdb_unresolved'],
 ['the IMDb id is a TV show',{find:{movie_results:[],tv_results:[{id:80346}]}},'imdb_is_tv'],
 ['several movies',{find:{movie_results:[{id:1},{id:2}],tv_results:[]}},'imdb_several_movies'],
]){
 const w=await dead(),up=upstream(options);
 const result=await attempt(w,up);
 assert.equal(result.report.deadTmdb.reason,reason,name);
 assert.deepEqual(claims(w.file),untouched,name);
 // paced: the next pass asks neither Wikidata nor /find
 reset(w);
 const again=upstream(options);
 await attempt(w,again,later(2));
 assert.equal(again.calls.filter(url=>!url.startsWith('https://api.themoviedb.org/3/movie/')&&!url.includes('rdfs')).some(url=>url.includes('/find/')||decodeURIComponent(url).includes('P345')),false,name+': paced');
}
// A survivor that already exists needs a merge: not done.
{
 const w=await dead();
 sqlite(w.file,`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:${NEW}',2,'${T}');INSERT INTO film_external_id VALUES ('film:tmdb:${NEW}','tmdb','${NEW}',1,0,NULL);`);
 assert.equal((await attempt(w,upstream())).report.deadTmdb.reason,'successor_exists');
 assert.equal(claims(w.file).includes(FILM+' tmdb '+DEAD+' 1'),true);
}
// A first 404 (the core part not yet in deferred repair) and a spent run budget ask nothing.
{
 const w=await dead(),up=upstream();
 await attempt(w,up,20,{deadIds:{left:0}});
 sqlite(w.file,"UPDATE catalog_enrichment_state SET status='due',failures=1,retry_at=NULL WHERE part<>'film' AND source='tmdb'");
 await attempt(w,up,21);
 assert.equal(up.calls.some(url=>url.includes('/find/')),false);
 assert.deepEqual(claims(w.file),untouched);
}
// The successor must look like the Film: a title or a person, and a close year.
{
 const other={original_title:'Other',title:'Other',translations:{translations:[]},alternative_titles:{titles:[]},credits:{cast:[{id:7,name:'Lead Actor'}],crew:[]}};
 for(const [seed,successor,reason] of [
  ['',other,'successor_does_not_match'],
  [`INSERT INTO film_metadata (film_id,schema_version,year,genres_json,payload_json,updated_at) VALUES ('${FILM}',1,1990,'[]','{}','${T}')`,{},'successor_year_differs'],
  [`UPDATE film SET original_title=NULL WHERE id='${FILM}'`,{},'successor_nothing_to_compare'],
 ]){
  const w=await dead();
  if(seed)assert.equal(sqlite(w.file,seed).status,0);
  assert.equal((await attempt(w,upstream({successor}))).report.deadTmdb.reason,reason);
  assert.deepEqual(claims(w.file),untouched,reason);
 }
 // a shared cast member alone is enough, whatever the titles say
 const w=await dead();
 assert.equal(sqlite(w.file,`INSERT INTO person VALUES ('person:tmdb_actor/7','actor/tmdb_7',1,'${T}');INSERT INTO film_person_credit VALUES ('${FILM}','person:tmdb_actor/7','actor',0)`).status,0);
 assert.equal((await attempt(w,upstream({successor:other}))).reason,'tmdb_successor');
}
// Outside the scope: nothing is asked and nothing moves.
for(const [seed,reason] of [
 [`INSERT INTO film_external_id VALUES ('${FILM}','letterboxd','abc',1,0,NULL)`,'has_letterboxd_claim'],
 [`INSERT INTO film_external_id VALUES ('${FILM}','tmdb','604',0,0,NULL)`,'claims_not_single'],
 [`UPDATE film SET canonical_identity='tmdb:604' WHERE id='${FILM}'`,'canonical_identity_differs'],
 [`INSERT INTO film_dimension (film_id,dimension,status,attempts,next_action,updated_at) VALUES ('${FILM}','identity','reviewed',0,'none','${T}')`,'identity_owner_held'],
]){
 const w=await dead(),up=upstream();
 assert.equal(sqlite(w.file,seed).status,0,reason);
 const result=await attempt(w,up);
 if(result.report?.deadTmdb)assert.equal(result.report.deadTmdb.reason,reason);
 assert.equal(up.calls.some(url=>url.includes('/find/')),false,reason);
 assert.equal(claims(w.file).some(row=>row.includes('tmdb_dead')),false,reason);
}
// A fact that appears while the sources are read fails the batch whole.
{
 const w=await dead();
 const during=()=>sqlite(w.file,`INSERT OR IGNORE INTO film_external_id VALUES ('${FILM}','tmdb_tv','5',0,0,NULL)`);
 assert.equal((await attempt(w,upstream({during}))).report.deadTmdb.reason,'write_refused');
 assert.deepEqual(claims(w.file),[...untouched,FILM+' tmdb_tv 5 0']);
}
// Another 404 reason than not-found is not a removed record.
{
 const w=await dead(),up=upstream();
 sqlite(w.file,"UPDATE catalog_enrichment_state SET failure_signature='unreadable_credits' WHERE part<>'film' AND source='tmdb'");
 await attempt(w,up,20,{deadIds:{left:1}});
 assert.equal(up.calls.some(url=>url.includes('/find/')),false);
}
// Afterwards the dead id belongs to the moved Film: no second claim and no new Film from any admission.
{
 const w=await dead();
 await attempt(w,upstream());
 const target=await resolveAdmissionFilm(w.env,DEAD);
 assert.equal(target.held,'retired_tmdb_id');
 const planned=await planAdmissionFilm(w.env,{tmdbId:DEAD,title:'X'});
 assert.deepEqual([planned.id,planned.noop,planned.add],[FILM,true,[]]);
 assert.equal((await planUnifiedAdmission(w.env,{tmdb:DEAD})).reason,'tmdb_retired');
 // a stale Russian title of the removed record is not planned for the moved Film at all
 const entry={tmdbId:DEAD,canonicalIdentity:'tmdb:'+DEAD,title:'Матрица',titleSource:{source:'tmdb',language:'ru',languageBasis:'explicit',languageValue:'Матрица',observedAt:T}};
 assert.equal(await discoveryLocalizationUnit(w.env,{tmdb_id:DEAD,payload_json:JSON.stringify(entry),generation:1},T),null);
 const identity=await resolveSourceIdentitiesEach(w.env,['tmdb_'+DEAD]);
 assert.equal(identity.byId.get('tmdb_'+DEAD).target,FILM);
}
console.log('catalog enrichment dead TMDB id: ok');
