// AIR-879 (ADR 0243 decisions 5, 7, 8 and 10, slice S6): the DARK canonical Film detail route contract — one pure segment
// classification over the existing typed grammar, the ADR status tables for the HTML document and its API twin, and the
// verdict/display shape over the existing typed identity read and canonical title responsibility. Synthetic fixtures only, on
// the sqlite3-CLI D1 stand-in over the full migration chain; the module is not wired to any route (the inert block at the end
// proves it), so nothing here touches the Worker or production.
import assert from 'node:assert/strict';
import crypto,{webcrypto} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {scoped} from '../scripts/bundle-scope.mjs';
import {catalogReaderScope} from './support/catalog-reader-scope.mjs';
import * as PublishedEpgModule from '../src/published-epg.js';
import * as Authority from '../src/discovery-authority.js';
import {
 FILM_DETAIL_ROUTE_CONTRACT,FILM_DETAIL_API_STATUS,FILM_DETAIL_HTML_STATUS,
 parseFilmDetailSegment,filmDetailPathSegment,canonicalFilmPermalink,filmPageInputs,filmPageVerdict,filmDetailVerdict,
} from '../src/film-detail-route.js';
import * as CanonicalReadModel from '../src/canonical-read-model.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-film-detail-route-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1";
const schema=path.join(root,'schema.sqlite');
sqlite(schema,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(schema,OPEN);
let n=0;
function database(){const file=path.join(root,'f-'+(n++)+'.sqlite');fs.copyFileSync(schema,file);return file;}
const AT='2026-11-25T10:00:00.000Z';
const q=value=>"'"+String(value).replace(/'/g,"''")+"'";
function film(file,id,claims=[]){
 sqlite(file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)});`
  +claims.map(([scheme,value,trusted=1,conflicting=0])=>`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},${q(scheme)},${q(value)},${trusted},${conflicting});`).join(''));
}
const redirect=(file,from,to)=>sqlite(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(from)},${q(to)},${q(AT)})`);
const CONFIRM=q(JSON.stringify({by:'owner',at:AT,source:'synthetic'}));
let request=0;
const retire=(file,filmId,movie,tv,lid)=>sqlite(file,`INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('r${request++}',${q(filmId)},'retire',${q(lid)},${q(movie)},${q(tv)},'{}',${CONFIRM},'owner_request','{}',${q(AT)})`);
const noR2=new Proxy({},{get(){throw new Error('object storage must not be touched');}});
const env=file=>({DB:d1Standin(file),R2:noR2});
const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
globalThis.fetch=()=>{throw new Error('network must not be touched');};
const verdict=(file,segment,deps)=>filmDetailVerdict(env(file),segment,deps);
const resolvedDisplay=async ids=>({titles:new Map(ids.map(id=>[id,{value:'Жара',tier:'tmdb',source:'tmdb'}]))});

// ---- pure segment classification: every legacy spelling, one grammar, no inference -------------------------------------------
{
 const accepted=[
  ['tmdb_603',{input:'tmdb_603',scheme:'tmdb_movie',value:'603'}],
  ['tmdb_999999999999',{input:'tmdb_999999999999',scheme:'tmdb_movie',value:'999999999999'}],
  ['tmdb_tv:123',{input:'tmdb_tv:123',scheme:'tmdb_tv',value:'123'}],
  ['tmdb_tv%3A123',{input:'tmdb_tv:123',scheme:'tmdb_tv',value:'123'}],
  ['tmdb_tv%3a123',{input:'tmdb_tv:123',scheme:'tmdb_tv',value:'123'}],
  ['abcD-1_2',{input:'abcD-1_2',scheme:'letterboxd_lid',value:'abcD-1_2'}],
  ['the-matrix',{input:'the-matrix',scheme:'letterboxd_lid',value:'the-matrix'}],
  ['film:tmdb:603',{input:'film:tmdb:603',scheme:'film',value:'film:tmdb:603'}],
  ['film%3Atmdb%3A603',{input:'film:tmdb:603',scheme:'film',value:'film:tmdb:603'}],
  ['film%3atmdb%3a603',{input:'film:tmdb:603',scheme:'film',value:'film:tmdb:603'}],
  ['tmdb%5F603',{input:'tmdb_603',scheme:'tmdb_movie',value:'603'}],
  ['film:'+'x'.repeat(200),{input:'film:'+'x'.repeat(200),scheme:'film',value:'film:'+'x'.repeat(200)}],
 ];
 for(const [segment,expected] of accepted)assert.deepEqual(parseFilmDetailSegment(segment),expected,segment);
 for(const bad of ['',null,undefined,12,{},'tmdb_0','tmdb_01','tmdb_','tmdb_x','tmdb:603','tmdb_tv_12','tmdb_tv:0','tmdb_tv:','tmdb_tv:12a','film:','film:a b','film:'+'x'.repeat(201),'a'.repeat(81),'a/b','film:a/b','Some Title','%zz','%','%2520','%2574mdb_603','tmdb_603/extra','..','.'])
  assert.equal(parseFilmDetailSegment(bad),null,String(bad));
 // A percent-encoded slash decodes once, inside the segment, to the film grammar's value; it is never a second path segment.
 assert.deepEqual(parseFilmDetailSegment('film%3Aa%2Fb'),{input:'film:a/b',scheme:'film',value:'film:a/b'});
 // The pathname segment extraction reads the pathname only and refuses anything that is not exactly one film segment.
 assert.equal(filmDetailPathSegment('/film/tmdb_603'),'tmdb_603');
 assert.equal(filmDetailPathSegment('/film/film%3Atmdb%3A603'),'film%3Atmdb%3A603');
 for(const bad of ['/film/','/film','/film/a/b','/other/tmdb_603','film/tmdb_603',null,12])assert.equal(filmDetailPathSegment(bad),null,String(bad));
 // The canonical permalink: one encoded segment that parses back to the same typed id; non-film ids have none here.
 assert.equal(canonicalFilmPermalink('film:tmdb:603'),'/film/tmdb:603');
 assert.deepEqual(filmPageInputs(filmDetailPathSegment(canonicalFilmPermalink('film:tmdb:603'))),['film:tmdb:603','tmdb:603'].filter(value=>value.startsWith('film:')));
 // A page address: the bare segment is the film.id first, then its older meaning; `tmdb_<n>` stays the external alias.
 assert.deepEqual(filmPageInputs('10oS'),['film:10oS','10oS']);
 assert.deepEqual(filmPageInputs('tmdb_tv:88'),['film:tmdb_tv:88','tmdb_tv:88']);
 assert.deepEqual(filmPageInputs('tmdb_603'),['tmdb_603']);
 assert.deepEqual(filmPageInputs('film%3Atmdb%3A603'),['film:tmdb:603']);
 for(const bad of ['','tmdb_0','a/b','%',null])assert.deepEqual(filmPageInputs(bad),[],String(bad));
 for(const bad of ['tmdb_603','heat1995','tmdb_tv:88','film:','film:a b','',null,12])assert.equal(canonicalFilmPermalink(bad),null,String(bad));
}

// ---- the ADR decision 5 status tables, pinned whole ---------------------------------------------------------------------------
{
 assert.deepEqual(FILM_DETAIL_API_STATUS,{found:200,redirected:200,absent:404,retired:410,conflict:409,unverified:409,cycle:409,invalid:400,unavailable:503});
 assert.deepEqual(FILM_DETAIL_HTML_STATUS,{found:200,redirected:200,absent:404,retired:410,conflict:409,unverified:409,cycle:409,invalid:404,unavailable:200});
 assert.ok(Object.isFrozen(FILM_DETAIL_API_STATUS)&&Object.isFrozen(FILM_DETAIL_HTML_STATUS),'the tables are constants');
 assert.equal(FILM_DETAIL_ROUTE_CONTRACT,'film-detail/1');
}

// ---- same Film, every spelling: one verdict filmId, one canonical permalink ---------------------------------------------------
{
 const file=database();
 film(file,'film:tmdb:603',[['tmdb','603'],['letterboxd','heat1995']]);
 film(file,'film:old:603');
 redirect(file,'film:old:603','film:tmdb:603');
 film(file,'film:tv:88',[['tmdb_tv','88'],['letterboxd','tv88']]);
 const permalink='/film/tmdb:603';
 for(const segment of ['tmdb_603','heat1995','film:tmdb:603','film%3Atmdb%3A603','tmdb%5F603']){
  const r=await verdict(file,segment,{displayTitles:resolvedDisplay});
  assert.equal(r.contract,'film-detail/1',segment);
  assert.deepEqual([r.verdict,r.filmId,r.redirectedFrom,r.permalink,r.apiStatus,r.htmlStatus,r.reason],
   ['found','film:tmdb:603',[],permalink,200,200,null],segment);
  assert.deepEqual(r.display,{state:'resolved',title:{value:'Жара',tier:'tmdb',source:'tmdb'}},segment);
  assert.ok(!('location' in r)&&!('redirectTo' in r),segment+': the verdict instructs no redirect');
 }
 for(const segment of ['film:old:603','film%3Aold%3A603']){
  const r=await verdict(file,segment,{displayTitles:resolvedDisplay});
  assert.deepEqual([r.verdict,r.filmId,r.redirectedFrom,r.permalink],['redirected','film:tmdb:603',['film:old:603'],permalink],segment);
 }
 for(const segment of ['tmdb_tv:88','tmdb_tv%3A88','tv88']){
  const r=await verdict(file,segment,{displayTitles:resolvedDisplay});
  assert.deepEqual([r.verdict,r.filmId,r.permalink],['found','film:tv:88','/film/tv:88'],segment);
 }
 // The real default title read answers for the same Film (no localization source seeded: a typed title_missing, no title invented).
 const real=await verdict(file,'tmdb_603');
 assert.equal(real.verdict,'found');
 assert.deepEqual(real.display,{state:'title_missing',title:null},'the default display read invents no title');
}

// ---- verdicts and statuses through the real identity read ---------------------------------------------------------------------
{
 const file=database();
 film(file,'film:tmdb:50',[['tmdb','50']]);
 film(file,'film:other:50',[['tmdb','50',0]]);
 film(file,'film:tmdb:51',[['tmdb','51'],['letterboxd','lid51',0]]);
 film(file,'film:tmdb:52',[['tmdb','52'],['letterboxd_slug','example-film',0]]);
 film(file,'film:tmdb:70',[['tmdb','70'],['letterboxd','l70']]);
 retire(file,'film:tmdb:70','70','7070','l70');
 // A pending Discovery observation is not a Film: no canonical row, no claim, no permalink.
 sqlite(file,"INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,generation,state,payload_json) VALUES ('disc:777','777','movie','tmdb:777',1,'pending','{}')");
 const keys=r=>Object.keys(r).sort();
 const absent=await verdict(file,'tmdb_999999');
 assert.deepEqual([absent.verdict,absent.reason,absent.apiStatus,absent.htmlStatus,absent.requested],['absent',null,404,404,{scheme:'tmdb_movie',value:'999999'}]);
 assert.deepEqual(keys(absent),['apiStatus','contract','htmlStatus','reason','requested','verdict'],'an absent verdict carries no film, permalink or display');
 assert.deepEqual([ (await verdict(file,'tmdb_777')).verdict,(await verdict(file,'film:tmdb:777')).verdict],['absent','absent'],'a pending observation is never a permalink');
 const retired=await verdict(file,'tmdb_70');
 assert.deepEqual([retired.verdict,retired.reason,retired.apiStatus,retired.htmlStatus],['retired','tmdb_retired',410,410]);
 const conflict=await verdict(file,'tmdb_50');
 assert.deepEqual([conflict.verdict,conflict.reason,conflict.apiStatus,conflict.htmlStatus],['conflict','competing_owner',409,409]);
 assert.ok(!JSON.stringify(conflict).includes('film:other:50')&&!('filmId' in conflict)&&!('permalink' in conflict)&&!('claims' in conflict),'a conflict exposes its reason code and no competing ids');
 const unverified=await verdict(file,'lid51');
 assert.deepEqual([unverified.verdict,unverified.reason,unverified.apiStatus,unverified.htmlStatus],['unverified','untrusted_only',409,409]);
 const slug=await verdict(file,'example-film');
 assert.deepEqual([slug.verdict,slug.apiStatus,slug.htmlStatus],['absent',404,404],'a slug value is looked up as a bare id only, never through the slug claim');
 // Invalid is decided before any read: the identity read is never called.
 let called=false;
 const invalid=await filmDetailVerdict(env(file),'tmdb_0',{identity:async()=>{called=true;throw new Error('must not run');}});
 assert.deepEqual([invalid.verdict,invalid.reason,invalid.apiStatus,invalid.htmlStatus,invalid.requested],['invalid','not_a_typed_id',400,404,null]);
 assert.equal(called,false,'a malformed spelling is refused before any read');
 // A held authority is API 503 and an HTML 200 shell, through the real resolver.
 const held=database();
 film(held,'film:tmdb:603',[['tmdb','603']]);
 sqlite(held,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");
 const unavailable=await verdict(held,'tmdb_603');
 assert.deepEqual([unavailable.verdict,unavailable.reason,unavailable.apiStatus,unavailable.htmlStatus],['unavailable','film_person_held',503,200]);
 // A broken injected identity read is refused as unavailable, never passed through.
 const broken=await filmDetailVerdict(env(file),'tmdb_50',{identity:async()=>({verdict:'surprise'})});
 assert.deepEqual([broken.verdict,broken.apiStatus,broken.htmlStatus],['unavailable',503,200]);
}

// ---- redirect depth and cycle, typed ----------------------------------------------------------------------------
{
 const deep=database();
 for(let i=0;i<=8;i++)film(deep,'film:c'+i);
 for(let i=0;i<8;i++)redirect(deep,'film:c'+i,'film:c'+(i+1));
 const eight=await verdict(deep,'film:c0',{displayTitles:resolvedDisplay});
 assert.deepEqual([eight.verdict,eight.filmId,eight.redirectedFrom.length,eight.permalink],['redirected','film:c8',8,'/film/c8']);
 const nine=database();
 for(let i=0;i<=9;i++)film(nine,'film:d'+i);
 for(let i=0;i<9;i++)redirect(nine,'film:d'+i,'film:d'+(i+1));
 const beyond=await verdict(nine,'film:d0');
 assert.deepEqual([beyond.verdict,beyond.reason,beyond.apiStatus,beyond.htmlStatus],['cycle','identity_fanout',409,409]);
 const cyclic=database();
 film(cyclic,'film:x');film(cyclic,'film:y');
 redirect(cyclic,'film:x','film:y');redirect(cyclic,'film:y','film:x');
 const cycle=await verdict(cyclic,'film:x');
 assert.deepEqual([cycle.verdict,cycle.reason,cycle.apiStatus,cycle.htmlStatus],['cycle','redirect_cycle',409,409]);
 assert.ok(!('filmId' in cycle),'a cycle names no survivor');
}

// ---- display contract: resolved, conflict (no chosen tier), missing, unavailable -----------------------------------
{
 const file=database();
 film(file,'film:tmdb:603',[['tmdb','603']]);
 const withDisplay=displayTitles=>verdict(file,'tmdb_603',{displayTitles});
 const conflict=await withDisplay(async()=>({titles:new Map([['film:tmdb:603',{value:null,tier:'owner_conflict',ownerConflict:[{value:'Жара'},{value:'Heat'}]}]])}));
 assert.deepEqual(conflict.display,{state:'title_conflict',title:null,conflict:{candidates:[{value:'Жара'},{value:'Heat'}]}});
 assert.ok(!('fallback' in conflict.display),'a conflict never falls back to a lower tier');
 const missing=await withDisplay(async()=>({titles:new Map([['film:tmdb:603',{value:null,tier:'none'}]])}));
 assert.deepEqual(missing.display,{state:'title_missing',title:null});
 const absent=await withDisplay(async()=>({titles:new Map()}));
 assert.deepEqual(absent.display,{state:'title_missing',title:null},'no entry is title_missing, never an invented title');
 const heldError=new Error('held');heldError.code='film_person_held';
 const failed=await withDisplay(async()=>{throw heldError;});
 assert.deepEqual(failed.display,{state:'unavailable',title:null,reason:'film_person_held'});
 assert.equal(failed.verdict,'found','a title failure leaves the identity verdict intact');
 const generic=await withDisplay(async()=>{throw new Error('boom');});
 assert.deepEqual(generic.display,{state:'unavailable',title:null,reason:'title_unavailable'},'an uncoded failure names no foreign code');
}

// ---- return flow: the verdict layer reads the pathname segment only and never rewrites the request ------------------
{
 const file=database();
 film(file,'film:tmdb:603',[['tmdb','603']]);
 const home='/?q=heat&sort=title';
 for(const segment of ['tmdb_603','film%3Atmdb%3A603','film:tmdb:603']){
  const url=new URL('https://iptv.local/film/'+segment+'?return='+encodeURIComponent(home));
  assert.equal(filmDetailPathSegment(url.pathname),segment,segment);
  const r=await verdict(file,filmDetailPathSegment(url.pathname),{displayTitles:resolvedDisplay});
  assert.equal(r.filmId,'film:tmdb:603',segment);
  assert.equal(url.searchParams.get('return'),home,segment+': the return target survives untouched');
  assert.equal(url.pathname,'/film/'+segment,segment+': legacy spellings are answered as addressed, not redirected');
 }
}

// ---- page addresses: a canonical id wins over a Letterboxd id of the same spelling; a replaced TMDB number keeps the Film's id ------
{
 const file=database();
 film(file,'film:same',[['tmdb','1001']]);
 film(file,'film:other',[['letterboxd','same']]);
 film(file,'film:x2',[['letterboxd','onlylid']]);
 film(file,'film:tmdb:500',[['tmdb','777']]);
 film(file,'film:gone',[]);redirect(file,'film:gone','film:same');
 const page=segment=>filmPageVerdict({DB:d1Standin(file)},segment);
 const of=async segment=>{const r=await page(segment);return [r.verdict,r.filmId??null,r.permalink??null];};
 assert.deepEqual(await of('same'),['found','film:same','/film/same'],'canonical id first');
 assert.deepEqual(await of('onlylid'),['found','film:x2','/film/x2'],'then the Letterboxd id');
 assert.deepEqual(await of('gone'),['redirected','film:same','/film/same'],'a merged id follows film_redirect');
 assert.deepEqual(await of('tmdb:500'),['found','film:tmdb:500','/film/tmdb:500'],'the id of a Film whose TMDB number was replaced');
 assert.deepEqual(await of('tmdb_777'),['found','film:tmdb:500','/film/tmdb:500'],'the external alias of the new number');
 assert.equal((await page('tmdb_500')).verdict,'absent','the replaced number is not the Film');
 assert.equal((await page('nothing')).verdict,'absent');
}

// ---- read only: the database file is byte-identical after every verdict kind ---------------------------------------
{
 const file=database();
 film(file,'film:tmdb:603',[['tmdb','603'],['letterboxd','heat1995']]);
 const before=sha(file);
 for(const segment of ['tmdb_603','film:tmdb:603','tmdb_999999','tmdb_0','heat1995'])await verdict(file,segment,{displayTitles:resolvedDisplay});
 assert.equal(sha(file),before,'no verdict writes');
}

// ---- the shared display read itself, not a stub: a seeded owner title and a seeded owner
//      conflict answer the same under the legacy and the canonical spelling (review round) ----
{
 const file=database();
 sqlite(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
 film(file,'film:tmdb:603',[['tmdb','603'],['letterboxd','heat1995']]);
 film(file,'film:tmdb:604',[['tmdb','604']]);
 const ownerEntry=(key,link,value)=>{
  const payload=JSON.stringify({localization:{status:'reviewed',value,provenance:{authority:'owner'},updatedAt:AT}});
  sqlite(file,`INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film',${q(key)},${q(payload)},${q(link)},'verified',1)`);
 };
 ownerEntry('k603','film:tmdb:603','Жара владельца');
 ownerEntry('ka','film:tmdb:604','Название А');
 ownerEntry('kb','film:tmdb:604','Название Б');
 for(const segment of ['tmdb_603','heat1995','film:tmdb:603','film%3Atmdb%3A603']){
  const r=await verdict(file,segment); // no injected displayTitles: the real shared read answers
  assert.equal(r.verdict,'found',segment);
  assert.deepEqual([r.display.state,r.display.title?.value,r.display.title?.tier],['resolved','Жара владельца','owner'],segment+' (real display read)');
 }
 for(const segment of ['tmdb_604','film%3Atmdb%3A604']){
  const r=await verdict(file,segment);
  assert.equal(r.verdict,'found',segment);
  assert.equal(r.display.state,'title_conflict',segment+' (real display read)');
  assert.deepEqual(r.display.conflict.candidates.map(c=>c.value).sort(),['Название А','Название Б'],segment);
  assert.equal(r.display.title,null,segment+': a real owner conflict elects no title and falls back to nothing');
 }
}

// ---- AIR-940 (S10): live HTML `/film/<id>` status is the identity verdict's htmlStatus once FilmDetailRoute
//      is scoped. Without it the Worker fails closed as HTML 200 (absence is not proven). Membership of a
//      published generation is not the HTTP decision. Bases: ADR 0243 decision 5. ----
{
 const G='22222222-2222-4222-8222-222222222222';
 const mem=new Map();
 const memBucket={async get(key){return mem.has(key)?{etag:'e',json:async()=>structuredClone(mem.get(key))}:null;},async put(key,value){mem.set(key,JSON.parse(value));return {etag:'e'};},async list(){return {objects:[],truncated:false};}};
 const file=database();
 sqlite(file,"UPDATE published_epg_authority SET mode='d1' WHERE id=1;UPDATE discovery_authority SET mode='d1',cutover='open' WHERE id=1");
 // Canonical side (the new verdict reads these tables).
 film(file,'film:tmdb:603',[['tmdb','603'],['letterboxd','heat-1995']]);
 film(file,'film:tmdb:556',[['tmdb','556']]);
 film(file,'film:tmdb:777',[['tmdb','777']]);
 film(file,'film:tmdb:888',[['tmdb','888']]);
 film(file,'film:tmdb:7',[['tmdb','7']]);
 film(file,'film:tmdb:8',[['tmdb','8'],['letterboxd','l8']]);retire(file,'film:tmdb:8','8','808','l8');
 film(file,'film:tmdb:11',[['tmdb','11']]);film(file,'film:tmdb:11b',[['tmdb','11',0]]);
 film(file,'film:tmdb:301',[['letterboxd','directlid']]);
 film(file,'film:tmdbtv:88',[['tmdb_tv','88']]);
 film(file,'film:lid:12345678',[['letterboxd','12345678']]);
 film(file,'film:tmdb:12345678',[['tmdb','12345678']]);
 sqlite(file,"UPDATE film SET original_title='Numeric Letterboxd' WHERE id='film:lid:12345678'");
 sqlite(file,"INSERT INTO film_metadata (film_id,schema_version,year,runtime,genres_json,payload_json,updated_at,poster,synopsis) VALUES ('film:lid:12345678',1,1999,100,'[]','{}','2026-01-01T00:00:00Z','/numeric.jpg','Numeric synopsis.')");
 // Document side (the live route reads these): Discovery admissions, one payload disagreeing with its row.
 const admitRow=(filmId,tmdb,state,payloadIdentity)=>{
  const payload={id:filmId,tmdbId:String(tmdb),canonicalIdentity:payloadIdentity||'tmdb:'+tmdb,title:'Film '+filmId,original:'Original '+filmId,year:2020,genres:[],directors:[],actors:[],shows:[]};
  sqlite(file,`INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,generation,state,payload_json) VALUES (${q(filmId)},${q(tmdb)},'movie',${q('tmdb:'+tmdb)},1,${q(state)},${q(JSON.stringify(payload))})`);
 };
 admitRow('tmdb_7',7,'current');
 admitRow('tmdb_8',8,'superseded');
 admitRow('tmdb_11',11,'current','tmdb:999');
 const member=id=>({id,title:'T '+id,original:'T '+id,year:2001,runtime:100,genres:[],directors:[],actors:[],shows:[]});
 const linked=(id,t,trusted=true)=>({...member(id),tmdbId:t,tmdbLink:{status:trusted?'resolved':'pending',link:{type:'movie',id:t}}});
 const now=Date.now();
 const worldDb=d1Standin(file);
 const published=await PublishedEpgModule.publishGeneration({DB:worldDb,BUCKET:memBucket},{programmeRunId:G,phase:'published',expectedProgrammeRunId:null,programme:{runId:G,updatedAt:new Date(now).toISOString(),watchlistCount:1,films:[member('heat-1995'),member('tmdb_555'),linked('alias-777','777'),linked('twin-a','888'),linked('twin-b','888'),linked('weak-889','889',false)]},watchlist:{updatedAt:new Date(now).toISOString(),films:[member('only-watchlist'),member('tmdb_556')]}},{now});
 assert.equal(published.pointed,true,'the parity fixture is a real D1-published generation');
 const world=vm.createContext({Response,Request,Headers,URL,URLSearchParams,AbortSignal,Date,Intl,Map,Set,JSON,TextEncoder,TextDecoder,Uint8Array,crypto:webcrypto,console,setTimeout,ASSETS:{'/':{type:'text/html',body:'<!doctype html><title>shell</title>'}},INITIAL_PERSONAL_RATINGS:{},
  fetch:async()=>new Response('unexpected',{status:599})});
 vm.runInContext(fs.readFileSync('src/domain/film-person.js','utf8'),world);
 vm.runInContext(scoped('src/film-person-authority.js','FilmPersonAuthority'),world);
 vm.runInContext(catalogReaderScope(world),world);
 vm.runInContext(fs.readFileSync('src/domain/tmdb-tv-identity.js','utf8'),world);
 vm.runInContext(scoped('src/published-epg.js','PublishedEpg'),world);
 vm.runInContext(scoped('src/domain/film-availability.js','FilmAvailability')+'\n'+scoped('src/domain/film-search.js','FilmSearch'),world);
 const canonicalReads={readFilms:(env,ids)=>CanonicalReadModel.readFilms(env,ids)};
 world.CanonicalReadModel=canonicalReads;
 for(const f of ['src/domain/profile-impact.js','src/domain/prediction-compatibility.js','src/domain/fingerprint-compatibility.js','src/sources.js','src/discovery.js','src/domain/prediction-confidence.js','src/enrichment.js','src/letterboxd-diary.js','src/filter-presets.js','src/worker.js'])vm.runInContext(fs.readFileSync(f,'utf8').replace('export default','globalThis.worker='),world);
 world.DiscoveryAuthority=Authority;
 const oldDoc=async(id,envW={DB:worldDb,BUCKET:memBucket})=>{const r=await world.worker.fetch(new Request('https://iptv.vladimino.workers.dev/film/'+id),envW,{waitUntil(){}});return r.status;};
 // A second database whose Film/Person marker was never opened (the closed-port catalog fault of AIR-531).
 const closedFile=path.join(root,'closed.sqlite');
 sqlite(closedFile,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
 sqlite(closedFile,"UPDATE published_epg_authority SET mode='d1' WHERE id=1;UPDATE discovery_authority SET mode='d1',cutover='open' WHERE id=1");
 const closedDb=d1Standin(closedFile),closedMem=new Map();
 const closedBucket={async get(key){return closedMem.has(key)?{etag:'e',json:async()=>structuredClone(closedMem.get(key))}:null;},async put(key,value){closedMem.set(key,JSON.parse(value));return {etag:'e'};},async list(){return {objects:[],truncated:false};}};
 const closedPublished=await PublishedEpgModule.publishGeneration({DB:closedDb,BUCKET:closedBucket},{programmeRunId:G,phase:'published',expectedProgrammeRunId:null,programme:{runId:G,updatedAt:new Date(now).toISOString(),watchlistCount:0,films:[member('heat-1995')]},watchlist:{updatedAt:new Date(now).toISOString(),films:[]}},{now});
 assert.equal(closedPublished.pointed,true);
 for(const id of ['heat-1995','tmdb_888','tmdb_8','tmdb_999','directlid','tmdb_0','blablabla']){
  assert.equal(await oldDoc(id),200,'fail-closed HTML 200 without FilmDetailRoute: '+id);
 }
 world.FilmDetailRoute={parseFilmDetailSegment,filmDetailVerdict,filmPageVerdict};
 // ADR 0243 decision 5: a found Film's other spellings answer 302 to its canonical permalink (query preserved, GET and HEAD); the status is the one of the permalink.
 const liveDoc=async(id,envW={DB:worldDb,BUCKET:memBucket})=>{
  const get=(url,method='GET')=>world.worker.fetch(new Request(url,{method}),envW,{waitUntil(){}});
  const url='https://iptv.vladimino.workers.dev/film/'+id+'?return=%2Ffilms%3Fq%3Da';
  const r=await get(url);
  if(r.status!==302)return r.status;
  const location=r.headers.get('Location');
  assert.match(location,/^\/film\/(?!film|tmdb_\d)[^?]+\?return=%2Ffilms%3Fq%3Da$/,id+': redirect keeps the query');
  const head=await get(url,'HEAD');
  assert.deepEqual([head.status,head.headers.get('Location')],[302,location],id+': HEAD redirects the same way');
  redirected.add(id);
  const final=await get('https://iptv.vladimino.workers.dev'+location);
  return final.status;
 };
 const redirected=new Set();
 const rows=[];
 const check=async(name,oldId,segment,oldEnv,newFile)=>{
  const live=await liveDoc(oldId,oldEnv);
  const r=await verdict(newFile,segment);
  assert.equal(live,r.htmlStatus,name+': live HTML status is the identity verdict');
  rows.push({name,live,verdict:r.verdict,html:r.htmlStatus});
  return r;
 };
 await check('member-lid','heat-1995','heat-1995',undefined,file);
 await check('member-watchlist-tmdb','tmdb_556','tmdb_556',undefined,file);
 await check('member-no-canonical','tmdb_555','tmdb_555',undefined,file);
 await check('single-owner','tmdb_777','tmdb_777',undefined,file);
 await check('multiple-owners','tmdb_888','tmdb_888',undefined,file);
 await check('weak-link','tmdb_889','tmdb_889',undefined,file);
 await check('catalog-found','tmdb_7','tmdb_7',undefined,file);
 await check('catalog-retired','tmdb_8','tmdb_8',undefined,file);
 await check('catalog-conflict','tmdb_11','tmdb_11',undefined,file);
 await check('catalog-absent','tmdb_999','tmdb_999',undefined,file);
 await check('nonmember-lid','directlid','directlid',undefined,file);
 await check('malformed-tmdb','tmdb_0','tmdb_0',undefined,file);
 await check('canonical-film-spelling','film%3Atmdb%3A603','film%3Atmdb%3A603',undefined,file);
 await check('canonical-tv-spelling','tmdb_tv:88','tmdb_tv:88',undefined,file);
 const closedEnv={DB:closedDb,BUCKET:closedBucket};
 await check('closed-catalog','tmdb_889','tmdb_889',closedEnv,closedFile);
 await check('closed-nonmember-lid','blablabla','blablabla',closedEnv,closedFile);
 const downEnv={DB:{prepare(){throw new Error('d1 down');}},BUCKET:memBucket};
 assert.equal(await liveDoc('blablabla',downEnv),200,'an unreadable generation is unknown, never absence');
 const down=await filmDetailVerdict(downEnv,'blablabla');
 assert.deepEqual([down.verdict,down.htmlStatus,down.apiStatus],['unavailable',200,503],'an unreadable authority is the typed unavailable');
 rows.push({name:'generation-down',live:200,verdict:down.verdict,html:down.htmlStatus});
 assert.deepEqual(rows,[
  {name:'member-lid',live:200,verdict:'found',html:200},
  {name:'member-watchlist-tmdb',live:200,verdict:'found',html:200},
  {name:'member-no-canonical',live:404,verdict:'absent',html:404},
  {name:'single-owner',live:200,verdict:'found',html:200},
  {name:'multiple-owners',live:200,verdict:'found',html:200},
  {name:'weak-link',live:404,verdict:'absent',html:404},
  {name:'catalog-found',live:200,verdict:'found',html:200},
  {name:'catalog-retired',live:410,verdict:'retired',html:410},
  {name:'catalog-conflict',live:409,verdict:'conflict',html:409},
  {name:'catalog-absent',live:404,verdict:'absent',html:404},
  {name:'nonmember-lid',live:200,verdict:'found',html:200},
  {name:'malformed-tmdb',live:404,verdict:'invalid',html:404},
  {name:'canonical-film-spelling',live:200,verdict:'found',html:200},
  {name:'canonical-tv-spelling',live:200,verdict:'found',html:200},
  {name:'closed-catalog',live:200,verdict:'unavailable',html:200},
  {name:'closed-nonmember-lid',live:200,verdict:'unavailable',html:200},
  {name:'generation-down',live:200,verdict:'unavailable',html:200},
 ],'live HTML status equals the identity verdict htmlStatus on one database');
 assert.equal(rows.filter(r=>r.live!==r.html).length,0,'no live/verdict HTML divergence remains');
 assert.deepEqual([...redirected].sort(),['directlid','film%3Atmdb%3A603','heat-1995','tmdb_556','tmdb_7','tmdb_777','tmdb_888','tmdb_tv:88'].filter(id=>redirected.has(id)).sort(),'only legacy spellings redirect');
 for(const id of ['heat-1995','tmdb_7','tmdb_tv:88'])assert.ok(redirected.has(id),'redirected: '+id);
 assert.ok(redirected.has('film%3Atmdb%3A603'),'the older encoded film: form redirects too');
assert.equal(redirected.has('tmdb:603'),false,'the canonical address is served, not redirected');
 const wired=async id=>{const get=url=>world.worker.fetch(new Request(url),{DB:worldDb,BUCKET:memBucket},{waitUntil(){}});const r=await get('https://iptv.vladimino.workers.dev/film/'+id);return (r.status===302?await get('https://iptv.vladimino.workers.dev'+r.headers.get('Location')):r).status;};
 assert.equal(await wired('tmdb_888'),200,'two programme owners of one TMDB id are not an HTTP 409');
 assert.equal(await wired('directlid'),200,'a non-member lid of an admitted Film is 200');
 assert.equal(await wired('film%3Atmdb%3A603'),200,'the percent-encoded film: spelling reaches the shell');
 assert.equal(await wired('tmdb_555'),404,'a member with no canonical Film is the typed absence');
 assert.equal(await wired('tmdb_tv:88'),200,'the canonical TV spelling is the typed document');
 const closedDoc=await world.worker.fetch(new Request('https://iptv.vladimino.workers.dev/film/blablabla'),{DB:closedDb,BUCKET:closedBucket},{waitUntil(){}});
 assert.equal(closedDoc.status,200,'a closed authority stays the unavailable shell');
 const bumped=await filmDetailVerdict({DB:worldDb,BUCKET:memBucket},'directlid',{sections:async env=>{await env.DB.prepare("INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:tmdb:301','letterboxd','other-lid',1,0)").run();return {metadata:{state:'resolved',year:1},credits:{state:'resolved',people:[]}};}});
 assert.equal(bumped.verdict,'unavailable','a marker move during the optional read closes the identity');
 assert.equal(bumped.apiStatus,503);
 assert.equal(bumped.htmlStatus,200);
 assert.equal(bumped.filmId,undefined);
 const numeric=await world.worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/film/11'),{DB:worldDb,BUCKET:memBucket},{waitUntil(){}});
 assert.equal(numeric.status,404,'the numeric per-TMDB route is retired (AIR-649)');
 const lidApi=await world.worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/film-id/12345678'),{DB:worldDb,BUCKET:memBucket},{waitUntil(){}});
 const lidBody=await lidApi.json();
 assert.equal(lidBody.contract,'film-detail/1');
 assert.equal(lidBody.verdict,'found');
 assert.equal(lidBody.filmId,'film:lid:12345678','an all-digit segment is the Letterboxd claim, not the movie of the same number');
 assert.equal(lidBody.sections.metadata.state,'resolved');
 assert.equal(lidBody.sections.metadata.year,1999);
 assert.equal(lidBody.sections.metadata.originalTitle,'Numeric Letterboxd');
 assert.equal(lidBody.sections.metadata.poster,'/numeric.jpg');
 assert.equal(lidBody.sections.metadata.synopsis,'Numeric synopsis.');
 assert.equal(await wired('%2574mdb_603'),404,'a double-encoded segment is the canonical invalid document, not the old membership page');
 const moved=await filmDetailVerdict({DB:worldDb,BUCKET:memBucket},'12345678',{readFilms:async()=>({items:new Map([['film:lid:12345678',{id:'film:tmdb:12345678',redirect:{to:'film:tmdb:12345678'}}]])})});
 assert.equal(moved.sections.metadata.reason,'survivor_moved');
 assert.equal(moved.sections.credits.reason,'survivor_moved');
 const doubled=await world.worker.fetch(new Request('https://iptv.vladimino.workers.dev/api/catalog/film-id/%2574mdb_603'),{DB:worldDb,BUCKET:memBucket},{waitUntil(){}});
 const doubledBody=await doubled.json();
 assert.equal(doubledBody.verdict,'invalid','a double-encoded segment is not decoded twice into tmdb_603');
 assert.match(fs.readFileSync('src/worker.js','utf8'),/filmDetailVerdict\(env,typed\[1\]\)/);
 assert.equal(/CanonicalReadModel\.readFilms/.test(fs.readFileSync('src/worker.js','utf8')),false,'section composition stays in the detail route');
}

// ---- registration: the Worker and the bundle name the contract; grids do not emit film: permalinks ----
{
 assert.match(fs.readFileSync('src/worker.js','utf8'),/film-id/);
 assert.match(fs.readFileSync('build.mjs','utf8'),/film-detail-route/);
 assert.equal(/\/film\/film:/.test(fs.readFileSync('public/app.js','utf8')),false,'the SPA does not emit a canonical film: link');
 const source=fs.readFileSync('src/film-detail-route.js','utf8');
 assert.equal(/\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b\s+(INTO|FROM|TABLE|INDEX|\w+\s+SET)/i.test(source.replace(/\/\/.*$/gm,'')),false,'the contract contains no write statement');
 assert.equal(/(^|[^.\w])fetch\(|BUCKET/.test(source.replace(/\/\/.*$/gm,'')),false,'no external call and no object-storage read');
}
console.log('film-detail-route: ok');
