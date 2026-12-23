// ADR 0186 (AIR-569), review of PR 845: the Watchlist read routes through the PRODUCTION BUNDLE against an instrumented sqlite D1 and R2 (the harness of AIR-412/AIR-541). Offline: no Cloudflare,
// Letterboxd, TMDB or production. Covered: the joined shows of a new trusted member survive GET /api/programme with `availableUntil`; a blocked identity claim attaches nothing; a held authority is a
// typed 503 and never degrades into the programme or an EPG copy; a transient D1 fault answers only from a validated standalone Watchlist mirror; the marker move after the read is a retryable 409.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {loadBundle,buildScenario,root,SITE} from './get-write-audit-lib.mjs';
import {d1Standin} from './d1-standin.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import * as PublishedEpg from '../src/published-epg.js';
import * as Watchlist from '../src/watchlist-d1.js';
import {POST_G1_CAPTURE_SQL} from './personal-g1-numbered.mjs';
import {nonFunctional} from './suite-gate.mjs';
import {catalogEmbeddedCast} from '../src/canonical-catalog-reader.js';
import {mergeFilms, mutateFilm} from '../src/canonical-mutations.js';
import {plan as fanoutPlan, fanoutSql, oracle as fanoutOracle, stats as fanoutStats} from './support/cohort-fanout.mjs';

const bundle=await loadBundle(),scenario=await buildScenario('d1');
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;";
const NOW=Date.now(),PAST=new Date(NOW-3600000).toISOString();
const RUN2='33333333-3333-4333-8333-333333333333';
const w1={id:'w1',tmdbId:'42',title:'Hot Film',original:'Hot Film',year:2020,runtime:100,genres:[],directors:[],actors:[],shows:[]};
const SHOW={channel:'Ch 1',start:NOW+3600000,end:NOW+3600000+7200000};
const member=(lid,title)=>({id:lid,title,year:2021,url:'https://letterboxd.com/film/'+lid+'/'});
let counter=0;
const put=(bucket,key,value)=>bucket.objects.set(key,{text:typeof value==='string'?value:JSON.stringify(value),customMetadata:{}});
class Bucket extends MemoryBucket{
 constructor(){super();this.writes=[];this.gets=[];}
 async put(key,body,options){this.writes.push('put:'+key);return super.put(key,body,options);}
 async delete(key){this.writes.push('delete:'+key);return super.delete(key);}
 async get(key){this.gets.push(key);return super.get(key);}
}
const MIRROR=key=>key==='programme.json'||key==='watchlist.json'||/^epg\/(generations\/[^/]+\/(programme|watchlist)|published-generation)\.json$/.test(key);
// One database per case: Film/Person open, a second published generation whose programme carries a Discovery-assigned catalog row with a stored confirmed show for TMDB 90,
// a Watchlist snapshot [w1, new1], and (optionally) a canonical Film that owns TMDB 90 and the Letterboxd id `new1`.
async function arrange({fresh=false,owner=null,stale=0,slot=true,placeholder=false,typed=false,cohort=0,admitted=null,canonical='trusted',snapshot=true,storedCast=false,marker="UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;",mirrors=null}={}){
 const file=path.join(root,'w'+(counter++)+'.sqlite');fs.copyFileSync(scenario.dbFile,file);
 const db=d1Standin(file);db.sql(OPEN);db.sql(POST_G1_CAPTURE_SQL); // production after G1: the numbered file's batch also inserts the capture row
 // AIR-558: the view index (read by GET /api/catalog/available) is derived from D1, so the ratings domain the scenario template drops is installed again here, open.
 {const lines=fs.readFileSync('migrations/0010_ratings_authority.sql','utf8').split('\n');db.sql([...lines.slice(53,84),...lines.slice(92,95)].join('\n'));}db.sql("UPDATE ratings_domain_authority SET mode='d1', cutover='open'");
 const bucket=new Bucket();
 for(const [key,item] of scenario.snapshot)if(!MIRROR(key))bucket.objects.set(key,{text:item.text,customMetadata:{}});
 const movie=n=>({status:'resolved',reason:null,link:{type:'movie',id:String(n)},links:[],attributes:{types:['movie'],ids:[String(n)]}});
 const sealedNew=typed?{id:'new1',title:'New Film',year:2021,url:'https://letterboxd.com/film/new1/',poster:null,original:'New Film',runtime:100,genres:[],directors:[],actors:[],tmdbId:'90',tmdbLink:movie(90),shows:[],scheduleKnown:true}:{id:'new1',title:'New Film',year:2021,url:'https://letterboxd.com/film/new1/',poster:null,original:null,runtime:null,genres:[],directors:[],actors:[],tmdbLink:{status:'unresolved'},shows:[],scheduleKnown:false,availableUntil:'2020-01-01T00:00:00.000Z'};
 const cohortFilms=Array.from({length:cohort},(_,i)=>({id:'c'+i,title:'Cohort '+i,year:2001,url:'https://letterboxd.com/film/c'+i+'/',poster:null,original:'Cohort '+i,runtime:100,genres:[],directors:storedCast?[{id:'stored-d'+(i%2),name:'Stored director '+(i%2)}]:[],actors:storedCast?[{id:'stored-a'+(i%2),name:'Stored actor '+(i%2)}]:[],tmdbId:String(1000+i),tmdbLink:movie(1000+i),shows:[],scheduleKnown:true}));
 const staleFilms=Array.from({length:stale},(_,i)=>({id:'st'+i,title:'Stale '+i,year:2000,url:'https://letterboxd.com/film/st'+i+'/',poster:null,genres:[],shows:[],scheduleKnown:false}));
 const sealedFilms=placeholder||typed?[w1,...cohortFilms,...staleFilms,...(fresh?[]:[sealedNew])]:[w1,...cohortFilms];
 // `owner`: a sealed member (no longer in the snapshot) that holds TMDB 90 under another Letterboxd id.
 if(owner)sealedFilms.push({id:'old1',tmdbId:'90',title:'New Film',original:'New Film',year:2021,runtime:100,genres:[],directors:[],actors:[],shows:owner});
 const programme={runId:RUN2,updatedAt:PAST,watchlistCount:sealedFilms.length,films:sealedFilms,stats:{}};
 const published=await PublishedEpg.publishGeneration({DB:db,BUCKET:bucket},{programmeRunId:RUN2,phase:'published',expectedProgrammeRunId:'22222222-2222-4222-8222-222222222222',programme,watchlist:{updatedAt:PAST,films:sealedFilms}},{now:NOW});
 assert.ok(published.pointed,'the second generation is published');
 // A Discovery-assigned catalog slot is a show row of the run (basis `discovery`), as in production; the sealed document never carries `catalogFilms`.
 if(slot)db.sql("INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,basis,match_reason) VALUES ('"+RUN2+"','tmdb_90','ch1',"+SHOW.start+","+SHOW.end+",'"+SHOW.channel+"','discovery','slot')");
 if(canonical){
  db.sql("INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:90',1,'"+PAST+"')");
  db.sql("INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:90','tmdb','90',1,0,NULL),('film:tmdb:90','letterboxd','new1',1,"+(canonical==='blocked'?1:0)+",NULL)");
 }
 db.sql("UPDATE watchlist_authority SET mode='d1',generation=1,writes='open' WHERE id=1;");
 if(snapshot){
  for(let i=0;i<stale;i++){db.sql("INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:"+(200+i)+"',1,'"+PAST+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:"+(200+i)+"','tmdb','"+(200+i)+"',1,0,NULL),('film:tmdb:"+(200+i)+"','letterboxd','st"+i+"',1,0,NULL)");}
  if(cohort){let q='';for(let i=0;i<cohort;i++){const n=1000+i;q+="INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:"+n+"',1,'"+PAST+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:"+n+"','tmdb','"+n+"',1,0,NULL),('film:tmdb:"+n+"','letterboxd','c"+i+"',1,0,NULL);INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES ('film:tmdb:"+n+"','localization','provisional','wikidata','v1',NULL,'Когорта "+i+"',NULL,'"+PAST+"');";}db.sql(q);}
  const admittedFilms=admitted==null?cohortFilms:cohortFilms.slice(0,admitted);
  const out=await Watchlist.publishSnapshot(db,[member('w1','Hot Film'),...admittedFilms.map(film=>member(film.id,film.title)),...staleFilms.map(film=>member(film.id,film.title)),member('new1','New Film')],{scanId:'s1',observedAt:PAST,completedAt:PAST},{now:NOW-1000});
  assert.equal(out.ok,true,JSON.stringify(out));
 }
 db.sql("UPDATE watchlist_authority SET mode='epg',generation=0,writes='open' WHERE id=1;");
 if(marker)db.sql(marker);
 if(mirrors)mirrors(bucket);
 return {file,db,bucket};
}
async function call(pathname,made,{fail=null,failBatch=null,message='D1 DB is overloaded',after=null,beforeBatch=null}={}){
 const writes=[];
 const db=d1Standin(made.file,{onBatch:async statements=>{const text=statements.map(item=>item.text).join(' ; ');if(beforeBatch)await beforeBatch(text);if(failBatch&&failBatch(text))throw new Error(message);},onQuery:async text=>{if(/^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(text))writes.push(text.slice(0,60));if(fail&&fail(text))throw new Error(message);if(after)await after(text);}});
 const env={BUCKET:made.bucket,DB:db,TMDB_API_READ_ACCESS_TOKEN:'t',EPG_CHECKPOINT_DB_OPTIONAL:'standin'};
 const log=console.log,logs=[];console.log=line=>{logs.push(String(line));};
 let response;try{response=await bundle.worker.fetch(new Request(SITE+pathname),env,{waitUntil(){}});}finally{console.log=log;}
 const text=await response.text();let body=null;try{body=JSON.parse(text);}catch{}
 return {status:response.status,body,headers:response.headers,writes,bucket:made.bucket,logs};
}

// ===== 1. P1: the joined shows of a new trusted member survive /api/programme =====
{
 const r=await call('/api/programme',await arrange());
 assert.equal(r.status,200,JSON.stringify(r.body).slice(0,300));
 assert.deepEqual(r.body.films.map(film=>film.id),['w1','new1'],'membership and order from the snapshot');
 const fresh=r.body.films[1];
 assert.equal(fresh.shows.length,1,'a trusted new member with a stored confirmed catalog show keeps it through programmeWithWatchlist');
 assert.equal(fresh.shows[0].channel,'Ch 1');
 assert.equal(fresh.availableUntil,new Date(SHOW.start+72*3600000).toISOString(),'availableUntil comes from the joined show');
 assert.equal(fresh.scheduleKnown,undefined);
 assert.deepEqual(r.writes,[],'a read writes nothing');assert.deepEqual(r.bucket.writes,[]);
 const timing=r.logs.filter(line=>line.includes('"programme_stages"')).map(line=>JSON.parse(line));
 assert.equal(timing.length,1,'AIR-993: one timing line per programme read');
 assert.deepEqual(Object.keys(timing[0]),['event','programme','watchlist','catalog','titles','reviews','cast','finish']);
 const w=await call('/api/watchlist',await arrange());
 assert.equal(w.status,200);assert.deepEqual(w.body.films.map(film=>film.id),['w1','new1']);assert.equal(w.body.films[1].shows.length,1);
 assert.equal(w.body.snapshot.version,1);assert.equal(w.body.snapshot.stale,false);
}

// ===== 1b. AIR-697 Outbreak: a sealed placeholder in BOTH the programme and the watchlist, the canonical claim arriving after publication =====
{
 const made=await arrange({placeholder:true});
{made.db.sql("INSERT INTO film_metadata (film_id,schema_version,year,poster,url,genres_json,payload_json,updated_at) VALUES ('film:tmdb:90',1,2021,'https://image.tmdb.org/t/p/w342/poster.jpg','https://letterboxd.com/film/new1/','[\"Drama\"]','{}','"+PAST+"')");}
 const before=fs.readFileSync(made.file);
 for(const route of ['/api/programme','/api/watchlist']){
  const r=await call(route,made);
  assert.equal(r.status,200,route+' '+JSON.stringify(r.body).slice(0,300));
  assert.deepEqual(r.body.films.map(film=>film.id),['w1','new1'],route+': membership and order, no duplicate');
  const up=r.body.films[1];
  assert.equal(String(up.tmdbId),'90',route+': the proof-gated identity survives');
  assert.equal(up.shows.length,1,route+': the joined show survives');assert.equal(up.shows[0].channel,'Ch 1');
  assert.equal(up.scheduleKnown,undefined,route+': a known schedule');
  assert.equal(up.poster,'https://image.tmdb.org/t/p/w342/poster.jpg',route+': the live overlay paints film_metadata.poster');
  assert.deepEqual(up.genres,['Drama'],route+': an empty sealed list does not mask known canonical data');
  assert.deepEqual(up.tmdbLink,{status:'resolved',link:{type:'movie',id:'90'}},route+': the typed movie-link proof of the verified sole owner');
  assert.deepEqual([up.shows[0].channel,up.shows[0].start,up.shows[0].end],[SHOW.channel,SHOW.start,SHOW.end],route+': exact slot coordinates');
  assert.notEqual(up.availableUntil,'2020-01-01T00:00:00.000Z',route+': no sealed availability field leaks');
  assert.equal(up.id,'new1',route+': the member keeps its own id');
  assert.equal(up.title,null,route+': a proven member with no canonical title does not keep the document title');
  assert.equal(up.titleState,'title_missing',route+': the absence is typed');
  assert.equal(up.titleLabel,'original',route+': the page labels the original');
  assert.ok((up.aliases||[]).includes('New Film'),route+': the member title stays searchable');
  assert.equal(r.body.films[0].tmdbId,'42',route+': an existing non-placeholder member is untouched');
  assert.deepEqual(r.writes,[],route+' writes nothing');assert.deepEqual(r.bucket.writes,[]);
 }
 assert.deepEqual(fs.readFileSync(made.file),before,'the database file is byte-identical after both reads');
 const prog=await call('/api/programme',made);
 assert.equal(prog.body.films[1].availableUntil,new Date(SHOW.start+72*3600000).toISOString());
 {
  const r=await call('/api/programme',await arrange({placeholder:true,slot:false}));
  assert.equal(String(r.body.films[1].tmdbId),'90');assert.deepEqual(r.body.films[1].shows,[]);assert.equal(r.body.films[1].scheduleKnown,false,'no slot: unknown, not an empty fact');assert.equal(r.body.films[1].availableUntil??null,null,'no sealed availability leaks into an unknown schedule');
 }
 for(const canonical of ['blocked',null]){
  const r=await call('/api/programme',await arrange({placeholder:true,canonical}));
  assert.equal(r.body.films[1].tmdbId,undefined,String(canonical)+': no proof, no upgrade');
  assert.deepEqual(r.body.films[1].shows,[]);assert.equal(r.body.films[1].scheduleKnown,false);
 }
}

// ===== 1b-tv. ADR 0262: an admitted TV Film upgrades the sealed placeholder as a catalog card, without a movie tmdbId =====
{
 const made=await arrange({placeholder:true,canonical:null,slot:false});
 made.db.sql("DELETE FROM film_external_id WHERE film_id='film:tmdb:90';DELETE FROM film WHERE id='film:tmdb:90';");
 made.db.sql("INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('film:tmdb_tv:61859',1,'tmdb_tv:61859','Chernobyl','"+PAST+"')");
 made.db.sql("INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb_tv:61859','tmdb_tv','61859',1,0,NULL),('film:tmdb_tv:61859','letterboxd','new1',1,0,NULL)");
 made.db.sql("INSERT INTO film_metadata (film_id,schema_version,year,poster,url,genres_json,payload_json,updated_at) VALUES ('film:tmdb_tv:61859',1,2019,'https://image.tmdb.org/t/p/w342/tv.jpg','https://letterboxd.com/film/new1/','[\"Drama\"]','{}','"+PAST+"')");
 made.db.sql("INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES ('film:tmdb_tv:61859','localization','provisional','wikidata','v1',NULL,'Чернобыль',NULL,'"+PAST+"')");
 const before=fs.readFileSync(made.file);
 for(const route of ['/api/programme','/api/watchlist']){
  const r=await call(route,made);
  assert.equal(r.status,200,route+' '+JSON.stringify(r.body).slice(0,300));
  const up=r.body.films[1];
  assert.equal(up.id,'new1',route+': the member keeps its Letterboxd id');
  assert.equal(up.tmdbId??null,null,route+': the TV number is not written as a movie tmdbId');
  assert.equal(String(up.tmdbTv),'61859',route+': the verified TV id is the catalog identity');
  assert.deepEqual(up.tmdbLink,{status:'resolved',link:{type:'tv',id:'61859'}},route+': the typed TV link');
  assert.equal(up.poster,'https://image.tmdb.org/t/p/w342/tv.jpg',route+': the live overlay paints the TV Film poster');
  assert.equal(up.title,'Чернобыль',route+': the surface title comes from the TV Film');
  assert.deepEqual(up.shows,[]);assert.equal(up.scheduleKnown,false,route+': Discovery stays movie-only, so a TV card has an unknown schedule');
  assert.deepEqual(r.writes,[],route+' writes nothing');
 }
 assert.deepEqual(fs.readFileSync(made.file),before,'the database file is byte-identical after both TV reads');
}

// ===== 1c. AIR-697 review 3: a fully persisted canonical Film (synopsis, runtime, ordered credits, poster, genres) on both routes; own facts kept =====
{
 const made=await arrange({placeholder:true});
 const T=PAST;
 made.db.sql("INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,payload_json,updated_at) VALUES ('film:tmdb:90',1,2021,118,'A real synopsis','https://image.tmdb.org/t/p/w342/poster.jpg','https://letterboxd.com/film/new1/','[\"Drama\",\"Thriller\"]','{}','"+T+"');"
  +"INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:director/d1','director/d1',1,'"+T+"'),('person:actor/a1','actor/a1',1,'"+T+"'),('person:actor/a2','actor/a2',1,'"+T+"');"
  +"INSERT INTO person_alias VALUES ('person:director/d1','name','Dir One',NULL),('person:actor/a1','name','Act One',NULL),('person:actor/a2','name','Act Two',NULL);"
  +"INSERT INTO film_person_credit VALUES ('film:tmdb:90','person:director/d1','director',0),('film:tmdb:90','person:actor/a2','actor',1),('film:tmdb:90','person:actor/a1','actor',0);");
 for(const route of ['/api/programme','/api/watchlist']){
  const r=await call(route,made);
  const up=r.body.films[1];
  assert.equal(up.synopsis,'A real synopsis',route+': the stored synopsis');
  assert.equal(up.runtime,118,route);assert.deepEqual(up.genres,['Drama','Thriller'],route);assert.equal(up.poster,'https://image.tmdb.org/t/p/w342/poster.jpg',route);
  assert.deepEqual(up.directors.map(person=>person.name),['Dir One'],route);
  assert.deepEqual(up.actors.map(person=>person.name),['Act One','Act Two'],route+': stored ordinal order');
  assert.deepEqual(r.writes,[],route);
 }
}

// ===== 1d. AIR-697 review 3: a structural refusal of the canonical Film is never identity proof (actual routes) =====
{
 const refusals={
  'canonical identity conflict':"UPDATE film SET canonical_identity='tmdb:91' WHERE id='film:tmdb:90'",
  'retired by the owner ledger':"INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('d1','film:tmdb:90','retire','new1','90','5','{}','{\"by\":\"owner\",\"at\":\"x\",\"source\":\"y\"}','owner_request','{}','"+PAST+"')",
  'redirect source':"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:777',1,'"+PAST+"');INSERT INTO film_redirect VALUES ('film:tmdb:90','film:tmdb:777','"+PAST+"')",
 };
 for(const [name,statement] of Object.entries(refusals)){
  for(const route of ['/api/programme','/api/watchlist']){
   const made=await arrange({placeholder:true});made.db.sql(statement);
   const r=await call(route,made);
   assert.equal(r.status,200,name+' '+route);
   const up=r.body.films[1];
   assert.equal(up.tmdbId,undefined,name+' '+route+': no upgrade');assert.notEqual(up.tmdbLink?.status,'resolved',name+' '+route);
   assert.deepEqual(up.shows,[],name+' '+route);assert.equal(up.scheduleKnown,false,name+' '+route);
   assert.equal(up.availableUntil??null,null,name+' '+route+': the sealed placeholder\'s stale availableUntil is not presented');
   assert.deepEqual(r.writes,[]);
  }
 }
 // a direct legacy Film named like the requested id, with a different trusted TMDB claim and no Letterboxd claim of its own, never masks the real owner of the Letterboxd id
 for(const route of ['/api/programme','/api/watchlist']){
  const made=await arrange({placeholder:true});
  made.db.sql("INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:new1',1,'SENTINEL ORIGINAL','"+PAST+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:new1','tmdb','91',1,0,NULL);INSERT INTO film_metadata (film_id,schema_version,year,poster,url,genres_json,payload_json,updated_at) VALUES ('film:new1',1,1999,'/SENTINEL.jpg','https://letterboxd.com/film/new1/','[]','{}','"+PAST+"')");
  made.db.sql("INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES ('film:new1','localization','provisional','wikidata','v1','{\"sources\":[\"wikidata\"]}','SENTINEL TITLE',NULL,'"+PAST+"'),('film:tmdb:90','localization','provisional','wikidata','v1','{\"sources\":[\"wikidata\"]}','Эпидемия',NULL,'"+PAST+"')");
  const r=await call(route,made);
  assert.equal(r.body.films[1].title,'Эпидемия',route+': the verified owner\'s localization, not the competing direct row\'s');
  assert.equal(String(r.body.films[1].tmdbId),'90',route+': the verified owner of the requested id decides, not the same-named direct Film');
  assert.ok(!JSON.stringify(r.body).includes('SENTINEL'),route+': nothing of the same-named direct Film leaks into the member');
  assert.notEqual(r.body.films[1].original,'SENTINEL ORIGINAL',route);assert.notEqual(r.body.films[1].poster,'/SENTINEL.jpg',route);
 }
 // the authority generation moves while the canonical Film is being read: a temporary failure, no proof
 for(const route of ['/api/programme','/api/watchlist']){
  const made=await arrange({placeholder:true});let moved=false;
  const r=await call(route,made,{after:async text=>{if(!moved&&/FROM film f LEFT JOIN film_metadata m/.test(text)){moved=true;made.db.sql("UPDATE film_person_authority SET generation=generation+1 WHERE id=1");}}});
  assert.ok(moved,route+': the hook fired');
  const up=r.body?.films?.[1];
  if(r.status===200){assert.equal(up.tmdbId,undefined,route+': a moved generation is no proof');assert.notEqual(up.tmdbLink?.status,'resolved',route);assert.equal(up.scheduleKnown,false,route);}
  else assert.ok([503,409].includes(r.status),route+': a typed refusal, never a proof: '+r.status);
 }
}

// ===== 1e. AIR-697 review 3: nine stale placeholders do not starve the tenth (an ordinary addition), and the read cost is linear =====
{
 const count=async made=>{let statements=0;const r=await call('/api/programme',made,{after:async()=>{statements++;}});return {r,statements};};
 const base=await count(await arrange({placeholder:true}));
 const many=await count(await arrange({placeholder:true,stale:9}));
 const freshOne=await count(await arrange({placeholder:true,stale:9,fresh:true}));
 assert.equal(freshOne.r.status,200);assert.equal(freshOne.r.body.films.length,11);
 assert.equal(freshOne.r.body.films[10].id,'new1');assert.equal(freshOne.r.body.films[10].tmdbLink?.status,'resolved','a member absent from the sealed generation behind nine stale placeholders is identified');assert.equal(freshOne.r.body.films[10].shows.length,1);
 assert.equal(many.r.status,200);
 assert.deepEqual(many.r.body.films.map(film=>film.id),['w1',...Array.from({length:9},(_,i)=>'st'+i),'new1']);
 for(const film of many.r.body.films.slice(1))assert.equal(film.tmdbLink?.status,'resolved',film.id+': every requested member is identified, whatever its position');
 assert.equal(many.r.body.films[10].shows.length,1,'the ordinary new addition keeps its joined show');
 const perMember=(many.statements-base.statements)/9;
 assert.ok(perMember<=32,'linear, bounded cost per affected member: '+perMember);
}

// ===== 1f. AIR-697 title: the confirmed Russian localization of the canonical Film survives the move into the Watchlist (real LID placeholder, both routes) =====
{
 const loc=db=>db.sql("UPDATE film SET original_title='Outbreak' WHERE id='film:tmdb:90';INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES ('film:tmdb:90','localization','provisional','wikidata','v1','{\"sources\":[\"wikidata\"]}','Эпидемия',NULL,'"+PAST+"')");
 const made=await arrange({placeholder:true});loc(made.db);
 for(const route of ['/api/programme','/api/watchlist']){
  const r=await call(route,made);
  const up=r.body.films[1];
  assert.equal(up.id,'new1',route+': the Letterboxd membership id is kept');
  assert.equal(up.title,'Эпидемия',route+': the confirmed localization');
  assert.equal(up.original,'Outbreak',route+': the original title is separate');
  assert.ok((up.aliases||[]).includes('New Film'),route+': the Letterboxd title stays searchable');
  assert.equal(r.body.films.filter(film=>String(film.tmdbId)==='90').length,1,route+': no duplicate');
  assert.deepEqual(r.writes,[],route);
 }
 // a redirect source never lends a title (a second claimant of the same Letterboxd id cannot exist: the claim is unique)
 for(const [name,statement,expectTitle] of [
  ...Object.entries({'redirect source':"INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:777',1,'"+PAST+"');INSERT INTO film_redirect VALUES ('film:tmdb:90','film:tmdb:777','"+PAST+"')",'canonical identity conflict':"UPDATE film SET canonical_identity='tmdb:91' WHERE id='film:tmdb:90'",'retired by the owner ledger':"INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('d1','film:tmdb:90','retire','new1','90','5','{}','{\"by\":\"owner\",\"at\":\"x\",\"source\":\"y\"}','owner_request','{}','"+PAST+"')"}).map(([n,q])=>[n,q,'New Film'])
 ]){
  for(const route of ['/api/programme','/api/watchlist']){
   const m=await arrange({placeholder:true});loc(m.db);m.db.sql(statement);
   const r=await call(route,m);
   assert.equal(r.status,200,name+' '+route);
   assert.equal(r.body.films[1].title,expectTitle,name+' '+route+': no localization of an unproven owner');
  }
 }
}

// ===== 1g. AIR-697 review: a sealed typed member (not a placeholder) never borrows a title once the owner's proof is invalidated; bulk cost on a resolved cohort =====
{
 const loc="INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES ('film:tmdb:90','localization','provisional','wikidata','v1','{\"sources\":[\"wikidata\"]}','Эпидемия',NULL,'"+PAST+"')";
 const refusals={
  'positive control':[null,'Эпидемия'],
  'active retirement':["INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('d1','film:tmdb:90','retire','new1','90','5','{}','{\"by\":\"owner\",\"at\":\"x\",\"source\":\"y\"}','owner_request','{}','"+PAST+"')",'New Film'],
  'canonical disagreement':["UPDATE film SET canonical_identity='tmdb:91' WHERE id='film:tmdb:90'",'New Film'],
  'a second trusted tmdb claim':["INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:90','tmdb','91',1,0,NULL)",'New Film'],
  'an untrusted claim of the owner':["INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:90','letterboxd','other',0,0,NULL)",'New Film'],
  'a redirect source':["INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:777',1,'"+PAST+"');INSERT INTO film_redirect VALUES ('film:tmdb:90','film:tmdb:777','"+PAST+"')",'New Film'],
 };
 for(const [name,[statement,expected]] of Object.entries(refusals)){
  for(const route of ['/api/programme','/api/watchlist']){
   const made=await arrange({typed:true});made.db.sql(loc);if(statement)made.db.sql(statement);
   const r=await call(route,made);
   assert.equal(r.status,200,name+' '+route);
   const up=r.body.films.find(film=>film.id==='new1');
   assert.ok(up,name+' '+route+': the member is served');
   assert.equal(up.title,expected,name+' '+route);
   assert.deepEqual(r.writes,[],name+' '+route);
  }
 }
 // the generation moves while the owner titles are read: never a title of the moved generation
 for(const route of ['/api/programme','/api/watchlist']){
  const made=await arrange({typed:true});made.db.sql(loc);let moved=false;
  const r=await call(route,made,{after:async text=>{if(!moved&&/FROM film_dimension WHERE dimension='localization'/.test(text)){moved=true;made.db.sql("UPDATE film_person_authority SET generation=generation+1 WHERE id=1");}}});
  assert.ok(moved,route+': the hook fired');
  if(r.status===200)assert.notEqual(r.body.films.find(film=>film.id==='new1').title,'Эпидемия',route+': a moved generation is no proof');
  else assert.ok([503,409].includes(r.status),route+': '+r.status);
 }
 // whole-route statement count: canonical titles are one displayTitles chunk of 80, not a serial proof per member
 const countOf=async made=>{let statements=0;const r=await call('/api/programme',made,{after:async()=>{statements++;}});assert.equal(r.status,200);assert.deepEqual(r.writes,[]);return {statements,body:r.body};};
 const small=await countOf(await arrange({typed:true,cohort:10,stale:3}));
 const large=await countOf(await arrange({typed:true,cohort:300,stale:3}));
 const titled=large.body.films.filter(film=>/^Когорта /.test(film.title)).length;
 assert.equal(titled,300,'every resolved cohort member keeps its canonical title, no truncation');
 const extraChunks=Math.ceil(290/80);
 assert.ok(large.statements-small.statements<=extraChunks*20,'cohort of 300 resolved members adds a bounded number of statements per 80-film chunk, not one query per member: '+(large.statements-small.statements));
 console.log('AIR-697 local cost: statements for /api/programme with 10 resolved members and 3 placeholders '+small.statements+', with 300 resolved members and 3 placeholders '+large.statements);
}


// ===== 1h. AIR-903: GET /api/enrichment/view overlays Finds page UNION current lids (AIR-697 holders of those lids stay in the IN set) =====
{
 const hash='h90';
 const display=JSON.stringify({predictedRating:4.5,probability4Plus:0.89,confidence:'high',fingerprintHash:hash,tasteProfileVersion:1,tasteProfileHash:'p',fingerprintSchemaVersion:1,predictionPromptVersion:1,generatedAt:'2026-11-01T00:00:00.000Z'}).replaceAll("'","''");
 const features=JSON.stringify({fingerprintHash:hash,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,invalidatedAt:null,plotMechanics:['investigation'],moodLabels:[],execution:{}}).replaceAll("'","''");
 const forecast=(id,rating)=>"INSERT INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES ('"+id+"',1,'p1','"+hash+"',1,1,"+rating+",'pv/"+id+"','sha','2026-11-01T00:00:00.000Z','"+display.replace('4.5',String(rating))+"');INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,generated_at,invalidated_at,r2_key,content_sha256,features_json) VALUES ('"+id+"','"+hash+"',1,1,'2026-11-01T00:00:00.000Z',NULL,'fp/"+id+"','"+"a".repeat(64)+"','"+features+"')";
 const made=await arrange({typed:true,fresh:true});made.db.sql(forecast('tmdb_90',4.5));
 const profileBody=JSON.parse(made.bucket.objects.get('enrichment/profile/current.json').text);
 const canon=value=>Array.isArray(value)?value.map(canon):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canon(value[key])])):value;
 made.db.sql("INSERT INTO prediction_profile (version,profile_hash,active,created_at,r2_key,content_sha256) VALUES (1,'p',1,'2026-11-01T00:00:00.000Z','enrichment/profile/current.json','"+createHash('sha256').update(JSON.stringify(canon(profileBody))).digest('hex')+"')");
 const listed=await call('/api/watchlist',made);
 assert.equal(listed.body.films.find(film=>film.id==='new1')?.id,'new1','the addition is on the composed watchlist before the next EPG');
 let lidSelect=false;
 const view=await call('/api/enrichment/view',made,{after:async text=>{if(/SELECT lid FROM watchlist_member WHERE snapshot_id=/.test(text))lidSelect=true;}});
 assert.equal(view.status,200,'view '+view.status+' '+JSON.stringify(view.body).slice(0,160));
 assert.equal(lidSelect,true,'the view GET unions indexed current lids into overlay IN');
 assert.equal(view.body.films?.tmdb_90?.prediction?.predictedRating,4.5,'the member TMDB holder stays in the IN set');
 assert.equal(view.body.films?.new1?.prediction?.predictedRating,4.5,'AIR-697 alias copy still has a source on this GET');
 assert.deepEqual(view.writes,[]);
 assert.deepEqual(view.bucket.writes,[]);
 const rated=await arrange({typed:true});
 rated.db.sql(forecast('tmdb_90',4.5));
 rated.db.sql("INSERT INTO ratings_view (alias_id,fact_key,watched,actual_rating,watchlist,rating_known,updated_at) VALUES ('new1','fact:new1',1,3.5,1,1,'2026-11-01T00:00:00.000Z')");
 const keptFacts=await call('/api/enrichment/view',rated);
 assert.equal(keptFacts.status,200);
 assert.equal(keptFacts.body.films?.new1?.actualRating,3.5,'a rated current lid stays on the view body');
 assert.deepEqual(keptFacts.writes,[]);assert.deepEqual(keptFacts.bucket.writes,[]);
}

// ===== 1i. AIR-867 (audit F8): GET /api/watchlist joins the shows of a new member by key, without the whole programme. The oracle is GET /api/programme, which keeps the completed read =====
{
 const OLD='22222222-2222-4222-8222-222222222222';
 const row=(run,film,channel,start,end,basis='discovery')=>"INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,basis,match_reason) VALUES ('"+run+"','"+film+"','"+channel+"',"+start+","+(end??'NULL')+",'Ch "+channel+"','"+basis+"','slot');";
 const sealed=[{channelId:'s1',channel:'Sealed',start:NOW+7200000,end:NOW+9000000,epgTitle:'T',basis:'title_year',matchReason:'year'}];
 const later=SHOW.start+7200000;
 const cases={
  'one catalog slot':[{},'',1],
  'a sealed placeholder':[{placeholder:true},'',1],
  'several slots, equal starts and an unknown end':[{},row(RUN2,'tmdb_90','b',later,later+3600000)+row(RUN2,'tmdb_90','a',later,later+3600000)+row(RUN2,'tmdb_90','c',later+1,null)+row(RUN2,'tmdb_90','B',later,later+3600000),5],
  'no slot':[{slot:false},'',0],
  'only the rows of other Films':[{slot:false},row(RUN2,'tmdb_900','a',later,later+3600000)+row(RUN2,'tmdb_9','a',later+1,later+3600000)+row(OLD,'tmdb_90','a',later+2,later+3600000),0],
  'another member of the generation holds the id':[{owner:sealed},row(RUN2,'old1','a',later,later+3600000),2],
  'the holder has no show: the catalog slot joins':[{owner:[]},'',1],
  'a carried slot of the last replayed run (ADR 0267)':[{slot:false},"UPDATE published_epg_generation SET discovery_replayed_at='2026-12-20T10:00:00Z',created_at='2020-01-01T00:00:00.000Z' WHERE programme_run_id='"+OLD+"';"+row(OLD,'tmdb_90','a',later,later+3600000)+row(OLD,'tmdb_90','b',later+1,later+3600000)+row(RUN2,'tmdb_7','b',later+1,later+3600000),1],
 };
 for(const [name,[options,extra,count]] of Object.entries(cases)){
  const made=await arrange(options);
  if(extra)made.db.sql(extra);
  const programme=await call('/api/programme',made);
  assert.equal(programme.status,200,name+' '+JSON.stringify(programme.body).slice(0,200));
  // From here on the programme document cannot be decoded: the watchlist answer must not depend on it.
  made.db.sql("UPDATE published_epg_document SET payload_json='{broken' WHERE programme_run_id='"+RUN2+"' AND kind='programme'");
  assert.equal((await call('/api/programme',made)).body.films,undefined,name+': the oracle route does decode it');
  let documents=0,keyed=0,assigned=0;
  const watchlist=await call('/api/watchlist',made,{after:async text=>{if(/FROM published_epg_document/.test(text))documents++;if(/k CROSS JOIN published_epg_show s/.test(text))keyed++;else if(/FROM published_epg_show/.test(text))assigned++;}});
  assert.equal(watchlist.status,200,name+' '+JSON.stringify(watchlist.body).slice(0,200));
  assert.deepEqual(watchlist.body.films.map(film=>film.id),programme.body.films.map(film=>film.id),name+': membership and order');
  const [a,b]=[watchlist,programme].map(r=>r.body.films.find(film=>film.id==='new1'));
  assert.deepEqual(a.shows,b.shows,name+': the same shows in the same order');
  assert.equal(a.shows.length,count,name);
  assert.equal(a.scheduleKnown,b.scheduleKnown,name);assert.equal(a.scheduleKnown,count?undefined:false,name+': no stored show is an unknown, not an empty fact');
  assert.equal(String(a.tmdbId),'90',name);
  assert.deepEqual({documents,keyed,assigned},{documents:1,keyed:1,assigned:0},name+': the watchlist part and one keyed show statement');
  assert.deepEqual(watchlist.writes,[],name);assert.deepEqual(watchlist.bucket.writes,[],name);
 }
 // No member without a stored record: no show statement at all.
 const plain=await arrange();
 assert.equal((await Watchlist.publishSnapshot(plain.db,[member('w1','Hot Film')],{scanId:'s2',observedAt:PAST,completedAt:PAST},{now:NOW})).ok,true);
 let shows=0;
 const settled=await call('/api/watchlist',plain,{after:async text=>{if(/FROM published_epg_show|published_epg_show s/.test(text))shows++;}});
 assert.equal(settled.status,200);assert.deepEqual(settled.body.films.map(film=>film.id),['w1']);assert.equal(shows,0);
 // The generation moves between the watchlist part and the shows: the retryable 409, never a mix of two generations.
 const moving=await arrange();let moved=false;
 const fenced=await call('/api/watchlist',moving,{after:async text=>{if(!moved&&/k CROSS JOIN published_epg_show/.test(text)){moved=true;moving.db.sql('UPDATE published_epg_authority SET generation=generation+1 WHERE id=1');}}});
 assert.equal(moved,true);assert.equal(fenced.status,409);assert.equal(fenced.body.error,'published_epg_fence');assert.equal(fenced.body.films,undefined);
 // The show statement fails: a refusal, never a member with a false "unknown" schedule.
 const keyedFault=text=>/k CROSS JOIN published_epg_show/.test(text);
 const failing=await call('/api/watchlist',await arrange(),{fail:keyedFault});
 assert.equal(failing.status,502,'no eligible mirror: the same refusal a failed programme read had');assert.equal(failing.body.error,'published_epg_unavailable');assert.equal(failing.body.films,undefined);
 const mirrored=await call('/api/watchlist',await arrange({mirrors:bucket=>put(bucket,'watchlist.json',{updatedAt:PAST,source:'watchlist_authority',snapshotId:'snap',snapshotVersion:4,lastSuccessAt:PAST,films:[member('w1','Hot Film'),member('new1','New Film')]})}),{fail:keyedFault});
 assert.equal(mirrored.status,200);assert.equal(mirrored.body.source,'mirror','a temporary fault degrades to the validated standalone mirror');assert.deepEqual(mirrored.bucket.writes,[]);
 // A published run without its watchlist part is a broken install, not an empty list.
 const partial=await arrange();partial.db.sql("DELETE FROM published_epg_document WHERE programme_run_id='"+RUN2+"' AND kind='watchlist'");
 const broken=await call('/api/watchlist',partial);
 assert.equal(broken.status,502,'the structural refusal of an unreadable published part, as for the programme document');assert.equal(broken.body.error,'published_epg_unavailable');assert.equal(broken.body.films,undefined);
}

// ===== 2. P1: a blocked (conflicting) Letterboxd claim is not an identity =====
{
 const r=await call('/api/programme',await arrange({canonical:'blocked'}));
 assert.equal(r.status,200);
 assert.deepEqual(r.body.films.map(film=>film.id),['w1','new1']);
 assert.deepEqual(r.body.films[1].shows,[],'the blocked claim attaches no stored show');
 assert.equal(r.body.films[1].scheduleKnown,false,'unknown, not an empty-availability fact');
 const none=await call('/api/programme',await arrange({canonical:null}));
 assert.deepEqual(none.body.films[1].shows,[],'no canonical Film: no shows');
}

// ===== 3. P1: a held authority is a typed 503; it never degrades into a programme or an EPG copy =====
{
 const mirrors=bucket=>{
  put(bucket,'epg/published-generation.json',{programmeRunId:RUN2,phase:'published'});
  put(bucket,'epg/generations/'+RUN2+'/programme.json',{runId:RUN2,updatedAt:PAST,watchlistCount:1,films:[w1],stats:{}});
  put(bucket,'epg/generations/'+RUN2+'/watchlist.json',{updatedAt:PAST,films:[w1]});
  put(bucket,'programme.json',{runId:RUN2,updatedAt:PAST,watchlistCount:1,films:[w1],stats:{}});
  put(bucket,'watchlist.json',{updatedAt:PAST,films:[w1]});
 };
 const held="UPDATE watchlist_authority SET mode='d1',generation=2,writes='held' WHERE id=1;";
 for(const route of ['/api/watchlist','/api/programme']){
  const r=await call(route,await arrange({marker:held,mirrors}));
  assert.equal(r.status,503,route);assert.equal(r.body.reason,'watchlist_writes_held',route);assert.equal(r.body.source,undefined,route+' is not a mirror answer');
  assert.equal(r.body.films,undefined,route+' builds no membership');
  assert.deepEqual(r.bucket.gets.filter(MIRROR),[],route+': no mirror object was read for a structural refusal');
 }
 const finds=await call('/api/catalog/available',await arrange({marker:held,mirrors}));
 assert.equal(finds.status,503,'/api/catalog/available: held is a typed 503');assert.equal(finds.body.reason,'watchlist_writes_held');assert.equal(finds.body.films,undefined);
 // the same for a contradicting marker (a deleted fence row)
 const closed=await arrange({marker:"UPDATE watchlist_authority SET mode='d1',generation=1;DROP TRIGGER watchlist_cas_required;DELETE FROM watchlist_cas;",snapshot:false,mirrors});
 const c=await call('/api/watchlist',closed);
 assert.equal(c.status,503);assert.equal(c.body.reason,'watchlist_authority_closed');assert.equal(c.body.films,undefined);
 // marker d1 with no snapshot at all: refused, never the EPG list
 const absent=await call('/api/watchlist',await arrange({snapshot:false,mirrors}));
 assert.equal(absent.status,503);assert.equal(absent.body.reason,'watchlist_snapshot_absent');assert.equal(absent.body.films,undefined);
}

// ===== 4. P1: a transient D1 fault answers only from a validated STANDALONE Watchlist mirror =====
{
 const transient=text=>/FROM watchlist_member/.test(text)&&/FROM watchlist_current/.test(text);
 const epgOnly=bucket=>{
  put(bucket,'epg/published-generation.json',{programmeRunId:RUN2,phase:'published'});
  put(bucket,'epg/generations/'+RUN2+'/programme.json',{runId:RUN2,updatedAt:PAST,watchlistCount:1,films:[w1],stats:{}});
  put(bucket,'programme.json',{runId:RUN2,updatedAt:PAST,watchlistCount:1,films:[w1],stats:{}});
  put(bucket,'watchlist.json',{updatedAt:PAST,films:[w1]});
 };
 const noStandalone=await call('/api/watchlist',await arrange({mirrors:epgOnly}),{failBatch:transient});
 assert.equal(noStandalone.status,503,'no eligible standalone mirror: the typed refusal, not a generic 502');assert.equal(noStandalone.body.error,'storage_unavailable');assert.equal(noStandalone.body.reason,'watchlist_unavailable');assert.equal(noStandalone.body.source,undefined);assert.equal(noStandalone.body.films,undefined);
 const missing=await call('/api/watchlist',await arrange({mirrors:bucket=>{put(bucket,'programme.json',{runId:RUN2,updatedAt:PAST,watchlistCount:1,films:[w1],stats:{}});}}),{failBatch:transient});
 assert.equal(missing.status,503,'only a programme exists: membership is never synthesized from it, the typed refusal answers');assert.equal(missing.body.reason,'watchlist_unavailable');assert.equal(missing.body.films,undefined);
 const standalone={updatedAt:PAST,source:'watchlist_authority',snapshotId:'snap',snapshotVersion:4,lastSuccessAt:PAST,films:[member('w1','Hot Film'),member('new1','New Film')]};
 const ok=await call('/api/watchlist',await arrange({mirrors:bucket=>{epgOnly(bucket);put(bucket,'watchlist.json',standalone);}}),{failBatch:transient});
 assert.equal(ok.status,200);assert.equal(ok.body.source,'mirror');assert.equal(ok.body.snapshotVersion,4,'labelled with its snapshot version');assert.equal(ok.body.lastSuccessAt,PAST);
 assert.deepEqual(ok.body.films.map(film=>film.id),['w1','new1']);assert.deepEqual(ok.bucket.writes,[],'a degraded read writes nothing');
 // a degraded /api/programme never joins the root watchlist, and a watchlist-only mirror never becomes a programme
 const prog=await call('/api/programme',await arrange({mirrors:bucket=>{epgOnly(bucket);put(bucket,'watchlist.json',standalone);}}),{failBatch:transient});
 assert.equal(prog.status,200);assert.equal(prog.body.source,'mirror');assert.equal(prog.body.joined,'none','the standalone root mirror is not a same-run pair');assert.deepEqual(prog.body.films.map(film=>film.id),['w1']);
 const only=await call('/api/programme',await arrange({mirrors:bucket=>{put(bucket,'watchlist.json',standalone);}}),{failBatch:transient});
 assert.equal(only.status,503);assert.equal(only.body.reason,'watchlist_unavailable');assert.equal(only.body.scheduleUnavailable,undefined);
 // Finds D1 page path does not dump watchlist_member/watchlist_current, so that snapshot-read
 // wrap is the Watchlist GET's 503, not this GET. The Watchlist pin (MARKER_SQL sibling probe)
 // still refuses the GET with the same typed status.
 const finds=await call('/api/catalog/available',await arrange(),{failBatch:transient});
 assert.equal(finds.status,200,'GET /api/catalog/available does not dump the Watchlist snapshot');
 assert.ok(Array.isArray(finds.body.films));
 const pin=await call('/api/catalog/available',await arrange(),{fail:text=>/FROM watchlist_member LIMIT 1/.test(text)});
 assert.equal(pin.status,503,'GET /api/catalog/available keeps the typed refusal when the Watchlist pin wraps');
 assert.equal(pin.body.reason,'watchlist_unavailable');
}

// ===== 5. P1: the marker moves after the read and before the response =====
{
 const made=await arrange();
 let moved=false;
 // the last reads of the route are the owner reviews: flip the marker once the route got past the composition
 const r=await call('/api/watchlist',made,{after:async text=>{if(!moved&&/owner_review/i.test(text)){moved=true;d1Standin(made.file).sql("UPDATE watchlist_authority SET writes='held',generation=2");}}});
 assert.equal(moved,true,'the flip happened after the composition');
 assert.equal(r.status,409);assert.equal(r.body.error,'watchlist_authority_moved');assert.equal(r.body.retry,true);assert.equal(r.body.films,undefined,'the old state is not answered');
 const epgMade=await arrange({marker:'',snapshot:false});let flipped=false;
 const p=await call('/api/programme',epgMade,{after:async text=>{if(!flipped&&/owner_review/i.test(text)){flipped=true;d1Standin(epgMade.file).sql("UPDATE watchlist_authority SET mode='d1',generation=1");}}});
 assert.equal(flipped,true);assert.equal(p.status,409,'epg -> d1 during the request is never answered from the EPG list');
}

// ===== 6. review: the EPG never overwrites the standalone root watchlist.json mirror in d1 mode =====
{
 const standalone={updatedAt:PAST,source:'watchlist_authority',snapshotId:'snap',snapshotVersion:9,lastSuccessAt:PAST,films:[member('w1','Hot Film'),member('new1','New Film')]};
 const programme={runId:RUN2,updatedAt:PAST,watchlistCount:1,films:[w1],stats:{}};
 const epgCopy={updatedAt:PAST,films:[w1]};
 const rootOf=bucket=>JSON.parse(bucket.objects.get('watchlist.json').text);
 const generationKey='epg/generations/'+RUN2+'/watchlist.json';
 // d1: the root mirror is left alone, the generation-addressed copy is written, the call still succeeds, and a repair finds nothing to write
 const made=await arrange();
 put(made.bucket,'watchlist.json',standalone);
 const env={DB:made.db,BUCKET:made.bucket,EPG_CHECKPOINT_DB_OPTIONAL:'standin'};
 assert.equal(await PublishedEpg.writeMirrors(env,{programmeRunId:RUN2,programme,watchlist:epgCopy,phase:'published'}),true);
 assert.equal(rootOf(made.bucket).source,'watchlist_authority','the EPG did not overwrite the independent root mirror');assert.equal(rootOf(made.bucket).snapshotVersion,9);
 assert.ok(made.bucket.objects.has(generationKey),'the generation-addressed copy stays EPG-owned');
 assert.deepEqual(JSON.parse(made.bucket.objects.get(generationKey).text),epgCopy);
 const repaired=await PublishedEpg.repairMirrors(env);
 assert.equal(rootOf(made.bucket).snapshotVersion,9,'the hourly repair does not touch it either');assert.equal(typeof repaired.mirrored,'boolean');
 // an unreadable marker fails closed: the root write is skipped
 const flaky=d1Standin(made.file,{onQuery:async text=>{if(/FROM watchlist_authority/.test(text))throw new Error('D1 DB is overloaded');}});
 await PublishedEpg.writeMirrors({DB:flaky,BUCKET:made.bucket},{programmeRunId:RUN2,programme,watchlist:epgCopy,phase:'published'});
 assert.equal(rootOf(made.bucket).snapshotVersion,9,'a storage error never lets the EPG write the root mirror');
 // marker epg (and the tables absent): today's behavior, the EPG writes the root mirror
 const legacy=await arrange({marker:'',snapshot:false});
 put(legacy.bucket,'watchlist.json',standalone);
 assert.equal(await PublishedEpg.writeMirrors({DB:legacy.db,BUCKET:legacy.bucket},{programmeRunId:RUN2,programme,watchlist:epgCopy,phase:'published'}),true);
 assert.deepEqual(rootOf(legacy.bucket),epgCopy,'marker epg: the EPG owns the root mirror, unchanged');
 const noTables=path.join(root,'w-notables.sqlite');fs.copyFileSync(scenario.dbFile,noTables);
 const old=d1Standin(noTables);old.sql("DROP TABLE watchlist_admission_pending;DROP TABLE watchlist_effect;DROP TABLE watchlist_change;DROP TABLE watchlist_member;DROP TABLE watchlist_snapshot;DROP TABLE watchlist_staging;DROP TABLE watchlist_current;DROP TABLE watchlist_cas;DROP TABLE watchlist_authority;");
 // a database BELOW the Watchlist migration (schema 30, none of its tables): the maintained authority contract's legacy case. The same tables at schema 33 would be a contradiction and closed.
 old.sql("DROP TRIGGER schema_contract_no_downgrade;UPDATE schema_contract SET version=30");
 const bare=new Bucket();
 await PublishedEpg.publishGeneration({DB:old,BUCKET:bare},{programmeRunId:RUN2,phase:'published',expectedProgrammeRunId:'22222222-2222-4222-8222-222222222222',programme,watchlist:epgCopy},{now:NOW});
 assert.equal(await PublishedEpg.writeMirrors({DB:old,BUCKET:bare},{programmeRunId:RUN2,programme,watchlist:epgCopy,phase:'published'}),true);
 assert.deepEqual(rootOf(bare),epgCopy,'tables absent: the EPG owns the root mirror, unchanged');
}

// ===== 7. review 2: an in-flight pre-switch EPG run never writes its list over the standalone root =====
{
 const standalone={updatedAt:PAST,source:'watchlist_authority',snapshotId:'snap',snapshotVersion:9,lastSuccessAt:PAST,films:[member('w1','Hot Film')]};
 const worker=fs.readFileSync('src/worker.js','utf8');
 // every direct EPG write of the root key is behind the current-authority fence (no start-time pin alone)
 const sites=[...worker.matchAll(/saveJSON\(env,'watchlist\.json'/g)];
 assert.equal(sites.length,3);
 for(const site of sites){
  const line=worker.slice(worker.lastIndexOf('\n',site.index)+1,worker.indexOf('\n',site.index));
  assert.match(line,/epgMayWriteWatchlistRoot|PublishedEpg\.saveWatchlist|if\(!saved\)/,'a root watchlist write without the current-authority fence: '+line.slice(0,120));
 }
 // behavior of the fence itself on one binding: an OLD run (no pin) after epg -> d1, and a storage error
 const made=await arrange({marker:'',snapshot:false});
 const owned=await PublishedEpg.watchlistRootOwned({DB:made.db,BUCKET:made.bucket});
 assert.equal(owned,false,'marker epg: the EPG owns the root');
 d1Standin(made.file).sql("UPDATE watchlist_authority SET mode='d1',generation=1");
 assert.equal(await PublishedEpg.watchlistRootOwned({DB:d1Standin(made.file),BUCKET:made.bucket}),true,'epg -> d1 on the same database: the old run no longer owns it');
 const flaky=d1Standin(made.file,{onQuery:async()=>{throw new Error('D1 DB is overloaded');}});
 assert.equal(await PublishedEpg.watchlistRootOwned({DB:flaky,BUCKET:made.bucket}),true,'a storage error fails closed');
}
// ===== ADR 0232 decision 6 (AIR-743): the serving readout of GET /api/watchlist =====
// The acknowledgement objects are the staged unnumbered carrier (no guard, no version raise): the capability is proven by the objects (readAckSchema), not by the version.
{
 const staged=fs.readFileSync('migrations/staged/watchlist-discovery-receipts.sql','utf8');
 const Serving=await import('../src/watchlist-discovery-serving.js');
 const made=await arrange();
 const db=made.db;
 const installed=db.sql("SELECT 1 AS n FROM sqlite_master WHERE name='watchlist_discovery_ack'").length===1;
 if(installed){
  const bare=path.join(root,'bare-'+(counter++)+'.sqlite');fs.copyFileSync(made.file,bare);
  d1Standin(bare).sql("DROP INDEX IF EXISTS watchlist_effect_handoff; DROP INDEX IF EXISTS watchlist_discovery_ack_lid; DROP INDEX IF EXISTS watchlist_change_lid; DROP TABLE IF EXISTS watchlist_discovery_ack; DROP TABLE IF EXISTS watchlist_discovery_watermark; DROP TABLE IF EXISTS watchlist_discovery_wake;");
  const absent=await call('/api/watchlist',{...made,file:bare});
  assert.equal(absent.status,200);
  assert.equal(absent.body.discovery,undefined,'acknowledgement objects dropped: the response is unchanged');
 }else{
  const before=await call('/api/watchlist',made);
  assert.equal(before.status,200);
  assert.equal(before.body.discovery,undefined,'absent acknowledgement objects: the response is unchanged');
  assert.ok(before.body.films.every(film=>film.discovery===undefined));
  db.sql(staged);
 }
 // v1 [w1,new1] (arrange), v2 [w1] removes new1, v3 [w1,new1] adds it again: new1's v1 occurrence is superseded by retained changes.
 for(const [i,films] of [[2,[member('w1','Hot Film')]],[3,[member('w1','Hot Film'),member('new1','New Film')]]]){
  const out=await Watchlist.publishSnapshot(db,films,{scanId:'s'+i,observedAt:PAST,completedAt:PAST},{now:NOW});
  assert.equal(out.ok,true,JSON.stringify(out));
 }
 if(!installed)db.sql(staged);
 const version=v=>db.sql("SELECT snapshot_id AS id FROM watchlist_snapshot WHERE version="+v)[0].id;
 const S1=version(1),S3=version(3);
 assert.equal(db.sql("SELECT version FROM watchlist_current WHERE id=1")[0].version,3);
 const iso=ms=>new Date(ms).toISOString();
 const T=iso(NOW);
 db.sql("INSERT INTO watchlist_discovery_watermark (id, version, updated_at) VALUES (1,3,'"+T+"')");
 db.sql("INSERT INTO letterboxd_slot (slot_key, due_at, series, instance_id, epoch, status, phase, run_id, budget_consecutive, budget_total, cooldown_until, failure_code, quarantine_reason, ratings_outcome, ratings_at, watchlist_outcome, watchlist_at, watchlist_summary, reconciliation_outcome, started_at, closed_at, updated_at, revision, write_id) VALUES ('2026-12-13T1200','"+T+"',1,NULL,3,'finished','done','r',0,0,NULL,NULL,NULL,'finished','"+T+"','committed','"+T+"',NULL,'done','"+T+"','"+iso(NOW-300000)+"','"+T+"',1,'w'),('2026-12-13T1100','"+T+"',1,NULL,3,'error','stopped','r',0,0,NULL,'x',NULL,'error','"+T+"','error','"+T+"',NULL,'skipped','"+T+"','"+iso(NOW-1200000)+"','"+T+"',1,'w')");
 const ack=(snapshot,kind,lid,v,{slot='2026-12-13T1200',closed=null,status='running',state='pending',reason=null,programme=RUN2,identity=null,metadata=null,serving=null}={})=>
  "INSERT INTO watchlist_discovery_ack (snapshot_id, kind, lid, watchlist_version, slot_key, committed_at, closed_at, slot_status, identity, programme_generation, state, due_at, reason, breach, metadata_state, serving_state, revision, updated_at) VALUES ('"+snapshot+"','"+kind+"','"+lid+"',"+v+",'"+slot+"','"+iso(NOW-600000)+"',"+(closed?"'"+closed+"'":'NULL')+",'"+status+"',"+(identity?"'"+identity+"'":'NULL')+",'"+programme+"','"+state+"',"+(state==='pending'?"'"+T+"'":'NULL')+","+(reason?"'"+reason+"'":'NULL')+",NULL,"+(metadata?"'"+metadata+"'":'NULL')+","+(serving?"'"+serving+"'":'NULL')+",1,'"+T+"');";
 db.sql(ack(S1,'added','w1',1,{slot:'2026-12-13T1100',reason:'coverage_pending',programme:'run-old',identity:'film:tmdb:42'})
  +ack(S1,'added','new1',1,{reason:'identity_unresolved'})
  +ack(S3,'removed','gone',3,{reason:'removal'})
  +ack(S3,'added','zz',3,{reason:'metadata_pending'})
  +ack('snap-done','added','done',1,{state:'settled',closed:iso(NOW-300000),status:'finished',identity:'film:tmdb:7',metadata:'ready',serving:'ready'}));
 const copy=label=>{const file=path.join(root,label+'-'+(counter++)+'.sqlite');fs.copyFileSync(made.file,file);return file;};
 // A newer retained change without a receipt: new1's v1 receipt must not attach to the v3 membership.
 const noAck=await call('/api/watchlist',{...made,file:copy('noack')});
 assert.equal(noAck.status,200);
 assert.equal(noAck.body.films.find(film=>film.id==='new1').discovery,undefined,'a later change of the lid supersedes the v1 occurrence even without its own receipt');
 assert.equal(noAck.body.discovery.superseded,1);
 assert.equal(noAck.body.films.find(film=>film.id==='w1').discovery.occurrence.version,1,'w1 has no later change: its v1 occurrence is still live');
 db.sql(ack(S3,'added','new1',3,{reason:'identity_unresolved'}));
 // A newer receipt in ANY state supersedes: a settled (or cancelled) later receipt of w1 hides its v1 occurrence.
 {
  const file=copy('settled');
  d1Standin(file).sql(ack('snap-w1','added','w1',2,{state:'settled',closed:iso(NOW-300000),status:'finished',identity:'film:tmdb:42',metadata:'ready',serving:'ready'})+ack('snap-c','added','new1',3+0,{state:'cancelled',reason:'superseded'}).replace("'snap-c','added','new1',3","'snap-c','added','zz',2"));
  const r=await call('/api/watchlist',{...made,file});
  assert.equal(r.body.films.find(film=>film.id==='w1').discovery,undefined,'a later settled receipt supersedes the unfinished v1 occurrence: no stale breach on the current film');
  assert.equal(r.body.discovery.counts.breach,0);
 }
 const dump=()=>JSON.stringify(db.sql('SELECT * FROM watchlist_discovery_ack ORDER BY snapshot_id, kind, lid'))+JSON.stringify(db.sql('SELECT * FROM watchlist_discovery_watermark'));
 const stored=dump();
 const r=await call('/api/watchlist',made);
 assert.equal(r.status,200,JSON.stringify(r.body).slice(0,300));
 assert.deepEqual(r.writes,[],'the readout runs no D1 write');
 assert.deepEqual(made.bucket.writes,[],'the readout writes no R2 object');
 assert.equal(dump(),stored,'receipts and watermark are byte-identical after the read');
 const d=r.body.discovery;
 assert.equal(d.contract,'adr-0232-d6');
 assert.equal(d.state,'present');
 assert.equal(d.snapshotVersion,3,'bound to the composed snapshot');
 assert.equal(r.body.snapshot.version,3);
 assert.equal(d.programmeGeneration,RUN2,'bound to the pinned published generation');
 assert.equal(d.moved,false);
 assert.equal(d.complete,true,'the materialization is at the Watchlist version and nothing overflowed');
 assert.deepEqual(d.counts,{pending:1,breach:1,failed:0});
 assert.equal(d.superseded,1,'new1 v1 is superseded by its later change and receipt');
 assert.equal(d.removals,1);
 assert.equal(d.outside,1,'a pending receipt of a lid that is not a member is counted, not attached');
 const by=Object.fromEntries(r.body.films.map(film=>[film.id,film.discovery]));
 const fresh=by.new1;
 assert.deepEqual(fresh.occurrence,{snapshotId:S3,kind:'added',lid:'new1',version:3},'the exact live occurrence');
 assert.equal(fresh.clock.source,'slot_closed_at');
 assert.equal(fresh.clock.closedAt,iso(NOW-300000),'the clock is the live slot closed_at when the receipt has none');
 assert.equal(fresh.clock.ceilingAt,iso(NOW+300000));
 assert.equal(fresh.clock.committedAt,iso(NOW-600000),'committed_at is a diagnostic beside the clock');
 assert.equal(fresh.clock.slot,'finished');
 assert.equal(fresh.generation,'current');
 assert.equal(fresh.state,'pending');
 assert.equal(fresh.success,false);
 assert.equal(fresh.reason,'identity_unresolved');
 assert.equal(fresh.identityEvidence,'none_recorded','the refusal family is installed and holds nothing for this lid');
 const old=by.w1;
 assert.equal(old.occurrence.version,1);
 assert.equal(old.state,'breach');
 assert.equal(old.breach,'ceiling','twenty minutes after the closed slot: a typed breach even before the settler revisits it');
 assert.equal(old.clock.slot,'failed','a closed slot that did not finish is typed, not success');
 assert.equal(old.clock.slotStatus,'error');
 assert.equal(old.generation,'earlier','the receipt is pinned to an earlier programme generation and awaits its re-pin');
 assert.equal(old.success,false);
 assert.equal(r.body.films.find(film=>film.id==='done'),undefined);

 // A TV / unsupported title: an in-force typed refusal of the lid's proposition makes the silent identity_unresolved visible as identity_refused, still pending.
 {
  const file=copy('refused');
  const Refusal=await import('../src/identity-evidence-refusal.js');
  const plan=await Refusal.planRefusalRow({proposition:{scheme:'letterboxd_lid',id:'new1'},answerClass:'refused',digest:'a'.repeat(64),ruleVersion:'watchlist-lid-admission-v1',observedAt:T,route:'watchlist_admission',sourceScope:'epoch-3'});
  const [insert,params]=Refusal.refusalInsertStatement(plan,{requestId:'req-air743',at:T});
  await d1Standin(file).prepare(insert).bind(...params).run();
  const refused=(await call('/api/watchlist',{...made,file})).body.films.find(film=>film.id==='new1').discovery;
  assert.equal(refused.reason,'identity_refused');
  assert.equal(refused.storedReason,'identity_unresolved');
  assert.equal(refused.identityEvidence,'recorded');
  assert.equal(refused.state,'pending','a refusal is evidence, never success, absence or a terminal failure');
  assert.equal(refused.success,false);
 }
 // The watermark or handoff behind the Watchlist: a change may exist without a receipt, so the readout is incomplete.
 {
  const file=copy('behind');
  d1Standin(file).sql("INSERT INTO watchlist_effect (snapshot_id, effect, status, receipt, attempts, done_at) VALUES ('"+S3+"','discovery_handoff','pending',NULL,0,NULL) ON CONFLICT DO UPDATE SET status='pending', done_at=NULL");
  const late=await call('/api/watchlist',{...made,file});
  assert.equal(late.body.discovery.behind,true);
  assert.equal(late.body.discovery.complete,false);
 }
 // A partial schema is unknown: typed, never absence or success, and the Watchlist itself is still served.
 {
  const file=copy('broken');
  d1Standin(file).sql('DROP INDEX watchlist_discovery_ack_due');
  const bad=await call('/api/watchlist',{...made,file});
  assert.equal(bad.status,200);
  assert.equal(bad.body.discovery.state,'unknown');
  assert.equal(bad.body.discovery.success,false);
  assert.ok(bad.body.films.every(film=>film.discovery===undefined),'nothing is attached from an unreadable readout');
 }
 // A source whose answers can be replaced per statement, for the read-consistency cases.
 const rig=(file,answer)=>{
  const real=d1Standin(file);
  const wrap=(sql,params)=>{const st=real.prepare(sql).bind(...params);return {first:async()=>{const out=answer(sql,'first');return out===undefined?st.first():out;},all:async()=>{const out=answer(sql,'all');return out===undefined?st.all():out;},run:()=>st.run()};};
  return {prepare(sql){return {bind:(...params)=>wrap(sql,params),first:()=>wrap(sql,[]).first(),all:()=>wrap(sql,[]).all(),run:()=>wrap(sql,[]).run()};}};
 };
 const pin={version:3,snapshotId:S3};
 const read=(source,extra={})=>Serving.readServingReadout(source,{memberLids:['w1','new1'],snapshot:pin,programmeGeneration:RUN2,now:NOW,refusalOf:null,...extra});
 // A newer unfinished receipt beyond the page cap: the old occurrence on the page is not attached to the current membership.
 {
  const capped=await read(d1Standin(made.file),{limit:2});
  assert.equal(capped.overflow,true);
  assert.equal(capped.complete,false);
  assert.equal(capped.films.new1,undefined,'new1 v1 is on the page, its v3 receipt is not: liveness is read for the lid, not inferred from the page');
  assert.equal(capped.films.w1.occurrence.version,1);
 }
 // A promotion between the reads: the current pointer moves after the receipt page, so nothing is attached and the readout is incomplete.
 {
  let seenRows=false;
  const source=rig(made.file,(sql,kind)=>{if(sql.includes("WHERE a.state IN ('pending','failed')"))seenRows=true;if(seenRows&&kind==='first'&&sql==='SELECT version FROM watchlist_current WHERE id=1')return {version:4};});
  const out=await read(source);
  assert.equal(out.moved,true);
  assert.equal(out.complete,false);
  assert.deepEqual(out.films,{});
  const stale=await read(d1Standin(made.file),{snapshot:{version:2,snapshotId:version(2)}});
  assert.equal(stale.moved,true,'a membership composed from an older snapshot is never combined with the current receipts');
  assert.deepEqual(stale.films,{});
  const unpinned=await read(d1Standin(made.file),{snapshot:null});
  assert.equal(unpinned.ok,false);
  assert.equal(unpinned.reason,'snapshot_unpinned');
 }
 // A watermark ahead of the Watchlist is corruption, not completeness.
 {
  const out=await read(rig(made.file,sql=>sql.includes('FROM watchlist_discovery_watermark')?{version:4}:undefined));
  assert.equal(out.ok,false);
  assert.equal(out.reason,'watermark_ahead');
 }
 // A read without a result array, or a receipt without its typed fields, is unknown, never an empty successful page.
 {
  const missing=await read(rig(made.file,(sql,kind)=>kind==='all'&&sql.includes("WHERE a.state IN ('pending','failed')")?{}:undefined));
  assert.equal(missing.ok,false);
  assert.equal(missing.reason,'malformed_read');
  const malformed=await read(rig(made.file,(sql,kind)=>kind==='all'&&sql.includes("WHERE a.state IN ('pending','failed')")?{results:[{snapshot_id:S3,kind:'added',lid:'new1',version:'x',state:'pending'}]}:undefined));
  assert.equal(malformed.ok,false);
  assert.equal(malformed.reason,'malformed_receipt');
 }
 // Liveness rows are a one-to-one map of the expected (lid, version) keys with 0/1 flags; anything else is unknown, never supersession.
 {
  const isLive=sql=>sql.startsWith('WITH c(lid,version)');
  const ok1={lid:'new1',version:1,later:1,member:1},okW={lid:'w1',version:1,later:0,member:1},ok3={lid:'new1',version:3,later:0,member:1};
  // Each malformed answer except the missing row has exactly the three expected rows, so it reaches the key and flag checks, not the length check.
  const cases=[['same-length empty rows',[{},{},{}]],['duplicate key',[ok1,okW,ok1]],['foreign key',[ok1,okW,{lid:'zz',version:3,later:0,member:1}]],['invalid later',[ok1,{...okW,later:2},ok3]],['invalid member',[ok1,okW,{...ok3,member:'1'}]],['string version',[ok1,okW,{...ok3,version:'3'}]],['missing row',[ok1,okW]]];
  for(const [label,results] of cases)if(label!=='missing row')assert.equal(results.length,3,label);
  for(const [label,results] of cases){
   const out=await read(rig(made.file,(sql,kind)=>kind==='all'&&isLive(sql)?{results}:undefined));
   assert.equal(out.ok,false,label);
   assert.equal(out.reason,'malformed_read',label);
   assert.equal(out.films,undefined,label+': nothing is attached');
  }
  const valid=await read(rig(made.file,(sql,kind)=>kind==='all'&&isLive(sql)?{results:[{lid:'new1',version:1,later:1,member:1},{lid:'w1',version:1,later:0,member:1},{lid:'new1',version:3,later:0,member:1}]}:undefined));
  assert.equal(valid.ok,true,'a valid one-to-one answer is accepted');
  assert.equal(valid.films.new1.occurrence.version,3);
  assert.equal(valid.superseded,1);
 }
 // The liveness plan: every probe is addressed by the candidate's lid through the staged indexes; no history table is scanned.
 {
  const {spawnSync}=await import('node:child_process');
  const plan=spawnSync('sqlite3',[made.file],{input:'EXPLAIN QUERY PLAN '+(()=>{const values=["'[{\"lid\":\"w1\",\"version\":1},{\"lid\":\"new1\",\"version\":3}]'","'"+S3+"'",'3',"'"+S3+"'"];let i=0;return Serving.LIVENESS.replace(/\?/g,()=>values[i++]);})()+';',encoding:'utf8'}).stdout.split('\n').map(line=>line.replace(/^[|`\s-]+/,'').trim()).filter(Boolean);
  assert.ok(!plan.some(line=>/^SCAN (a|w|s|m)\b/.test(line)),'no scan of the receipt, change, snapshot or member tables: '+plan.join(' | '));
  assert.ok(plan.some(line=>/^SEARCH a USING COVERING INDEX watchlist_discovery_ack_lid \(lid=\? AND watchlist_version>\?\)/.test(line)),plan.join(' | '));
  assert.ok(plan.some(line=>/^SEARCH w USING COVERING INDEX watchlist_change_lid \(lid=\?\)/.test(line)),plan.join(' | '));
  assert.ok(plan.some(line=>/^SEARCH s USING INDEX .*\(snapshot_id=\?\)/.test(line)),plan.join(' | '));
  assert.ok(plan.some(line=>/^SEARCH m USING .*\(snapshot_id=\? AND lid=\?\)/.test(line)),plan.join(' | '));
 }
 // Without either liveness index the readout is typed unknown and attaches nothing: it never falls back to a history scan.
 for(const index of Object.keys(Serving.LIVENESS_INDEXES)){
  const file=copy('noindex');
  d1Standin(file).sql('DROP INDEX '+index);
  const out=await read(d1Standin(file));
  assert.equal(out.ok,false,index);
  assert.equal(out.reason,'liveness_index_absent',index);
  const route=await call('/api/watchlist',{...made,file});
  assert.equal(route.status,200);
  assert.equal(route.body.discovery.state,'unknown');
  assert.equal(route.body.discovery.reason,'liveness_index_absent');
  assert.ok(route.body.films.every(film=>film.discovery===undefined),index+': nothing is attached');
 }
 // A growing receipt history changes neither the answer nor the number of statements of the readout.
 {
  const count=async file=>{let n=0;const source=d1Standin(file,{onQuery:async()=>{n++;}});const out=await read(source);return {out,n};};
  const small=await count(made.file);
  const file=copy('history');
  let insert='';
  for(let i=0;i<1500;i++)insert+=ack('hist-'+i,'added','old'+(i%50),1+(i%3),{state:'cancelled',reason:'superseded'});
  d1Standin(file).sql(insert);
  const large=await count(file);
  assert.equal(large.n,small.n,'the statement count does not grow with the history');
  assert.deepEqual(Object.keys(large.out.films).sort(),Object.keys(small.out.films).sort());
  assert.deepEqual(large.out.counts,small.out.counts);
 }
 // The clock is claimed only from evidence: an open slot needs the live slot row in a non-terminal status.
 const row=extra=>({snapshot_id:'s',kind:'added',lid:'x',version:2,slot_key:'k',committed_at:iso(NOW-86400000),ack_closed_at:null,ack_slot_status:'running',slot_found:'k',slot_closed_at:null,slot_status:'running',programme:RUN2,state:'pending',due_at:T,reason:'slot_unfinished',revision:1,...extra});
 const open=Serving.servingOutcome(row(),{programmeGeneration:RUN2,now:NOW});
 assert.equal(open.clock.slot,'open');
 assert.equal(open.clock.closedAt,null);
 assert.equal(open.breach,null);
 assert.equal(open.state,'pending');
 const noSlot=Serving.servingOutcome(row({slot_found:null,slot_status:null}),{programmeGeneration:RUN2,now:NOW});
 assert.equal(noSlot.clock.slot,'missing','no slot row is missing evidence, not an open slot');
 assert.equal(noSlot.breach,null);
 const badClock=Serving.servingOutcome(row({ack_closed_at:'yesterday',ack_slot_status:'finished'}),{programmeGeneration:RUN2,now:NOW});
 assert.equal(badClock.clock.slot,'invalid');
 assert.equal(badClock.clock.closedAt,null);
 assert.equal(badClock.clock.ceilingAt,null);
 const failedNoClock=Serving.servingOutcome(row({slot_status:'error'}),{programmeGeneration:RUN2,now:NOW});
 assert.equal(failedNoClock.clock.slot,'unknown','a terminal status without its closed_at is unknown, not open');
 assert.equal(failedNoClock.clock.closedAt,null);
 const failed=Serving.servingOutcome(row({ack_closed_at:T,ack_slot_status:'finished',state:'failed',due_at:null,reason:'identity_ambiguous',revision:3}),{programmeGeneration:null,now:NOW});
 assert.equal(failed.state,'failed');
 assert.equal(failed.generation,'unknown');
 assert.equal(failed.success,false);
 assert.equal(Serving.wellFormedReceipt(row({due_at:null})),false,'a pending receipt without a due time is malformed');
}
// AIR-764: programme and watchlist replace the embedded cast only while the person mode is canonical.
{
 const AT='2026-12-01T00:00:00.000Z';
 w1.directors=[{id:'actor/old',name:'Legacy'}];
 const seed=async (sql,{merge=false}={})=>{const made=await arrange({typed:true});made.db.sql(sql);if(merge){const rev=id=>Number(made.db.sql("SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id='"+id+"'),0) AS r")[0].r);await mergeFilms({DB:d1Standin(made.file)},{from:'film:w1',to:'film:live',expected:{from:rev('film:w1'),to:rev('film:live')},at:AT});}return made;};
 const people=`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:keep','keep',1,'${AT}'),('person:tmdb_actor/1','actor/1',1,'${AT}'),('person:tmdb_director/1','director/1',1,'${AT}');INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:tmdb_actor/1','person:keep','tmdb','${AT}','${AT}'),('person:tmdb_director/1','person:keep','tmdb','${AT}','${AT}');INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ('person:tmdb_actor/1','person:keep','name','Анна','tmdb','original','${AT}');`;
 const films=`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:w1',1,'${AT}'),('film:live',1,'${AT}');`;
 const credits=`INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:live','person:tmdb_actor/1','person:keep','director','legacy',0,'${AT}'),('film:live','person:tmdb_director/1','person:keep','director','legacy',1,'${AT}');`;
 const canonical=`UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;`;
 const legacy=await call('/api/programme',await seed(people+films+credits));
 assert.equal(legacy.status,200);
 assert.deepEqual(legacy.body.films[0].directors,[{id:'actor/old',name:'Legacy'}],'legacy mode keeps the stored cast');
 {
  const quiet=await seed(people+films+credits);let shadow=0;
  const db=d1Standin(quiet.file,{onBatch:async statements=>{if(statements.some(item=>/film_person_credit_record/.test(item.text)))shadow++;},onQuery:async text=>{if(/film_person_credit_record/.test(text))shadow++;}});
  await bundle.worker.fetch(new Request(SITE+'/api/watchlist'),{BUCKET:quiet.bucket,DB:db,TMDB_API_READ_ACCESS_TOKEN:'t',EPG_CHECKPOINT_DB_OPTIONAL:'standin'},{waitUntil(){}});
  assert.equal(shadow,0,'legacy mode does not read the shadow cast');
 }
 const seen=[];
 const made=await seed(people+films+credits+canonical,{merge:true});
 const db=d1Standin(made.file,{onBatch:async statements=>{if(statements.some(item=>/holder_revision/.test(item.text)))seen.push(statements.filter(item=>/holder_revision/.test(item.text)).length);},onQuery:async text=>{if(/holder_revision/.test(text))seen.push('query');}});
 const env={BUCKET:made.bucket,DB:db,TMDB_API_READ_ACCESS_TOKEN:'t',EPG_CHECKPOINT_DB_OPTIONAL:'standin'};
 const log=console.log;console.log=()=>{};
 let response;try{response=await bundle.worker.fetch(new Request(SITE+'/api/programme'),env,{waitUntil(){}});}finally{console.log=log;}
 const body=await response.json();
 assert.equal(response.status,200,JSON.stringify(body).slice(0,300));
 assert.deepEqual(body.films.find(film=>film.id==='w1').directors,[{id:'keep',holder:'person:keep',name:'Анна',original:'Анна'}],'one holder, the redirect target, the shared name');
 const watch=await bundle.worker.fetch(new Request(SITE+'/api/watchlist'),env,{waitUntil(){}});
 const watchBody=await watch.json();
 assert.equal(watch.status,200);
 assert.deepEqual(watchBody.films.find(film=>film.id==='w1').directors,[{id:'keep',holder:'person:keep',name:'Анна',original:'Анна'}],'the watchlist response uses the same canonical cast');
 assert.deepEqual(seen,[2,2],'each response reads the two resolved films once');
 const back=await seed(people+films+credits+canonical+`UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;`);
 const rolled=await call('/api/watchlist',back);
 assert.equal(rolled.status,200);
 assert.deepEqual(rolled.body.films.find(film=>film.id==='w1').directors,[{id:'actor/old',name:'Legacy'}],'rollback restores the stored cast');
 let partial='';
 for(let i=0;i<201;i++)partial+=`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:tmdb_actor/${100+i}','actor/${100+i}',1,'${AT}');INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:tmdb_actor/${100+i}','person:tmdb_actor/${100+i}','tmdb','${AT}','${AT}');INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ('person:tmdb_actor/${100+i}','person:tmdb_actor/${100+i}','name','Имя ${i}','tmdb','original','${AT}');INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:live','person:tmdb_actor/${100+i}','person:tmdb_actor/${100+i}','actor','legacy',${i},'${AT}');`;
 const wide=await seed(people+films+credits+partial+canonical,{merge:true});
 const wideBody=await (await bundle.worker.fetch(new Request(SITE+'/api/programme'),{BUCKET:wide.bucket,DB:d1Standin(wide.file),TMDB_API_READ_ACCESS_TOKEN:'t',EPG_CHECKPOINT_DB_OPTIONAL:'standin'},{waitUntil(){}})).json();
 assert.equal(wideBody.films.find(film=>film.id==='w1').creditsPartial,true,'a role past the cap stays partial');
 assert.equal(wideBody.films.find(film=>film.id==='w1').actors.length,200);
 const flipped=await seed(people+films+credits+canonical);
 let stamps=0;
 const flip=d1Standin(flipped.file,{onQuery:async text=>{if(/FROM canonical_person_authority/.test(text)){stamps++;if(stamps===3)flipped.db.sql("UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1");}}});
 const refused=await bundle.worker.fetch(new Request(SITE+'/api/programme'),{BUCKET:flipped.bucket,DB:flip,TMDB_API_READ_ACCESS_TOKEN:'t',EPG_CHECKPOINT_DB_OPTIONAL:'standin'},{waitUntil(){}});
 const refusedBody=await refused.json();
 assert.equal(refused.status,503);
 assert.equal(refusedBody.reason,'canonical_read_unavailable','a mode change during the read is not a stored-cast fallback');
 assert.equal(refusedBody.films,undefined,'a refused programme does not return a partial cast');
 {
  const live=await seed(people+films+credits+canonical,{merge:true});
  let armed=false;
  const racing=d1Standin(live.file,{onBatch:async statements=>{if(armed||!statements.some(item=>/holder_revision/.test(item.text)))return;armed=true;const rev=Number(live.db.sql("SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id='film:live'),0) AS r")[0].r);await mutateFilm({DB:d1Standin(live.file)},{id:'film:live',expectedRevision:rev,at:AT,film:{contractVersion:1},credits:{remove:[{personId:'person:tmdb_director/1',role:'director'}]}});}});
  const raced=await bundle.worker.fetch(new Request(SITE+'/api/programme'),{BUCKET:live.bucket,DB:racing,TMDB_API_READ_ACCESS_TOKEN:'t',EPG_CHECKPOINT_DB_OPTIONAL:'standin'},{waitUntil(){}});
  const racedBody=await raced.json();
  assert.equal(raced.status,503);
  assert.equal(racedBody.reason,'canonical_read_unavailable');
  assert.equal(racedBody.films,undefined,'the route does not fall back to a partial cast');
  assert.equal(Number(live.db.sql("SELECT COUNT(*) AS n FROM film_person_credit_record WHERE film_id='film:live' AND record_id='person:tmdb_director/1'")[0].n),0);
  const settled=await bundle.worker.fetch(new Request(SITE+'/api/programme'),{BUCKET:live.bucket,DB:d1Standin(live.file),TMDB_API_READ_ACCESS_TOKEN:'t',EPG_CHECKPOINT_DB_OPTIONAL:'standin'},{waitUntil(){}});
  const settledBody=await settled.json();
  assert.equal(settled.status,200);
  assert.deepEqual(settledBody.films.find(film=>film.id==='w1').directors,[{id:'keep',holder:'person:keep',name:'Анна',original:'Анна'}]);
 }
 const emptyMarker={prepare(){return {bind(){return {async first(){return null;},async all(){return {results:[]};}}}}},async batch(){return [];}};
 await assert.rejects(catalogEmbeddedCast({DB:emptyMarker},[{id:'w1'}]),/canonical_read_unavailable/,'a missing marker row is not legacy');
 const ident=await seed(people+films+credits+canonical+`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:other',1,'${AT}'),('film:bad',1,'${AT}'),('film:tmdb:999',1,'${AT}'),('film:cyclea',1,'${AT}'),('film:cycleb',1,'${AT}');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:other','letterboxd','lidclaim',1,0,NULL),('film:bad','letterboxd','lidbad',1,1,NULL);INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:other','person:tmdb_actor/1','person:keep','director','legacy',0,'${AT}'),('film:tmdb:999','person:tmdb_director/1','person:keep','actor','legacy',0,'${AT}');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:cyclea','film:cycleb','${AT}'),('film:cycleb','film:cyclea','${AT}');`);
 const castDb=d1Standin(ident.file);
 const resolved=await catalogEmbeddedCast({DB:castDb},[{id:'lidclaim',tmdbId:'999',tmdbLink:{status:'resolved',link:{type:'movie',id:'999'}}},{id:'lidtv',tmdbId:'90',tmdbLink:{status:'resolved',link:{type:'tv',id:'90'}}},{id:'lidbad'},{id:'cyclea'},{id:'tmdb_90'}]);
 assert.deepEqual(resolved.cast.get('lidclaim').directors,[{id:'keep',holder:'person:keep',name:'Анна',original:'Анна'}],'the trusted lid claim wins over a different movie id');
 assert.equal(resolved.cast.get('lidtv').creditsUnavailable,true,'a tv link does not borrow the movie row');
 assert.equal(resolved.cast.get('lidbad').creditsUnavailable,true,'a conflicting claim is withheld');
 assert.equal(resolved.cast.get('cyclea').creditsUnavailable,true,'a redirect cycle is withheld');
 assert.deepEqual(resolved.cast.get('tmdb_90').directors,[],'a proved film with no credits is empty, not withheld');
 const short=d1Standin(ident.file);const real=short.batch.bind(short);short.batch=async statements=>{const answers=await real(statements);return answers.slice(0,-1);};
 await assert.rejects(catalogEmbeddedCast({DB:short},[{id:'w1'}]),/canonical_read_unavailable/);
 const retired=await seed(people+films+credits+canonical+"INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('cast-retire','film:tmdb:90','retire','new1','90','5','{}','{\"by\":\"owner\",\"at\":\"x\",\"source\":\"y\"}','owner_request','{}','"+AT+"')");
 const retiredCast=await catalogEmbeddedCast({DB:d1Standin(retired.file)},[{id:'tmdb_90'}]);
 assert.equal(retiredCast.cast.get('tmdb_90').creditsUnavailable,true,'a retired movie key does not serve the physical row');
 let chain='';
 for(let i=0;i<10;i++)chain+=`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:deep${i}',1,'${AT}');`;
 for(let i=0;i<9;i++)chain+=`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:deep${i}','film:deep${i+1}','${AT}');`;
 const deep=await seed(people+films+credits+canonical+chain);
 const deepCast=await catalogEmbeddedCast({DB:d1Standin(deep.file)},[{id:'deep0'}]);
 assert.equal(deepCast.cast.get('deep0').creditsUnavailable,true,'a redirect chain past the loaded depth is not a terminal film');
 const moved=d1Standin(ident.file);const movedBatch=moved.batch.bind(moved);moved.batch=async statements=>{if(statements.some(item=>/film_person_credit_record/.test(item.text)))moved.sql("INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:w1','film:other','"+AT+"')");return movedBatch(statements);};
 await assert.rejects(catalogEmbeddedCast({DB:moved},[{id:'w1'}]),/canonical_read_unavailable/,'a film merge between identity and credits refuses');
 const exactRetired=await seed(people+films+credits+canonical+`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:exactlid',1,'${AT}');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:exactlid','tmdb','42424242',1,0,NULL);INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:exactlid','person:tmdb_actor/1','person:keep','director','legacy',0,'${AT}');INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('cast-exact','film:exactlid','retire','exactlid','42424242','5','{}','{\"by\":\"owner\",\"at\":\"x\",\"source\":\"y\"}','owner_request','{}','${AT}');`);
 const exactCast=await catalogEmbeddedCast({DB:d1Standin(exactRetired.file)},[{id:'exactlid'}]);
 assert.equal(exactCast.cast.get('exactlid').creditsUnavailable,true,'an exact lid whose attached movie is retired is withheld');
 const alias=await seed(people+films+credits+canonical+`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:lid-a',1,'${AT}'),('film:lid-b',1,'${AT}');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:lid-a','letterboxd','lid-a',1,0,NULL),('film:lid-b','letterboxd','lid-b',1,0,NULL);INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:lid-b','person:tmdb_actor/1','person:keep','director','legacy',3,'${AT}');`);
 const rev=id=>Number(alias.db.sql("SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id='"+id+"'),0) AS r")[0].r);
 await mergeFilms({DB:d1Standin(alias.file)},{from:'film:lid-a',to:'film:lid-b',expected:{from:rev('film:lid-a'),to:rev('film:lid-b')},at:AT,evidence:{verified:true}});
 const aliasCast=await catalogEmbeddedCast({DB:d1Standin(alias.file)},[{id:'lid-a'},{id:'lid-b'}]);
 assert.deepEqual(aliasCast.cast.get('lid-a').directors,[{id:'keep',holder:'person:keep',name:'Анна',original:'Анна'}],'the retired address follows the merge redirect');
 assert.deepEqual(aliasCast.cast.get('lid-b').directors,aliasCast.cast.get('lid-a').directors,'both verified lids serve the survivor cast');
 const contested=await seed(people+films+credits+canonical+`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:clean',1,'${AT}'),('film:rival',1,'${AT}');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:clean','letterboxd','cleanlid',1,0,NULL),('film:clean','tmdb','42424244',1,0,NULL),('film:rival','tmdb','42424244',0,1,NULL);INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:clean','person:tmdb_actor/1','person:keep','director','legacy',0,'${AT}');`);
 const contestedCast=await catalogEmbeddedCast({DB:d1Standin(contested.file)},[{id:'cleanlid'}]);
 assert.equal(contestedCast.cast.get('cleanlid').creditsUnavailable,true,'a clean requested lid does not serve a contested survivor claim');
 const via=await seed(people+films+credits+canonical+`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:via',1,'${AT}'),('film:via-live',1,'${AT}');INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:via','film:via-live','${AT}');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:via-live','tmdb','42424243',1,0,NULL);INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('cast-via','film:via-live','retire','via','42424243','5','{}','{\"by\":\"owner\",\"at\":\"x\",\"source\":\"y\"}','owner_request','{}','${AT}');`);
 const viaCast=await catalogEmbeddedCast({DB:d1Standin(via.file)},[{id:'via'}]);
 assert.equal(viaCast.cast.get('via').creditsUnavailable,true,'a redirect onto a retired movie is withheld');
 const emptyFilm=await seed(people+films+credits+canonical+`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:emptycast',1,'${AT}');`);
 const emptyDb=d1Standin(emptyFilm.file);const emptyBatch=emptyDb.batch.bind(emptyDb);emptyDb.batch=async statements=>{if(statements.some(item=>/holder_revision/.test(item.text)))emptyDb.sql("INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:emptycast','person:tmdb_actor/1','person:keep','director','legacy',0,'"+AT+"');INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:emptycast',1,'"+AT+"') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1, updated_at=excluded.updated_at");return emptyBatch(statements);};
 await assert.rejects(catalogEmbeddedCast({DB:emptyDb},[{id:'emptycast'}]),/canonical_read_unavailable/,'a credit added with its film revision bump refuses');
 const sameCount=await seed(people+films+credits+canonical+`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:held',1,'${AT}');INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:held','person:tmdb_actor/1','person:keep','director','legacy',0,'${AT}');`);
 const sameDb=d1Standin(sameCount.file);const sameBatch=sameDb.batch.bind(sameDb);sameDb.batch=async statements=>{if(statements.some(item=>/holder_revision/.test(item.text)))sameDb.sql("UPDATE film_person_credit_record SET person_id='person:tmdb_actor/1' WHERE film_id='film:held';INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','film:held',1,'"+AT+"') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1, updated_at=excluded.updated_at");return sameBatch(statements);};
 await assert.rejects(catalogEmbeddedCast({DB:sameDb},[{id:'held'}]),/canonical_read_unavailable/,'a same-count holder rewrite that bumps the film revision refuses');
 let creditCounts=0;
 const quietCast=d1Standin(sameCount.file,{onQuery:async text=>{if(/COUNT\(\*\) AS n FROM film_person_credit_record/.test(text))creditCounts++;}});
 await catalogEmbeddedCast({DB:quietCast},[{id:'w1'}]);
 if(process.env.AIR764_BASELINE!=='1')assert.equal(creditCounts,0,'the cast reader does not count credit rows');
 const movedClaim=d1Standin(ident.file);const claimBatch=movedClaim.batch.bind(movedClaim);movedClaim.batch=async statements=>{if(statements.some(item=>/holder_revision/.test(item.text)))movedClaim.sql("UPDATE film_external_id SET film_id='film:bad' WHERE scheme='letterboxd' AND value='lidclaim'");return claimBatch(statements);};
 await assert.rejects(catalogEmbeddedCast({DB:movedClaim},[{id:'lidclaim'}]),/canonical_read_unavailable/,'a requested claim that changes owner refuses');
 let budget='';
 for(let i=0;i<8;i++){
  budget+=`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:b${i}',1,'${AT}');`;
  budget+=`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:b${i}d','b${i}d',1,'${AT}'),('person:b${i}a','b${i}a',1,'${AT}'),('person:b${i}c','b${i}c',1,'${AT}');`;
  budget+=`INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:b${i}d','person:b${i}d','tmdb','${AT}','${AT}'),('person:b${i}a','person:b${i}a','tmdb','${AT}','${AT}'),('person:b${i}c','person:b${i}c','tmdb','${AT}','${AT}');`;
  budget+=`INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ('person:b${i}d','person:b${i}d','name','Режиссёр ${i}','tmdb','original','${AT}'),('person:b${i}a','person:b${i}a','name','Актёр ${i}','tmdb','original','${AT}'),('person:b${i}c','person:b${i}c','name','Второй ${i}','tmdb','original','${AT}');`;
  budget+=`INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:b${i}','person:b${i}d','person:b${i}d','director','legacy',0,'${AT}'),('film:b${i}','person:b${i}a','person:b${i}a','actor','legacy',1,'${AT}'),('film:b${i}','person:b${i}c','person:b${i}c','actor','legacy',2,'${AT}');`;
 }
 for(let i=0;i<8;i++)budget+=`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:other${i}',1,'${AT}');INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:other${i}','person:tmdb_actor/1','person:keep','director','legacy',${i},'${AT}');`;
 const measure=async mode=>{
  const made=await seed(people+films+credits+budget+(mode==='canonical'?canonical:''));
  let holderStatements=0,statements=0,rows=0;
  const db=d1Standin(made.file,{onBatch:async statementsIn=>{statements+=statementsIn.length;for(const item of statementsIn){if(/holder_revision/.test(item.text))holderStatements++;}},onQuery:async text=>{statements++;if(/holder_revision/.test(text))holderStatements++;}});
  const real=db.batch.bind(db);
  db.batch=async statementsIn=>{const answers=await real(statementsIn);for(const answer of answers)rows+=(answer?.results||[]).length;return answers;};
  const heapBefore=process.memoryUsage().heapUsed;
  const cast=await catalogEmbeddedCast({DB:db},Array.from({length:8},(_,i)=>({id:'b'+i,directors:[{id:'stored',name:'Stored'}],actors:[{id:'stored-a',name:'Stored'}]})));
  const heapDelta=process.memoryUsage().heapUsed-heapBefore;
  const one=cast.cast?.get('b0');
  return {holderStatements,statements,rows,heapDelta,directors:one?.directors.length??null,actors:one?.actors.length??null,unavailable:cast.cast?[...cast.cast.values()].filter(item=>item.creditsUnavailable).length:null};
 };
 const legacyCast=await measure('legacy');
 const canonicalCast=await measure('canonical');
 assert.equal(legacyCast.holderStatements,0,'legacy overlay reads no credit row');
 assert.equal(canonicalCast.holderStatements,8,'canonical overlay reads each requested film once');
 assert.equal(legacyCast.directors,null);
 assert.equal(canonicalCast.directors,1);assert.equal(canonicalCast.actors,2);
 assert.equal(canonicalCast.unavailable,0);
 assert.ok(canonicalCast.heapDelta<16*1024*1024,'populated cast stays within 16 MB, delta '+canonicalCast.heapDelta);
 const over=await seed(people+films+credits+canonical);
 await assert.rejects(catalogEmbeddedCast({DB:d1Standin(over.file)},Array.from({length:20001},(_,i)=>({id:'x'+i}))),/canonical_read_unavailable/,'a list past the existing film cap refuses instead of scanning');
 console.log('AIR-764 similar cast cost: legacy statements '+legacyCast.statements+' rows '+legacyCast.rows+' heap '+legacyCast.heapDelta+'; canonical statements '+canonicalCast.statements+' holder '+canonicalCast.holderStatements+' rows '+canonicalCast.rows+' heap '+canonicalCast.heapDelta);
 const catalogPayload=JSON.stringify({id:'tmdb_90',tmdbId:'90',canonicalIdentity:'tmdb:90',title:'Catalog Film',directors:[{id:'actor/old',name:'Legacy'}],actors:[],shows:[]});
 const catalogSql=people+films+credits+canonical+`INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:tmdb:90','person:tmdb_actor/1','person:keep','director','legacy',4,'${AT}');UPDATE discovery_authority SET programme_run_id='${RUN2}' WHERE id=1;INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,generation,state,payload_json) VALUES ('tmdb_90','90','movie','tmdb:90',1,'current','${catalogPayload.replace(/'/g,"''")}');`;
 const catalogMade=await seed(catalogSql);
 catalogMade.bucket.objects.set('epg/generations/'+RUN2+'/discovered-films.json',{text:JSON.stringify({tmdb_90:JSON.parse(catalogPayload)}),customMetadata:{}});
 const catalogResponse=await call('/api/programme',catalogMade);
 assert.equal(catalogResponse.status,200,JSON.stringify(catalogResponse.body).slice(0,240));
 const catalogFilm=(catalogResponse.body.catalogFilms||[]).find(film=>film.id==='tmdb_90');
 assert.ok(catalogFilm,JSON.stringify({part:catalogResponse.body.catalogPart,ids:(catalogResponse.body.catalogFilms||[]).map(film=>film.id)}));
 assert.equal('directors' in catalogFilm||'actors' in catalogFilm,false,'AIR-993: canonical mode serves no cast on a catalog film, and never the stored legacy one');
 assert.equal(catalogFilm.title,'Catalog Film','AIR-993: a catalog film keeps the title of its catalog record');
 assert.equal(catalogFilm.shows[0].channel,'Ch 1','catalog shows stay on the presented film');
 {
  const countReads=async(file,pathname)=>{let holder=0;const db=d1Standin(file,{onBatch:async statements=>{holder+=statements.filter(item=>/holder_revision/.test(item.text)).length;},onQuery:async text=>{if(/holder_revision/.test(text))holder++;}});const response=await bundle.worker.fetch(new Request(SITE+pathname),{BUCKET:catalogMade.bucket,DB:db,TMDB_API_READ_ACCESS_TOKEN:'t',EPG_CHECKPOINT_DB_OPTIONAL:'standin'},{waitUntil(){}});return {status:response.status,body:await response.json(),holder};};
  const discovery=await countReads(catalogMade.file,'/api/catalog/film/90');
  assert.equal(discovery.status,200,JSON.stringify(discovery.body).slice(0,240));
  assert.deepEqual(discovery.body.film.directors,[{id:'keep',holder:'person:keep',name:'Анна'}]);
  assert.deepEqual(discovery.body.film.personReader,{mode:'canonical',generation:1});
  assert.equal(discovery.holder,1,'the Discovery page uses the shared overlay once');
  // The fixture's `new1` member is the same Film as tmdb_90; without that claim the catalog Film is a Film of its own, so a credit read of it is visible.
  const apartMade=await seed(catalogSql+"DELETE FROM film_external_id WHERE scheme='letterboxd' AND value='new1';");
  const programme=await countReads(apartMade.file,'/api/programme');
  assert.equal(programme.status,200,JSON.stringify(programme.body).slice(0,240));
  assert.ok(programme.body.catalogFilms.some(film=>film.id==='tmdb_90'));
  assert.equal(programme.holder,1,'AIR-993: one credit statement for the one readable programme film, none for the catalog film');
  const legacyMade=await seed(catalogSql+`UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;`);
  const legacyProgramme=await countReads(legacyMade.file,'/api/programme');
  assert.equal(legacyProgramme.status,200,JSON.stringify(legacyProgramme.body).slice(0,240));
  assert.deepEqual(legacyProgramme.body.catalogFilms.find(film=>film.id==='tmdb_90')?.directors,[{id:'actor/old',name:'Legacy'}],'AIR-993: outside canonical mode the stored cast stays');
  const retainedSql=catalogSql+`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:91',1,'${AT}');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:91','tmdb','91',1,0,NULL);INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:tmdb:91','person:tmdb_actor/1','person:keep','director','legacy',0,'${AT}');`;
  const retainedMade=await seed(retainedSql);
  const retained=await countReads(retainedMade.file,'/api/catalog/film/91');
  assert.equal(retained.status,200,JSON.stringify(retained.body).slice(0,240));
  assert.equal(retained.body.film.directors[0].holder,'person:keep');
  assert.equal(retained.body.film.personReader.mode,'canonical');
  assert.equal(retained.holder,0,'the retained page proves its own cast and is not overlaid again');
  const offerShow={channelId:'c1',channel:'Ch 1',start:NOW-3600000,end:NOW+3600000};
  const offerFilm={id:'tmdb_91',tmdbId:'91',canonicalIdentity:'tmdb:91',title:'Off List',original:'Off List',year:2020,runtime:100,genres:[],poster:null,directors:[{id:'actor/old',name:'Legacy'}],actors:[{id:'actor/old2',name:'Stored'}],shows:[offerShow],showsProgrammeRunId:RUN2};
  const offerSql=catalogSql+`INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:91',1,'${AT}');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:91','tmdb','91',1,0,NULL);INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:tmdb:91','person:tmdb_actor/1','person:keep','director','legacy',5,'${AT}');INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,generation,state,payload_json) VALUES ('tmdb_91','91','movie','tmdb:91',1,'current','${JSON.stringify(offerFilm).replace(/'/g,"''")}');`;
  const available=async mode=>{
   const made=await seed(offerSql+(mode==='canonical'?'':`UPDATE canonical_person_authority SET mode='legacy',generation=2 WHERE id=1;`));
   const discovered={...JSON.parse(catalogPayload),tmdb_91:offerFilm};
   made.bucket.objects.set('epg/generations/'+RUN2+'/discovered-films.json',{text:JSON.stringify(discovered),customMetadata:{}});
   made.bucket.objects.set('epg/discovered-films.json',{text:JSON.stringify(discovered),customMetadata:{}});
   const profileBody=JSON.parse(made.bucket.objects.get('enrichment/profile/current.json').text);
   const canon=value=>Array.isArray(value)?value.map(canon):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canon(value[key])])):value;
   const profileHash=createHash('sha256').update(JSON.stringify(canon(profileBody))).digest('hex');
   made.db.sql("INSERT INTO prediction_profile (version,profile_hash,active,created_at,r2_key,content_sha256) VALUES (1,'"+profileBody.profileHash+"',1,'2026-11-01T00:00:00.000Z','enrichment/profile/current.json','"+profileHash+"')");
   const hash='h91';
   const display=JSON.stringify({predictedRating:4.5,probability4Plus:0.74,confidence:'high',fingerprintHash:hash,tasteProfileVersion:profileBody.version,tasteProfileHash:profileBody.profileHash,fingerprintSchemaVersion:1,predictionPromptVersion:1,generatedAt:'2026-11-01T00:00:00.000Z',matchSignals:['Investigation'],mainRisk:'Slow start',moodLabels:['мрачный']}).replaceAll("'","''");
   const features=JSON.stringify({fingerprintHash:hash,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,invalidatedAt:null,plotMechanics:['investigation'],moodLabels:['мрачный'],execution:{payoff:'strong'}}).replaceAll("'","''");
   made.db.sql("INSERT INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES ('tmdb_91',"+profileBody.version+",'"+profileBody.profileHash+"','"+hash+"',1,1,4.5,'pv/tmdb_91','sha','2026-11-01T00:00:00.000Z','"+display+"');INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,generated_at,invalidated_at,r2_key,content_sha256,features_json) VALUES ('tmdb_91','"+hash+"',1,1,'2026-11-01T00:00:00.000Z',NULL,'fp/tmdb_91','"+"a".repeat(64)+"','"+features+"')");
   made.db.sql("INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason,source_tmdb) VALUES ('"+RUN2+"','tmdb_91','c1',"+offerShow.start+","+offerShow.end+",'Ch 1',NULL,'discovery','confirmed','91')");
   let statements=0,holder=0,rows=0;
   const db=d1Standin(made.file,{onBatch:async statementsIn=>{statements+=statementsIn.length;holder+=statementsIn.filter(item=>/holder_revision/.test(item.text)).length;},onQuery:async()=>{statements++;}});
   const real=db.batch.bind(db);db.batch=async statementsIn=>{const answers=await real(statementsIn);for(const answer of answers)rows+=(answer?.results||[]).length;return answers;};
   const response=await bundle.worker.fetch(new Request(SITE+'/api/catalog/available'),{BUCKET:made.bucket,DB:db,TMDB_API_READ_ACCESS_TOKEN:'t',EPG_CHECKPOINT_DB_OPTIONAL:'standin'},{waitUntil(){}});
   const body=await response.json();
   const film=(body.films||[]).find(item=>item.id==='tmdb_91')||null;
   return {status:response.status,ids:(body.films||[]).map(item=>item.id),profile:body.profile||null,run:body.programmeRunId||null,pinned:body.pinned,error:body.error||null,film,statements,rows,creditStatements:holder,reason:body.reason||null};
  };
  const legacyAvailable=await available('legacy');
  const canonicalAvailable=await available('canonical');
  console.log('AIR-946 available cast: legacy '+JSON.stringify(legacyAvailable)+' canonical '+JSON.stringify(canonicalAvailable));
  assert.equal(legacyAvailable.status,200,JSON.stringify(legacyAvailable));
  assert.equal(canonicalAvailable.status,200,JSON.stringify(canonicalAvailable));
  assert.deepEqual(canonicalAvailable.ids,legacyAvailable.ids,'the same eligible ids in both person modes');
  assert.ok(legacyAvailable.ids.includes('tmdb_91'),'a film off the watchlist with a show in the window is offered');
  assert.deepEqual(legacyAvailable.film.directors,[{id:'actor/old',name:'Legacy'}]);
  assert.deepEqual(legacyAvailable.film.actors,[{id:'actor/old2',name:'Stored'}]);
  assert.deepEqual(canonicalAvailable.film.directors,[{id:'keep',holder:'person:keep',name:'Анна',original:'Анна'}]);
  assert.deepEqual(canonicalAvailable.film.actors,[]);
  assert.equal(legacyAvailable.creditStatements,0,'legacy Finds reads no canonical credit row');
  assert.ok(canonicalAvailable.creditStatements>=1,'canonical Finds reads the offered film');
 }
 const legacyFlip=await seed(people+films+credits);
 let legacyStamps=0;
 const legacyDb=d1Standin(legacyFlip.file,{onQuery:async text=>{if(/FROM canonical_person_authority/.test(text)){legacyStamps++;if(legacyStamps===2)legacyFlip.db.sql("UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1");}}});
 const legacyRefused=await bundle.worker.fetch(new Request(SITE+'/api/programme'),{BUCKET:legacyFlip.bucket,DB:legacyDb,TMDB_API_READ_ACCESS_TOKEN:'t',EPG_CHECKPOINT_DB_OPTIONAL:'standin'},{waitUntil(){}});
 const legacyBody=await legacyRefused.json();
 assert.equal(legacyRefused.status,503);
 assert.equal(legacyBody.reason,'canonical_read_unavailable','legacy to canonical at the final proof is not the stored cast');
 const named=`INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:director/alex-brewer','director/alex-brewer',1,'${AT}'),('person:outsider','outsider',1,'${AT}');INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:director/alex-brewer','person:director/alex-brewer','tmdb','${AT}','${AT}'),('person:outsider','person:outsider','tmdb','${AT}','${AT}');INSERT INTO person_dimension (person_id,dimension,status,source,source_version,provenance_json,value,authority,updated_at) VALUES ('person:director/alex-brewer','localization','reviewed','owner','v1','{}','Каноническое','owner','${AT}');INSERT INTO person_localization_source (person_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('person:director/alex-brewer','tmdb','Чужое','v1','{"scope":["person:outsider"]}','cast-scope','${AT}','${AT}');INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:live','person:director/alex-brewer','person:director/alex-brewer','actor','legacy',9,'${AT}');`;
 const dict=await seed(people+films+credits+canonical+named,{merge:true});
 const dictBody=await (await bundle.worker.fetch(new Request(SITE+'/api/programme'),{BUCKET:dict.bucket,DB:d1Standin(dict.file),TMDB_API_READ_ACCESS_TOKEN:'t',EPG_CHECKPOINT_DB_OPTIONAL:'standin'},{waitUntil(){}})).json();
 const dictActor=dictBody.films.find(film=>film.id==='w1').actors.find(person=>person.id==='director/alex-brewer');
 assert.equal(dictActor.name,'Каноническое','the shared name policy wins over the compiled dictionary');
 assert.notEqual(dictActor.name,'Чужое','a source fact scoped outside the holder is not the display name');
}
await nonFunctional('watchlist-cast-cohort',async()=>{
 const cohortSize=1100;
 if(process.env.AIR764_FANOUT&&process.env.AIR764_FANOUT!=='control'&&!process.env.AIR764_COHORT_DUMP)throw new Error('AIR764_FANOUT='+process.env.AIR764_FANOUT+' only prepares a dump: set AIR764_COHORT_DUMP too, the control assertions do not hold for a fan-out fixture');
 const fanout=fanoutPlan(process.env.AIR764_FANOUT||'control',cohortSize);
 const roster=[['person:d0','d0','Режиссёр 0'],['person:d1','d1','Режиссёр 1'],['person:a0','a0','Актёр 0'],['person:a1','a1','Актёр 1']];
 const castSql=mode=>{
  let sql='';
  for(const [id,role,name] of roster)sql+="INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('"+id+"','"+role+"',1,'"+PAST+"');INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('"+id+"','"+id+"','tmdb','"+PAST+"','"+PAST+"');INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ('"+id+"','"+id+"','name','"+name+"','tmdb','original','"+PAST+"');";
  // AIR-764 attribution slice: AIR764_FANOUT=e6|dense50 replaces the four-person control credits with a distinct-holder fan-out (tests/support/cohort-fanout.mjs); default is the control.
  if(fanout)sql+=fanoutSql(fanout,PAST);
  else{
  for(let i=0;i<cohortSize;i++){
   const d=roster[i%2],a=roster[2+(i%2)];
   sql+="INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:tmdb:"+(1000+i)+"','"+d[0]+"','"+d[0]+"','director','legacy',0,'"+PAST+"'),('film:tmdb:"+(1000+i)+"','"+a[0]+"','"+a[0]+"','actor','legacy',1,'"+PAST+"');";
  }
  for(let n=2;n<14;n++)sql+="INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:tmdb:1001','"+roster[n%4][0]+"','"+roster[n%4][0]+"','actor','tmdb',"+n+",'"+PAST+"');";
  }
  if(mode==='canonical')sql+="UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;";
  return sql;
 };
 const settle=async made=>{
  const rows=made.db.sql("SELECT lid, attempts FROM watchlist_admission_pending WHERE state='pending'");
  for(const row of rows){
   const out=await Watchlist.settleAdmission(made.db,{lid:row.lid,state:'resolved',attempts:Number(row.attempts),resolvedBy:'cohort-credit',now:NOW});
   assert.equal(out.ok,true,row.lid+' '+JSON.stringify(out));
  }
 };
 const grow=async(made,upto)=>{
  await settle(made);
  const list=[member('w1','Hot Film'),...Array.from({length:upto},(_,i)=>member('c'+i,'Cohort '+i)),member('new1','New Film')];
  const out=await Watchlist.publishSnapshot(made.db,list,{scanId:'s'+upto,observedAt:PAST,completedAt:PAST},{now:NOW});
  assert.equal(out.ok,true,upto+' '+JSON.stringify(out));
 };
 const measureRoute=async(made,pathname)=>{
  const rowStats={read:0,written:0};let statements=0,invocations=0,credits=0,names=0,counts=0,proofs=0,other=0;const otherKinds=new Map();
  const classify=text=>{if(/holder_revision/.test(text))credits++;else if(/person_dimension|person_record_alias|person_localization_source/.test(text))names++;else if(/COUNT\(\*\) AS n FROM film_person_credit_record/.test(text))counts++;else if(/canonical_revision|canonical_person_authority/.test(text))proofs++;else {other++;const key=text.replace(/\s+/g,' ').slice(0,72);otherKinds.set(key,(otherKinds.get(key)||0)+1);}};
  const db=d1Standin(made.file,{rowStats,onBatch:async list=>{invocations++;statements+=list.length;for(const item of list)classify(item.text);},onQuery:async text=>{invocations++;statements++;classify(text);}});
  const bucketWrites=made.bucket.writes.length;
  const response=await bundle.worker.fetch(new Request(SITE+pathname),{BUCKET:made.bucket,DB:db,TMDB_API_READ_ACCESS_TOKEN:'t',EPG_CHECKPOINT_DB_OPTIONAL:'standin'},{waitUntil(){}});
  const body=await response.json();
  const pick=id=>(body.films||[]).find(film=>film.id===id)||null;
  const cast=film=>film&&{directors:film.directors,actors:film.actors};
  return {status:response.status,films:Array.isArray(body.films)?body.films.length:null,ids:(body.films||[]).map(film=>film.id),early:cast(pick('c0')),late:cast(pick('c1001')),offer:cast(pick('tmdb_91')),error:body.error||body.reason||null,statements,invocations,rows:rowStats.read,written:rowStats.written,bucketWrites:made.bucket.writes.length-bucketWrites,credits,names,counts,proofs,other,otherTop:[...otherKinds.entries()].sort((a,b)=>b[1]-a[1]).slice(0,5)};
 };
 const prepare=async mode=>{
  const made=await arrange({typed:true,cohort:cohortSize,admitted:400,canonical:'trusted',storedCast:true});
  made.db.sql(castSql(mode));
  await grow(made,900);
  await grow(made,cohortSize);
  await settle(made);
  const pending=Number(made.db.sql("SELECT COUNT(*) AS n FROM watchlist_admission_pending WHERE state='pending'")[0].n);
  assert.equal(pending,0,'every cohort admission is settled');
  const start=NOW-3600000,end=NOW+3600000;
  const offer={id:'tmdb_91',tmdbId:'91',canonicalIdentity:'tmdb:91',title:'Off List',original:'Off List',year:2020,runtime:100,genres:[],directors:[{id:'actor/old',name:'Legacy'}],actors:[{id:'actor/old2',name:'Stored'}],shows:[{channelId:'c1',channel:'Ch 1',start,end}],showsProgrammeRunId:RUN2};
  const profileBody=JSON.parse(made.bucket.objects.get('enrichment/profile/current.json').text);
  const canon=value=>Array.isArray(value)?value.map(canon):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canon(value[key])])):value;
  const hash='h91';
  const display=JSON.stringify({predictedRating:4.5,probability4Plus:0.74,confidence:'high',fingerprintHash:hash,tasteProfileVersion:profileBody.version,tasteProfileHash:profileBody.profileHash,fingerprintSchemaVersion:1,predictionPromptVersion:1,generatedAt:'2026-11-01T00:00:00.000Z',matchSignals:['Investigation'],mainRisk:'Slow start',moodLabels:['мрачный']}).replaceAll("'","''");
  const features=JSON.stringify({fingerprintHash:hash,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,invalidatedAt:null,plotMechanics:['investigation'],moodLabels:['мрачный'],execution:{payoff:'strong'}}).replaceAll("'","''");
  made.db.sql("UPDATE discovery_authority SET programme_run_id='"+RUN2+"' WHERE id=1;INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:91',1,'"+PAST+"');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('film:tmdb:91','tmdb','91',1,0,NULL);INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:tmdb:91','person:d0','person:d0','director','legacy',0,'"+PAST+"'),('film:tmdb:91','person:a0','person:a0','actor','legacy',1,'"+PAST+"');INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,basis,match_reason,source_tmdb) VALUES ('"+RUN2+"','tmdb_91','c1',"+start+","+end+",'Ch 1','discovery','confirmed','91');INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,generation,state,payload_json) VALUES ('tmdb_91','91','movie','tmdb:91',1,'current','"+JSON.stringify(offer).replaceAll("'","''")+"');INSERT INTO prediction_profile (version,profile_hash,active,created_at,r2_key,content_sha256) VALUES (1,'"+profileBody.profileHash+"',1,'2026-11-01T00:00:00.000Z','enrichment/profile/current.json','"+createHash('sha256').update(JSON.stringify(canon(profileBody))).digest('hex')+"');INSERT INTO prediction_pointer (film_id,taste_profile_version,taste_profile_hash,fingerprint_hash,fingerprint_schema_version,prediction_prompt_version,predicted_rating,r2_key,content_sha256,updated_at,display_json) VALUES ('tmdb_91',"+profileBody.version+",'"+profileBody.profileHash+"','"+hash+"',1,1,4.5,'pv/tmdb_91','sha','2026-11-01T00:00:00.000Z','"+display+"');INSERT INTO prediction_fingerprint (film_id,fingerprint_hash,schema_version,prompt_version,generated_at,invalidated_at,r2_key,content_sha256,features_json) VALUES ('tmdb_91','"+hash+"',1,1,'2026-11-01T00:00:00.000Z',NULL,'fp/tmdb_91','"+"a".repeat(64)+"','"+features+"')");
  made.bucket.objects.set('epg/generations/'+RUN2+'/discovered-films.json',{text:JSON.stringify({tmdb_91:offer}),customMetadata:{}});
  return made;
 };
 const canonicalMade=await prepare('canonical');
 const legacyMade=await prepare('legacy');
 // AIR-764 peak-memory slice: scripts/cohort-memory-workerd.mjs runs this same synthetic cohort in the built bundle under local workerd; it needs the two prepared databases and their R2 objects on disk.
 if(process.env.AIR764_COHORT_DUMP){
  fs.mkdirSync(process.env.AIR764_COHORT_DUMP,{recursive:true});
  for(const [label,made] of [['canonical',canonicalMade],['legacy',legacyMade]]){
   fs.copyFileSync(made.file,path.join(process.env.AIR764_COHORT_DUMP,label+'.sqlite'));
   fs.writeFileSync(path.join(process.env.AIR764_COHORT_DUMP,label+'.r2.json'),JSON.stringify(Object.fromEntries([...made.bucket.objects].map(([key,item])=>[key,item.text]))));
  }
  const named=fanout?{kind:fanout.kind,stats:fanoutStats(fanout),canonical:fanoutOracle(fanout)}:{kind:'control'};
  fs.writeFileSync(path.join(process.env.AIR764_COHORT_DUMP,'oracle.json'),JSON.stringify(named));
  // The assertions below are the control case's own; a fan-out variant is only prepared for the workerd harness.
  if(fanout){console.log('AIR-764 fan-out dump '+JSON.stringify(named.stats));return;}
 }
 const canonicalProgramme=await measureRoute(canonicalMade,'/api/programme');
 const canonicalWatch=await measureRoute(canonicalMade,'/api/watchlist');
 const canonicalFinds=await measureRoute(canonicalMade,'/api/catalog/available');
 const legacyProgramme=await measureRoute(legacyMade,'/api/programme');
 const legacyWatch=await measureRoute(legacyMade,'/api/watchlist');
 const legacyFinds=await measureRoute(legacyMade,'/api/catalog/available');
 const together=await Promise.all([canonicalMade,legacyMade].flatMap(made=>['/api/programme','/api/watchlist','/api/catalog/available'].map(pathname=>measureRoute(made,pathname))));
 const expected=[member('w1','Hot Film'),...Array.from({length:cohortSize},(_,i)=>member('c'+i,'Cohort '+i)),member('new1','New Film')].map(film=>film.id);
 const canonicalCast={directors:[{id:'d0',name:'Режиссёр 0',holder:'person:d0',original:'Режиссёр 0'}],actors:[{id:'a0',name:'Актёр 0',holder:'person:a0',original:'Актёр 0'}]};
 const laterCast={directors:[{id:'d1',name:'Режиссёр 1',holder:'person:d1',original:'Режиссёр 1'}],actors:[{id:'a1',name:'Актёр 1',holder:'person:a1',original:'Актёр 1'}]};
 const storedEarly={directors:[{id:'stored-d0',name:'Stored director 0'}],actors:[{id:'stored-a0',name:'Stored actor 0'}]};
 const storedLate={directors:[{id:'stored-d1',name:'Stored director 1'}],actors:[{id:'stored-a1',name:'Stored actor 1'}]};
 const storedOffer={directors:[{id:'actor/old',name:'Legacy'}],actors:[{id:'actor/old2',name:'Stored'}]};
 const brief=item=>({status:item.status,films:item.films,statements:item.statements,invocations:item.invocations,rows:item.rows,written:item.written,bucketWrites:item.bucketWrites,credits:item.credits,names:item.names,counts:item.counts,proofs:item.proofs,other:item.other,otherTop:item.otherTop});
 console.log('AIR-946 cohort cast '+JSON.stringify({canonicalProgramme:brief(canonicalProgramme),canonicalWatch:brief(canonicalWatch),canonicalFinds:brief(canonicalFinds),legacyProgramme:brief(legacyProgramme),legacyWatch:brief(legacyWatch),legacyFinds:brief(legacyFinds)}));
 const assertList=(item,early,late)=>{assert.equal(item.status,200);assert.deepEqual(item.ids,expected);assert.deepEqual(item.early,early);assert.deepEqual(item.late,late);assert.equal(item.written,0);assert.equal(item.bucketWrites,0);};
 const assertFinds=(item,offer)=>{assert.equal(item.status,200);assert.deepEqual(item.ids,['tmdb_91']);assert.deepEqual(item.offer,offer);assert.equal(item.written,0);assert.equal(item.bucketWrites,0);};
 for(const item of [canonicalProgramme,canonicalWatch,together[0],together[1]])assertList(item,canonicalCast,laterCast);
 for(const item of [legacyProgramme,legacyWatch,together[3],together[4]])assertList(item,storedEarly,storedLate);
 for(const item of [canonicalFinds,together[2]])assertFinds(item,canonicalCast);
 for(const item of [legacyFinds,together[5]])assertFinds(item,storedOffer);
 assert.ok(canonicalProgramme.credits>=cohortSize,'each cohort film is read');
 assert.equal(legacyProgramme.credits,0);
 if(process.env.AIR764_BASELINE!=='1')for(const item of [canonicalProgramme,canonicalWatch,canonicalFinds,together[0],together[1],together[2],legacyProgramme,legacyWatch,legacyFinds,together[3],together[4],together[5]])assert.equal(item.counts,0,'no measured route counts credit rows');
 assert.equal(canonicalProgramme.written,0);
 assert.equal(legacyProgramme.written,0);
 assert.ok(canonicalProgramme.rows>canonicalProgramme.films,'cohortCastRows>films: rowStats counts every returned row, not one figure per route');
 const {spawnSync}=await import('node:child_process');
 {
  const ids=canonicalMade.db.sql('SELECT id FROM film').map(row=>row.id);
  const countSql="SELECT film_id, COUNT(*) AS n FROM film_person_credit_record WHERE film_id IN (SELECT value FROM json_each('"+JSON.stringify(ids).replaceAll("'","''")+"')) GROUP BY film_id";
  const counted=spawnSync('sqlite3',[canonicalMade.file],{input:'.stats vmstep\n'+countSql+';\n',encoding:'utf8'}).stdout;
  const steps=/VM-steps: (\d+)/.exec(counted);
  assert.ok(steps,counted.slice(0,200));
  console.log('AIR-764 illustrative all-film count vm '+steps[1]+' films '+ids.length);
 }
 const {CREDIT_SELECTION_SQL}=await import('../src/film-person-authority.js');
 const probe=CREDIT_SELECTION_SQL.replace('SELECT ?,?,?,?',"SELECT 'film:tmdb:1001',201,'film:tmdb:1001',201");
 const steps=file=>{const out=spawnSync('sqlite3',[file],{input:'.stats vmstep\n'+probe+';\n',encoding:'utf8'}).stdout;const found=/VM-steps: (\d+)/.exec(out);assert.ok(found,out.slice(0,200));return Number(found[1]);};
 const RANK_DDL="CREATE INDEX film_person_credit_record_by_rank ON film_person_credit_record (film_id, role, (CASE WHEN source='legacy' THEN 0 ELSE 1 END), source_ordinal, record_id, source)";
 const indexSql=file=>{const out=spawnSync('sqlite3',[file],{input:"SELECT sql FROM sqlite_master WHERE type='index' AND name='film_person_credit_record_by_rank';\n",encoding:'utf8'});assert.equal(out.status,0,out.stderr);return out.stdout.trim();};
 const unindexed=canonicalMade.file+'-plain';
 fs.copyFileSync(canonicalMade.file,unindexed);
 const dropped=spawnSync('sqlite3',[unindexed],{input:'DROP INDEX IF EXISTS film_person_credit_record_by_rank;\n',encoding:'utf8'});
 assert.equal(dropped.status,0,dropped.stderr);
 assert.equal(indexSql(unindexed),'');
 const indexed=canonicalMade.file+'-rank';
 fs.copyFileSync(canonicalMade.file,indexed);
 if(!indexSql(indexed)){const created=spawnSync('sqlite3',[indexed],{input:RANK_DDL+';\n',encoding:'utf8'});assert.equal(created.status,0,created.stderr);}
 assert.equal(indexSql(indexed),RANK_DDL);
 const plainSteps=steps(unindexed);
 const rankedSteps=steps(indexed);
 const ranked=await measureRoute({file:indexed,bucket:canonicalMade.bucket},'/api/programme');
 assert.deepEqual(ranked.early.directors.map(person=>person.holder),['person:d0']);
 assert.notEqual(plainSteps,rankedSteps,'the unindexed arm and the rank index arm take different plans');
 console.log('AIR-946 cohort index vm '+plainSteps+' -> '+rankedSteps+' rows '+canonicalProgramme.rows+' -> '+ranked.rows+' statements '+canonicalProgramme.statements+' -> '+ranked.statements);
 const repo=path.dirname(path.dirname(new URL(import.meta.url).pathname));
 const heapProbe=async(label,made)=>{
  const bucketFile=made.file+'.bucket.json';
  const dump={};
  for(const [key,item] of made.bucket.objects)dump[key]=item.text;
  fs.writeFileSync(bucketFile,JSON.stringify(dump));
  const script=made.file+'.heap.mjs';
  fs.writeFileSync(script,`import {loadBundle,SITE} from ${JSON.stringify(path.join(repo,'tests/get-write-audit-lib.mjs'))};\nimport {d1Standin} from ${JSON.stringify(path.join(repo,'tests/d1-standin.mjs'))};\nimport {MemoryBucket} from ${JSON.stringify(path.join(repo,'tests/memory-bucket.mjs'))};\nimport fs from 'node:fs';\nconst bundle=await loadBundle();\nconst bucket=new MemoryBucket();bucket.writes=[];\nfor(const [key,text] of Object.entries(JSON.parse(fs.readFileSync(process.argv[2],'utf8'))))bucket.objects.set(key,{text,customMetadata:{}});\nlet peak=0;const note=()=>{const used=process.memoryUsage().heapUsed;if(used>peak)peak=used;};\nconst read=bucket.get.bind(bucket);bucket.get=async key=>{note();return read(key)};const put=bucket.put.bind(bucket);bucket.put=async(...args)=>{bucket.writes.push('put');return put(...args)};const remove=bucket.delete.bind(bucket);bucket.delete=async key=>{bucket.writes.push('delete');return remove(key)};\nconst rowStats={read:0,written:0};\nconst db=d1Standin(process.argv[3],{rowStats,onBatch:async()=>note(),onQuery:async()=>note()});\nconsole.log=()=>{};console.warn=()=>{};\nconst baseline=process.memoryUsage().heapUsed;peak=baseline;\nconst timer=setInterval(note,1);\nconst paths=['/api/programme','/api/watchlist','/api/catalog/available'];\nconst responses=await Promise.all(paths.map(pathname=>bundle.worker.fetch(new Request(${JSON.stringify(SITE)}+pathname),{BUCKET:bucket,DB:db,TMDB_API_READ_ACCESS_TOKEN:'t',EPG_CHECKPOINT_DB_OPTIONAL:'standin'},{waitUntil(){}})));\nconst statuses=[];\nfor(const response of responses){statuses.push(response.status);await response.json();note();}\nclearInterval(timer);\nprocess.stdout.write(JSON.stringify({baseline,peak,statuses,written:rowStats.written,bucketWrites:bucket.writes.length})+'\\n');\n`);
  const out=spawnSync(process.execPath,[script,bucketFile,made.file],{encoding:'utf8',cwd:repo,maxBuffer:8<<20});
  assert.equal(out.status,0,out.stderr.slice(0,400));
  const line=out.stdout.trim().split('\n').pop();
  const measured=JSON.parse(line);
  assert.deepEqual(measured.statuses,[200,200,200]);
  assert.equal(measured.written,0);
  assert.equal(measured.bucketWrites,0);
  fs.rmSync(bucketFile,{force:true});fs.rmSync(script,{force:true});
  return {label,baseline:measured.baseline,peak:measured.peak};
 };
 const canonicalHeap=await heapProbe('canonical',canonicalMade);
 const legacyHeap=await heapProbe('legacy',legacyMade);
 console.log('AIR-946 cohort heap '+JSON.stringify({canonicalHeap,legacyHeap}));
});
// ===== cast=defer + cast=only: the two reads together are the whole answer, and the first one reads no credit =====
{
 const made=await arrange({typed:true,cohort:3,storedCast:true});
 made.db.sql("INSERT INTO person (id,role_id,contract_version,updated_at) VALUES ('person:pa','actor/pa',1,'"+PAST+"');INSERT INTO person_record (record_id,person_id,source,created_at,updated_at) VALUES ('person:pa','person:pa','tmdb','"+PAST+"','"+PAST+"');INSERT INTO person_record_alias (record_id,person_id,kind,value,source,type,observed_at) VALUES ('person:pa','person:pa','name','Actor Pa','tmdb','original','"+PAST+"');INSERT INTO film_person_credit_record (film_id,record_id,person_id,role,source,source_ordinal,observed_at) VALUES ('film:tmdb:1000','person:pa','person:pa','actor','tmdb',0,'"+PAST+"');");
 const split=async()=>{
  const whole=await call('/api/programme',made);
  let credits=0;const list=await call('/api/programme?cast=defer',made,{after:async text=>{if(/holder_revision/.test(text))credits++;}});
  const rest=await call('/api/programme?cast=only&ids='+whole.body.films.map(film=>film.id).join(','),made);
  assert.deepEqual([whole.status,list.status,rest.status],[200,200,200],JSON.stringify([whole.body,list.body,rest.body]).slice(0,300));
  assert.deepEqual([list.writes,rest.writes,made.bucket.writes],[[],[],[]]);
  return {whole:whole.body,list:list.body,rest:rest.body,credits};
 };
 // Legacy person mode keeps the stored cast: nothing is deferred and the list is the whole answer.
 let r=await split();
 assert.equal(r.list.castDeferred,undefined);assert.deepEqual(r.list.films,r.whole.films);
 made.db.sql("UPDATE canonical_person_authority SET mode='canonical',generation=1 WHERE id=1;");
 r=await split();
 assert.ok(r.whole.films.some(film=>film.actors?.some(person=>person.holder==='person:pa')),'the whole answer carries the canonical cast');
 assert.equal(r.list.castDeferred,true);assert.equal(r.credits,0,'the list reads no credit');assert.equal(r.list.people,undefined);
 assert.deepEqual(r.list.personReader,r.whole.personReader);assert.deepEqual(r.rest.personReader,r.whole.personReader);
 const byId=new Map(r.rest.films.map(({id,...cast})=>[id,cast]));
 assert.ok(r.list.films.every(film=>!('directors' in film)&&!('actors' in film)),'no stored cast in the list');
 assert.deepEqual(r.list.films.map(film=>({...film,...byId.get(film.id)})),r.whole.films,'list plus cast equals the whole answer');
 assert.equal((await call('/api/programme?cast=only',made)).status,400);
}
console.log('watchlist-routes: ok');
