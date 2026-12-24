// AIR-387 / AIR-649. `GET /api/catalog/film/<tmdbId>` is retired (ADR 0177 second amendment). What stays covered here: the bounded Discovery admission lookup
// (`readFilmAdmission`) and the HTML document `/film/<id>` against a D1-published generation. Local stand-ins only, nothing calls Cloudflare, TMDB or production.
import {catalogReaderScope} from './support/catalog-reader-scope.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {webcrypto,createHash} from 'node:crypto';
import * as Authority from '../src/discovery-authority.js';
import {d1Standin} from './d1-standin.mjs';
import {scoped,scopedImports,scopedReplacing} from '../scripts/bundle-scope.mjs';
import * as PublishedEpgModule from '../src/published-epg.js';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopyOf} from './schema-template.mjs';

// ---- 1. readFilmAdmission against a real schema (sqlite stand-in) ----
// ADR 0162: a ratings marker that is not d1/open is refused, so the full-chain fixtures serve the (empty) ratings domain from D1.
const RATINGS_D1="\nUPDATE ratings_domain_authority SET mode='d1', cutover='open' WHERE id=1;";
// The prediction domain likewise: a fixture that serves the R2 view index's forecasts (3g) stands for the uninstalled local domain, so its tables are dropped; the others serve it from D1.
const PREDICTION_D1="\nUPDATE prediction_domain_authority SET mode='d1' WHERE id=1;";
const PREDICTION_BARE="\n"+['prediction_domain_intent','prediction_run','prediction_lease','prediction_queue','prediction_lineage','prediction_pointer','prediction_fingerprint','prediction_profile','prediction_domain_cas','prediction_domain_authority'].map(name=>'DROP TABLE IF EXISTS '+name+';').join('\n');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-catalog-film-'));
let databases=0;const seen=[];
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=11).sort();
const migrated=()=>{
 const file=path.join(root,'film-'+(databases++)+'.sqlite');
 migratedCopyOf(file,chain);
 return d1Standin(file,{onQuery:async text=>{seen.push(text);}});
};
const open=db=>db.sql("UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1");
const lit=value=>"'"+String(value).replace(/'/g,"''")+"'";
const admit=(db,filmId,tmdb,{state='current',kind='movie',identity='tmdb:'+tmdb,film}={})=>{
 const payload=film||{id:filmId,tmdbId:String(tmdb),canonicalIdentity:identity,title:'Film '+filmId,original:'Original '+filmId,year:2020,genres:['Драма'],directors:[],actors:[],shows:[]};
 db.sql(`INSERT INTO discovery_admission (film_id, tmdb_id, media_kind, canonical_identity, generation, state, payload_json) VALUES (${lit(filmId)},${lit(tmdb)},${lit(kind)},${lit(identity)},1,${lit(state)},${lit(JSON.stringify(payload))})`);
};
const env=db=>({DB:db,BUCKET:{async get(){throw new Error('R2 must not be read by the admission lookup');}},discoveryLease:null});

{
 const db=migrated();
 // ADR 0162: a Discovery marker in mode r2 (the migration's value) is refused, not read as the R2 objects.
 await assert.rejects(()=>Authority.readFilmAdmission(env(db),'7'),error=>error.code==='discovery_unavailable');
 open(db);
 admit(db,'tmdb_7',7);admit(db,'tmdb_8',8,{state:'superseded'});admit(db,'tmdb_tv_9',9,{kind:'tv',identity:'tmdb_tv:9'});admit(db,'tmdb_10',10,{state:'pending'});
 const found=await Authority.readFilmAdmission(env(db),'7');
 assert.equal(found.handled,true);assert.deepEqual(found.records.map(r=>[r.filmId,r.state,r.canonicalIdentity,r.tmdbId]),[['tmdb_7','current','tmdb:7','7']]);
 assert.equal(found.records[0].film.title,'Film tmdb_7');
 assert.deepEqual((await Authority.readFilmAdmission(env(db),'8')).records.map(r=>r.state),['superseded'],'a superseded film is reported, not hidden');
 assert.deepEqual((await Authority.readFilmAdmission(env(db),'11')).records,[],'an unknown id has no record');
 assert.deepEqual((await Authority.readFilmAdmission(env(db),'9')).records,[],'a TV id of the same number is another namespace');
 // Only one indexed row is read: the one table read is filtered by media kind and TMDB id, never a scan of the catalog.
 seen.length=0;await Authority.readFilmAdmission(env(db),'7');
 const admissionReads=seen.filter(text=>/FROM discovery_admission/.test(text)&&!/FROM discovery_admission LIMIT 1/.test(text)&&!/state='pending' LIMIT 1/.test(text));
 assert.equal(admissionReads.length,1,'one catalog read');
 assert.match(admissionReads[0],/WHERE media_kind='movie' AND tmdb_id='7'/,'by identity');
 assert.ok(seen.every(text=>!/^\s*(INSERT|UPDATE|DELETE)/i.test(text)),'only reads');
 for(const bad of ['0','-1','1.5','007','abc','','1234567890123','7 OR 1=1'])await assert.rejects(()=>Authority.readFilmAdmission(env(db),bad),error=>error.code==='discovery_conflict','rejected: '+bad);
 // Fail closed: a held cutover (refused outright), a catalog load in progress.
 db.sql("UPDATE discovery_authority SET cutover='held' WHERE id=1");
 await assert.rejects(()=>Authority.readFilmAdmission(env(db),'7'),error=>error.code==='discovery_unavailable','a held cutover is refused (ADR 0162)');
 db.sql("UPDATE discovery_authority SET cutover='open' WHERE id=1");
 db.sql("UPDATE discovery_transfer SET state='loading' WHERE id=1");
 await assert.rejects(()=>Authority.readFilmAdmission(env(db),'7'),error=>error.code==='discovery_incomplete','a transfer that is not a ledger seal is not readable');
 db.sql("UPDATE discovery_transfer SET state='idle' WHERE id=1");
 assert.equal((await Authority.readFilmAdmission(env(db),'7')).records.length,1,'readable again');
 const outage={prepare(){throw new Error('d1 down');}};
 await assert.rejects(()=>Authority.readFilmAdmission({DB:outage},'7'),error=>error.code==='discovery_unavailable','an outage is unavailable, never absent');
 // The lookup writes nothing.
 assert.equal(db.calls.batches,0,'no batch');
}

// ---- 2. The per-TMDB route is retired: it answers nothing, reads no catalog or mirror and writes nothing ----
const G1='22222222-2222-4222-8222-222222222222',now=Date.now(),fetches=[];
const member=id=>({id,title:'T '+id,original:'T '+id,year:2001,runtime:100,genres:[],directors:[],actors:[],shows:[]});

// ---- 3. A D1-published generation: the HTML document writes nothing; membership is not its HTTP status ----
{
 const names=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).map(name=>name.slice(0,-4)).sort();
 const mkdb=name=>{
  const file=path.join(root,name+'.sqlite');const statementsSeen=[];
  const db=d1Standin(file,{onQuery:async text=>{statementsSeen.push(text);}});
  for(const migration of names)db.sql(fs.readFileSync('migrations/'+migration+'.sql','utf8'));
  return {db,statementsSeen};
 };
 // AIR-940: this harness loads worker.js without FilmDetailRoute, so every HTML `/film/<id>` fails closed as 200. Membership and memberTmdbOwners are not the HTTP decision.
 // Identity HTML status against a published generation is tests/film-detail-route.mjs. memberTmdbOwners stays for EPG.
 {
  const {db:docDb,statementsSeen:docSeen}=mkdb('published-doc');
  docDb.sql("UPDATE published_epg_authority SET mode='d1' WHERE id=1");
  // ADR 0162: Discovery is served from D1 only: the production state is d1/open with the Film admitted there (not the R2 shared object).
  open(docDb);admit(docDb,'tmdb_7',7);
  // ADR 0162: Film/Person is served from D1 only (as the `published` fixture above): without an open marker the catalog is unreadable and every absence would be an unknown, i.e. 200.
  docDb.sql("UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;");
  const docMem=new Map(),docBucket={async get(key){return docMem.has(key)?{etag:'e',json:async()=>structuredClone(docMem.get(key))}:null;},async put(key,value){docMem.set(key,JSON.parse(value));return {etag:'e'};},async list(){return {objects:[],truncated:false};},async head(key){return docMem.has(key)?{etag:'e'}:null;}};
  const member=id=>({id,title:'T '+id,original:'T '+id,year:2001,runtime:100,genres:[],directors:[],actors:[],shows:[]});
  const docPublished=await PublishedEpgModule.publishGeneration({DB:docDb,BUCKET:docBucket},{programmeRunId:G1,phase:'published',expectedProgrammeRunId:null,programme:{runId:G1,updatedAt:new Date(now).toISOString(),watchlistCount:1,films:[member('heat-1995'),member('tmdb_555'),{...member('alias-777'),tmdbId:'777',tmdbLink:{status:'resolved',link:{type:'movie',id:'777'}}},{...member('twin-a'),tmdbId:'888',tmdbLink:{status:'resolved',link:{type:'movie',id:'888'}}},{...member('twin-b'),tmdbId:'888',tmdbLink:{status:'resolved',link:{type:'movie',id:'888'}}},{...member('weak-889'),tmdbId:'889',tmdbLink:{status:'pending',link:{type:'movie',id:'889'}}}]},watchlist:{updatedAt:new Date(now).toISOString(),films:[member('only-watchlist'),member('tmdb_556')]}},{now});
  assert.equal(docPublished.pointed,true);
  const world=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,ASSETS:{'/':{type:'text/html',body:'<!doctype html><title>shell</title>'}},INITIAL_PERSONAL_RATINGS:{},
   fetch:async input=>{fetches.push(String(input instanceof Request?input.url:input));return new Response('unexpected',{status:599});}});
  vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),world);vm.runInContext(scoped('src/film-person-authority.js','FilmPersonAuthority'),world);vm.runInContext(catalogReaderScope(world),world);vm.runInContext(fs.readFileSync('src/domain/tmdb-tv-identity.js','utf8'),world);
  vm.runInContext(scoped('src/published-epg.js','PublishedEpg'),world);
  vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability'),world);
  for(const file of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/filter-presets.js','src/worker.js'])vm.runInContext(fs.readFileSync(file,'utf8').replace('export default','globalThis.worker='),world);
  world.DiscoveryAuthority=Authority;
  const doc=async(id,method='GET',env={DB:docDb,BUCKET:docBucket})=>{const r=await world.worker.fetch(new Request('https://iptv.vladimino.workers.dev/film/'+id,{method}),env,{waitUntil(){}});return {status:r.status,text:await r.text()};};
  for(const method of ['GET','HEAD']){
   for(const id of ['heat-1995','only-watchlist','tmdb_555','tmdb_556','tmdb_777','tmdb_888','tmdb_889','blablabla','tmdb_999']){
    assert.equal((await doc(id,method)).status,200,method+': '+id+' fails closed as 200 without FilmDetailRoute');
   }
  }
  // EPG still pins the snapshot and fences a stale generation. HTML status does not follow the owner map.
  {
   const PE=vm.runInContext('PublishedEpg',world),env={DB:docDb,BUCKET:docBucket};
   const linked=(id,t)=>({...member(id),tmdbId:t,tmdbLink:{status:'resolved',link:{type:'movie',id:t}}});
   const watch=films=>({updatedAt:new Date(now).toISOString(),films});
   assert.equal((await doc('tmdb_777')).status,200,'HTML status is not membership');
   const gen0=(await PE.currentGeneration(env)).generation;
   const saved=await PE.saveWatchlist(env,watch([member('only-watchlist'),member('tmdb_556'),linked('twin-777','777')]),{now});
   assert.ok(saved,'the watchlist is replaced in place');
   assert.ok((await PE.currentGeneration(env)).generation>gen0,'a replacement in the same run advances the generation');
   assert.equal((await doc('tmdb_777')).status,200,'two programme owners of one TMDB id are not an HTML 409');
   await PE.saveWatchlist(env,watch([member('only-watchlist'),member('tmdb_556'),linked('twin-7a','7'),linked('twin-7b','7')]),{now});
   assert.equal((await doc('tmdb_7')).status,200,'two owners and a catalog hit still fail closed as 200 here');
   await PE.saveWatchlist(env,watch([member('only-watchlist'),member('tmdb_556')]),{now});
   const live=await PE.currentGeneration(env);
   await assert.rejects(()=>PE.memberTmdbOwners(env,live.programmeRunId,live.generation-1),/published_epg_fence/,'a stale generation is fenced');
  }
  assert.ok((await doc('heat-1995')).text.includes('shell'),'the shell is still served on GET');
  {
   const {db:closedDb}=mkdb('published-doc-closed');
   closedDb.sql("UPDATE published_epg_authority SET mode='d1' WHERE id=1");
   open(closedDb);
   const closedMem=new Map(),closedBucket={async get(key){return closedMem.has(key)?{etag:'e',json:async()=>structuredClone(closedMem.get(key))}:null;},async put(key,value){closedMem.set(key,JSON.parse(value));return {etag:'e'};},async list(){return {objects:[],truncated:false};},async head(key){return closedMem.has(key)?{etag:'e'}:null;}};
   const closedPublished=await PublishedEpgModule.publishGeneration({DB:closedDb,BUCKET:closedBucket},{programmeRunId:G1,phase:'published',expectedProgrammeRunId:null,programme:{runId:G1,updatedAt:new Date(now).toISOString(),watchlistCount:0,films:[member('heat-1995')]},watchlist:{updatedAt:new Date(now).toISOString(),films:[]}},{now});
   assert.equal(closedPublished.pointed,true);
   const closedEnv={DB:closedDb,BUCKET:closedBucket};
   const mirrorGets=[],spy={...closedBucket,async get(key){mirrorGets.push(key);return closedBucket.get(key);}};
   const api=await world.worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/film/889'),{DB:closedDb,BUCKET:spy},{waitUntil(){}});
   assert.equal(api.status,404,'the retired route');assert.deepEqual(mirrorGets,[],'and no saved copy is read');
   assert.equal((await doc('tmdb_889','GET',closedEnv)).status,200,'an unreadable catalog is unknown: 200, not 404');
   assert.equal((await doc('tmdb_889','HEAD',closedEnv)).status,200,'HEAD too');
   assert.equal((await doc('blablabla','GET',closedEnv)).status,200,'without FilmDetailRoute a non-member also fails closed as 200');
  }
  assert.equal((await doc('blablabla','GET',{DB:{prepare(){throw new Error('d1 down');}},BUCKET:docBucket})).status,200,'an unreadable generation fails closed as 200');
  docSeen.length=0;assert.equal((await doc('tmdb_7')).status,200,'a catalog Film is 200');
  assert.equal(docSeen.filter(text=>/published_epg_document/.test(text)).length,0,'HTML status does not read the sealed documents');
  assert.equal(docSeen.filter(text=>/published_epg_member/.test(text)).length,0,'HTML status does not probe membership');
  assert.ok(docSeen.every(text=>/^\s*(SELECT|PRAGMA|WITH)\b/i.test(text)),'only reads reached D1');
 }
}

assert.deepEqual(fetches,[],'no provider request');
fs.rmSync(root,{recursive:true,force:true});
console.log('Catalog film: the bounded admission lookup, the retired per-TMDB route and the read-only film document');
