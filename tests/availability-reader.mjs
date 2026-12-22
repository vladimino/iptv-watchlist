import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-849 (ADR 0248 decisions 6 to 10; E1c): the coherent by-film availability reader, its three indexed probes, stale exclusion, caps and revalidation token, the
// window-driver/sort/missing/negation/cursor contract, and the named correction statement of decision 6. Offline scratch sqlite over the migration chain prefix to v68 plus
// the numbered 0069 availability migration (real tables, real triggers, real indexes; the legacy world below stays on the bare v68 prefix). Nothing here calls Cloudflare, TMDB, R2 or production D1.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as Reader from '../src/availability-reader.js';
import * as Binding from '../src/availability-binding.js';
import {many} from '../src/film-person-authority.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-availability-reader-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)&&Number(name.slice(0,4))<=68).sort();
// The numbered availability migration is applied explicitly on the <=68 prefix (its guard requires v68).
const NUMBERED=fs.readFileSync('migrations/0069_availability_source_refs.sql','utf8');
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const plan=(file,query)=>{const r=sqliteSync([file],{input:'EXPLAIN QUERY PLAN '+query+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);return String(r.stdout).replace(/\s+/g,' ');};
const OPEN_FILM_PERSON="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1";
const base=path.join(root,'base.sqlite');
sqlite(base,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(base,OPEN_FILM_PERSON);
sqlite(base,NUMBERED);
sqlite(base,"UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='run-1',generation=5");
const legacyBase=path.join(root,'legacy.sqlite');
sqlite(legacyBase,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(legacyBase,OPEN_FILM_PERSON);
sqlite(legacyBase,"UPDATE published_epg_authority SET mode='d1',cutover='open',programme_run_id='run-1',generation=5");
let copies=0;
const world=()=>{const file=path.join(root,'w-'+(copies++)+'.sqlite');fs.copyFileSync(base,file);return file;};
const legacyWorld=()=>{const file=path.join(root,'l-'+(copies++)+'.sqlite');fs.copyFileSync(legacyBase,file);return file;};
const AT='2026-12-06T10:00:00.000Z';
const NOW=1000000000000;
const H=3600000;
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
const envOf=file=>({DB:d1Standin(file)});
const envOn=file=>({DB:d1Standin(file),AVAILABILITY_SOURCE_REFS:'on'});
function film(file,id,{tmdb=null,lid=null,runtime=null}={}){
 sqlite(file,`INSERT INTO film (id,contract_version,updated_at) VALUES (${q(id)},1,${q(AT)});INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',${q(id)},1,${q(AT)});`
  +(tmdb?`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},'tmdb',${q(tmdb)},1,0);`:'')
  +(lid?`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES (${q(id)},'letterboxd',${q(lid)},1,0);`:'')
  +(runtime?`INSERT INTO film_metadata (film_id,schema_version,year,runtime,synopsis,poster,url,genres_json,people_version,payload_json,r2_key,content_sha256,updated_at) VALUES (${q(id)},1,NULL,${runtime},NULL,NULL,NULL,'[]',NULL,'{}',NULL,NULL,${q(AT)});`:''));
}
function show(file,{run='run-1',filmId,channelId='c1',start,end,canon=null,lid=null,tmdb=null,basis='title_year'}={}){
 sqlite(file,`INSERT INTO published_epg_show (programme_run_id,film_id,channel_id,start_ms,end_ms,channel,epg_title,basis,match_reason,source_lid,source_tmdb,canonical_film_id) VALUES (${q(run)},${q(filmId)},${q(channelId)},${Math.round(start)},${end==null?'NULL':Math.round(end)},'C','T',${q(basis)},NULL,${q(lid)},${q(tmdb)},${q(canon)});`);
}
function redirect(file,from,to){sqlite(file,`INSERT INTO film_redirect (from_id,to_film_id,at) VALUES (${q(from)},${q(to)},${q(AT)});`);}
function refutes(file,filmId,lid,movie,key){
 sqlite(file,`INSERT INTO film_identity_evidence (evidence_key,film_id,subject_kind,subject_value,relation,object_kind,object_value,polarity,route,method,source_root,scope_evidence_key,supersedes_key,observed_at,origin,request_id,recorded_at,source_order) VALUES (${[q(sha(key)),q(filmId),"'letterboxd_lid'",q(lid),"'same_work'","'tmdb_movie'",q(movie),"'refutes'","'ratings_diary'","'page_check'",q(sha('root-'+key)),'NULL','NULL',q(AT),"'live'",q('req-'+key),q(AT),'NULL'].join(',')});`);}
const read=(file,ids,options={})=>Reader.readAvailabilityByFilm(envOf(file),ids,{nowMs:NOW,...options});
const canonOf=(file,run='run-1')=>rows(file,`SELECT film_id,channel_id,canonical_film_id FROM published_epg_show WHERE programme_run_id=${q(run)} ORDER BY start_ms,channel_id`);

// ---- 1. Pure contract: window range, sort values, missing phase, negation, cursor (decision 10) ----
{
 const range=Reader.availabilityWindowRange(NOW);
 assert.deepEqual([range.fromMs,range.toMs],[NOW-72*H,NOW+24*H],'the driver window is [now-72h, now+24h)');
 const valued=(filmId,state,extra,coverage='known_only')=>({filmId,coverage,availability:{state,...extra}});
 const avail=valued('film:a','available',{archiveUntil:NOW+1000});
 const soonKnown=valued('film:b','soon',{appearsAt:NOW+2000});
 const soonUnknown=valued('film:c','soon',{appearsAt:null});
 const incompleteAvail=valued('film:d','available',{archiveUntil:NOW+500},'incomplete');
 const noShow=valued('film:e','unavailable',{});
 assert.deepEqual(Reader.availabilitySortKey(avail),{rank:0,valueMs:NOW+1000,filmId:'film:a'});
 assert.equal(Reader.availabilitySortKey(soonUnknown).valueMs,null,'a soon without a known hour keeps null value inside its rank');
 assert.equal(Reader.availabilitySortKey(incompleteAvail),null,'an incomplete-coverage Film has no value even with a shown prefix');
 assert.equal(Reader.availabilitySortKey(noShow),null,'the ADR 0114 unavailable state has no sort value');
 const films=[noShow,incompleteAvail,soonUnknown,avail,soonKnown];
 assert.deepEqual(Reader.sortAvailabilityFilms(films).map(f=>f.filmId),['film:a','film:b','film:c','film:d','film:e'],'available, then soon (known hour, then unknown), then the missing phase by film_id');
 assert.deepEqual(Reader.sortAvailabilityFilms(films,{direction:'desc'}).map(f=>f.filmId),['film:c','film:b','film:a','film:d','film:e'],'desc reverses the valued part only; the missing phase stays last by film_id');
 // pagination walks the same order once each, valued phase then missing phase
 const walked=[];
 let cursor=null;
 for(let page=0;page<10;page++){
  const out=Reader.paginateAvailability(films,{limit:2,cursor});
  walked.push(...out.items.map(f=>f.filmId));
  cursor=out.nextCursor;
  if(!cursor)break;
 }
 assert.deepEqual(walked,Reader.sortAvailabilityFilms(films).map(f=>f.filmId),'pagination visits every Film once in order');
 assert.deepEqual(Reader.paginateAvailability(films,{limit:2}).nextCursor,{phase:'valued',rank:1,valueMs:NOW+2000,filmId:'film:b'});
 const descWalk=[];
 cursor=null;
 for(let page=0;page<10;page++){
  const out=Reader.paginateAvailability(films,{limit:2,cursor,direction:'desc'});
  descWalk.push(...out.items.map(f=>f.filmId));
  cursor=out.nextCursor;
  if(!cursor)break;
 }
 assert.deepEqual(descWalk,Reader.sortAvailabilityFilms(films,{direction:'desc'}).map(f=>f.filmId),'desc pagination walks the desc order');
 // negation: not known to be positive, coverage carried, never a proof of absence. A Film is a known positive by its known shows
 // (available/soon state), not by sortability: film:d is incomplete (no sort value) yet its known available show excludes it here.
 const negated=Reader.negateAvailability(films,['film:a','film:d','film:e','film:unseen']);
 assert.deepEqual(negated,[
  {filmId:'film:e',knownPositive:false,coverage:'known_only'},
  {filmId:'film:unseen',knownPositive:false,coverage:'incomplete'},
 ],'an unprobed Film is incomplete, never manufactured known_only; an incomplete known positive stays positive');
 assert.ok(!JSON.stringify(negated).includes('absent'),'negation never claims absence');
 // cursor binding: a moved generation/run is the typed stale_cursor refusal; asOf comes from the cursor
 assert.deepEqual(Reader.availabilityCursorMatches({generation:5,programmeRunId:'run-1',asOfMs:NOW},{generation:5,programmeRunId:'run-1'}),{ok:true});
 assert.deepEqual(Reader.availabilityCursorMatches({generation:5,programmeRunId:'run-1',asOfMs:NOW},{generation:6,programmeRunId:'run-1'}),{ok:false,reason:'stale_cursor',http:409});
 assert.deepEqual(Reader.availabilityCursorMatches({generation:5,programmeRunId:'run-1',asOfMs:NOW},{generation:5,programmeRunId:'run-2'}),{ok:false,reason:'stale_cursor',http:409});
 assert.equal(Reader.resolveAvailabilityAsOf({asOfMs:NOW-1000},NOW),NOW-1000,'later pages evaluate at the first page instant');
 assert.equal(Reader.resolveAvailabilityAsOf(null,NOW),NOW);
}

// ---- 2. By-film read: archive/live/future/missing through the one lifecycle, runtime fallback, known_only ----
{
 const file=world();
 film(file,'film:arch',{tmdb:'101',lid:'AAA1',runtime:100});
 film(file,'film:soon',{tmdb:'202'});
 film(file,'film:live',{tmdb:'303'});
 film(file,'film:none',{tmdb:'404'});
 film(file,'film:rt',{tmdb:'505',runtime:90});
 show(file,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:arch',lid:'AAA1',tmdb:'101'});
 show(file,{filmId:'AAA1',start:NOW-30*H,end:NOW-29*H,canon:'film:arch',lid:'AAA1',tmdb:'101',channelId:'c0'});
 show(file,{filmId:'tmdb_202',start:NOW+3*H,end:NOW+5*H,canon:'film:soon',tmdb:'202'});
 show(file,{filmId:'tmdb_303',start:NOW-H,end:NOW+H,canon:'film:live',tmdb:'303'});
 // runtime fallback: end_ms is not after start, so the effective end is start + canonical runtime (90 min -> on air now, appearsAt = that end)
 show(file,{filmId:'tmdb_505',start:NOW-H/2,end:NOW-H/2,canon:'film:rt',tmdb:'505'});
 const out=await read(file,['film:arch','film:soon','film:live','film:none','film:rt']);
 assert.equal(out.status,'ok');assert.equal(out.http,200);
 const byId=Object.fromEntries(out.films.map(f=>[f.filmId,f]));
 assert.equal(byId['film:arch'].coverage,'known_only');
 assert.equal(byId['film:arch'].availability.state,'available','an ended show inside 72h from its start is the archive');
 assert.equal(byId['film:arch'].availability.archiveUntil,(NOW-2*H)+72*H,'the latest ready start + 72h wins');
 assert.equal(byId['film:soon'].availability.state,'soon');
 assert.equal(byId['film:soon'].availability.appearsAt,NOW+5*H,'soon appearsAt is the effective END, never the start');
 assert.equal(byId['film:live'].availability.state,'soon');
 assert.equal(byId['film:live'].availability.onAir,true,'on air is not the archive');
 assert.equal(byId['film:none'].availability.state,'unavailable','no shows is the computed state, not an absence verdict');
 assert.equal(byId['film:none'].coverage,'known_only');
 assert.equal(byId['film:none'].shows.length,0);
 assert.ok(!JSON.stringify(out).includes('"absent"'),'no Film-level absent anywhere in the read');
 assert.equal(byId['film:rt'].runtimeMinutes,90,'runtime comes from canonical metadata by film.id');
 assert.equal(byId['film:rt'].availability.state,'soon','start + runtime is still ahead: on air, recorded at its effective end');
 assert.equal(byId['film:rt'].availability.appearsAt,NOW-H/2+90*60000);
 assert.equal(byId['film:rt'].availability.appearsAtEstimated,true);
 // token is stable for an unchanged read and moves when identity or rows move
 const again=await read(file,['film:arch','film:soon','film:live','film:none','film:rt']);
 assert.equal(again.token,out.token,'an unchanged read revalidates to the same token');
 show(file,{filmId:'AAA1',start:NOW-H,end:NOW-H/2,canon:'film:arch',lid:'AAA1',tmdb:'101',channelId:'c9'});
 const moved=await read(file,['film:arch']);
 assert.notEqual(moved.token,out.token,'a late row moves the token');
 sqlite(file,"UPDATE film_external_id SET trusted=0 WHERE film_id='film:arch' AND value='101'");
 const nowStale=await read(file,['film:arch']);
 assert.equal(nowStale.films[0].coverage,'incomplete');
 assert.equal(nowStale.films[0].shows.length,0,'a claim flip excludes every row of the Film');
 assert.ok(nowStale.films[0].reasons.includes('stale_binding'));
}

// ---- 3. Typed partial: unbound rows, reference-less run, stale by disagreement and by conflict beyond the row's claim, pair veto ----
{
 const file=world();
 film(file,'film:a',{tmdb:'101',lid:'AAA1'});
 film(file,'film:b',{tmdb:'202',lid:'BBB2'});
 show(file,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:a',lid:'AAA1',tmdb:'101'});
 // an unattached row whose tmdb reference is a claim of film:a: coverage is incomplete, the known show still reads
 show(file,{filmId:'tmdb_101',start:NOW+2*H,end:NOW+4*H,canon:null,tmdb:'101',channelId:'c2'});
 let out=await read(file,['film:a']);
 assert.equal(out.status,'partial');
 assert.equal(out.films[0].coverage,'incomplete');
 assert.deepEqual(out.films[0].reasons,['unbound_rows']);
 assert.equal(out.films[0].shows.length,1,'known shows are returned beside the incomplete coverage');
 assert.equal(out.films[0].availability.state,'available');
 // a reference-less row of the pinned run makes every Film incomplete for that run
 show(file,{filmId:'tmdb_999',start:NOW+H,end:NOW+2*H,canon:null,channelId:'c3'});
 out=await read(file,['film:a','film:b']);
 assert.ok(out.films.every(f=>f.reasons.includes('reference_less_run')),'reference_less_run is run-level coverage');
 // a row attached to film:a whose tmdb reference belongs to film:b is stale for a AND never shown on b
 const file2=world();
 film(file2,'film:a',{tmdb:'101',lid:'AAA1'});
 film(file2,'film:b',{tmdb:'202',lid:'BBB2'});
 show(file2,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:a',lid:'AAA1',tmdb:'202'});
 show(file2,{filmId:'BBB2',start:NOW-H,end:NOW+H,canon:'film:b',lid:'BBB2',tmdb:'202'});
 out=await read(file2,['film:a','film:b']);
 const [a,b]=out.films;
 assert.deepEqual(a.reasons,['stale_binding'],'a row whose reference was resolved to another Film excludes the old Film');
 assert.equal(a.shows.length,0,'the stale row is never shown on the wrong Film');
 assert.equal(b.coverage,'known_only');
 assert.equal(b.shows.length,1,'and never shown on the other Film either: only its own bound row reads');
 // conflict beyond the row's own claim: a competing claim on film:a's OTHER reference refuses the whole Film
 const file3=world();
 film(file3,'film:a',{tmdb:'101',lid:'AAA1'});
 film(file3,'film:rival',{});
 sqlite(file3,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:rival','letterboxd','AAA1',0,0)");
 show(file3,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:a',lid:'AAA1',tmdb:'101'});
 out=await read(file3,['film:a']);
 assert.equal(out.films[0].coverage,'incomplete');
 assert.equal(out.films[0].shows.length,0,'although the row reference itself still has a trusted claim, the Film is refused as a whole');
 assert.ok(out.films[0].reasons.includes('stale_binding'));
 // the shared pair veto, with claims unchanged, refuses attachment validation the same way
 const file4=world();
 film(file4,'film:a',{tmdb:'101',lid:'AAA1'});
 refutes(file4,'film:a','AAA1','101','reader-veto');
 show(file4,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:a',lid:'AAA1',tmdb:'101'});
 out=await read(file4,['film:a']);
 assert.equal(out.films[0].shows.length,0,'an active same_work veto excludes the rows');
 assert.equal(out.films[0].coverage,'incomplete');
}

// ---- 4. Caps: per-Film and request caps are typed partial, never silent ----
{
 const file=world();
 film(file,'film:a',{tmdb:'101',lid:'AAA1'});
 for(let i=0;i<4;i++)show(file,{filmId:'AAA1',start:NOW-(10-i)*H,end:NOW-(9-i)*H,canon:'film:a',lid:'AAA1',tmdb:'101',channelId:'c'+i});
 const out=await read(file,['film:a'],{perFilmMax:2});
 assert.equal(out.status,'partial');
 assert.deepEqual(out.films[0].reasons,['cap_exhausted']);
 assert.deepEqual(out.films[0].shows.map(s=>s.startMs),[NOW-10*H,NOW-9*H],'the shown prefix is the ordered (start_ms, channel_id) prefix');
 const global=await read(file,['film:a'],{perFilmMax:50,requestMax:2});
 assert.equal(global.caps.globalTruncated,true);
 assert.ok(global.films[0].reasons.includes('cap_exhausted'),'a request-cap truncation is typed on the affected read, never silent');
 assert.equal(global.films[0].shows.length,2);
 // a Film entirely beyond the global prefix is cap_exhausted too, never known_only with zero rows
 const file2=world();
 film(file2,'film:a',{tmdb:'101'});
 film(file2,'film:b',{tmdb:'202'});
 show(file2,{filmId:'tmdb_101',start:NOW-2*H,end:NOW-H,canon:'film:a',tmdb:'101'});
 show(file2,{filmId:'tmdb_202',start:NOW+H,end:NOW+2*H,canon:'film:b',tmdb:'202'});
 const cut=await read(file2,['film:a','film:b'],{perFilmMax:50,requestMax:1});
 assert.equal(cut.caps.globalTruncated,true);
 const [ca,cb]=cut.films;
 assert.equal(ca.coverage,'known_only','the Film whose only row fits the prefix is unaffected');
 assert.equal(cb.coverage,'incomplete');
 assert.deepEqual(cb.reasons,['cap_exhausted'],'the entirely omitted Film is typed incomplete, not known_only');
 assert.equal(cb.shows.length,0);
}

// ---- 5. Redirects and merge: ancestors read under the survivor, no rewrite ----
{
 const file=world();
 film(file,'film:a',{tmdb:'101',lid:'AAA1'});
 film(file,'film:old',{});
 redirect(file,'film:old','film:a');
 show(file,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:old',lid:'AAA1',tmdb:'101'});
 const out=await read(file,['film:a','film:old']);
 const [a,old]=out.films;
 assert.equal(a.survivorFilmId,'film:a');
 assert.equal(a.shows.length,1,'a row stored on the retired ancestor reads under the survivor');
 assert.equal(a.shows[0].canonicalFilmId,'film:old','the stored association is not rewritten by a read');
 assert.equal(old.survivorFilmId,'film:a','requesting the ancestor resolves to the same survivor');
 assert.equal(old.shows.length,1);
 assert.equal(out.status,'ok');
 assert.deepEqual(canonOf(file),[{film_id:'AAA1',channel_id:'c1',canonical_film_id:'film:old'}],'the read writes nothing');
}

// ---- 5b. Bounded ancestor walk and in-snapshot identity guard (review P1.1) ----
{
 // fan-in beyond IDENTITY_MAX_FILMS: the walk stops inside the statement and the Film is incomplete, never silently accepted
 const file=world();
 film(file,'film:a',{tmdb:'101',lid:'AAA1'});
 for(let i=0;i<18;i++){film(file,'film:anc'+i,{});redirect(file,'film:anc'+i,'film:a');}
 show(file,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:anc0',lid:'AAA1',tmdb:'101'});
 let out=await read(file,['film:a']);
 assert.equal(out.films[0].coverage,'incomplete');
 assert.ok(out.films[0].reasons.includes('identity_fanout'),'a fan-in beyond the Film budget is typed incomplete');
 assert.equal(out.films[0].shows.length,0);
 // depth beyond IDENTITY_MAX_REDIRECT_HOPS: the walk is cut by depth and the Film is incomplete
 const deep=world();
 film(deep,'film:a',{tmdb:'101',lid:'AAA1'});
 let previous='film:a';
 for(let i=9;i>=0;i--){film(deep,'film:deep'+i,{});redirect(deep,'film:deep'+i,previous);previous='film:deep'+i;}
 show(deep,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:deep9',lid:'AAA1',tmdb:'101'});
 show(deep,{filmId:'AAA1',start:NOW-H,end:NOW,canon:'film:deep5',lid:'AAA1',tmdb:'101',channelId:'c2'});
 out=await read(deep,['film:a']);
 assert.ok(out.films[0].reasons.includes('identity_fanout'),'a walk cut by depth is typed incomplete, never a silent subset');
 assert.equal(out.films[0].shows.length,0);
 // ledger-only movement between capture and snapshot: the in-snapshot guard refuses the mixed read for that Film
 const raced=world();
 film(raced,'film:a',{tmdb:'101',lid:'AAA1'});
 show(raced,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:a',lid:'AAA1',tmdb:'101'});
 let injected=false;
 const env={DB:d1Standin(raced,{onQuery:async text=>{
  if(!injected&&text.includes('guardFailed')){injected=true;refutes(raced,'film:a','AAA1','101','reader-race');}
 }})};
 out=await Reader.readAvailabilityByFilm(env,['film:a'],{nowMs:NOW});
 assert.equal(injected,true,'the ledger row landed between capture and snapshot');
 assert.equal(out.films[0].coverage,'incomplete');
 assert.ok(out.films[0].reasons.includes('identity_moved'),'a ledger-only move fails the in-snapshot guard, not merely a later token');
 assert.equal(out.films[0].shows.length,0,'no row is accepted from the mixed read');
}

// ---- 6. The named correction statement (decision 6, review P1.4 pin/authorized sets) ----
{
 const PIN={programmeRunId:'run-1',generation:5};
 const LEASE={id:'lease-test-1'};
 const leaseSeed=file=>sqlite(file,"UPDATE discovery_lease SET lease_id='lease-test-1',expires_at="+(Date.now()+3600000)+" WHERE id=1");
 const file=world();
 leaseSeed(file);
 film(file,'film:a',{tmdb:'101',lid:'AAA1'});
 film(file,'film:b',{tmdb:'202',lid:'BBB2'});
 show(file,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:a',tmdb:'202'});                 // all refs of B: moves
 show(file,{filmId:'AAA1',start:NOW-H,end:NOW,canon:'film:a',lid:'AAA1',tmdb:'202',channelId:'c2'}); // lid contradicts B: stays
 show(file,{filmId:'AAA1',start:NOW-3*H,end:NOW-2*H,canon:'film:a',channelId:'c3'});            // reference-less: stays
 show(file,{filmId:'AAA1',start:NOW-4*H,end:NOW-3*H,canon:'film:a',tmdb:'202',channelId:'c4',run:'run-old'}); // earlier generation: stays
 const corr=await Binding.correctAvailabilityBinding(envOn(file),{oldFilmId:'film:a',tuples:[{lid:null,tmdb:'202'}],pin:PIN,lease:LEASE});
 assert.deepEqual([corr.moved,corr.survivor],[1,'film:b'],'only the current-run row whose every reference is B\'s moves');
 const after=canonOf(file);
 assert.deepEqual(after.map(r=>r.canonical_film_id),['film:a','film:b','film:a'],'coordinates and the other rows are preserved');
 assert.equal(canonOf(file,'run-old')[0].canonical_film_id,'film:a','earlier generations are not rewritten');
 const again=await Binding.correctAvailabilityBinding(envOn(file),{oldFilmId:'film:a',tuples:[{lid:null,tmdb:'202'}],pin:PIN,lease:LEASE});
 assert.equal(again.moved,0,'a repeated correction is idempotent');
 const already=await Binding.correctAvailabilityBinding(envOn(file),{oldFilmId:'film:b',tuples:[{lid:null,tmdb:'202'}],pin:PIN,lease:LEASE});
 assert.deepEqual([already.moved,already.reason],[0,'already_current']);
 // the corrected read now shows the moved row under B and stale-excludes it under A
 const out=await read(file,['film:a','film:b']);
 assert.equal(out.films[1].shows.length,1,'the corrected row reads under its corrected Film');
 assert.ok(out.films[0].reasons.includes('stale_binding'),'the contradictory row stays stale under A');
 // inert paths: setting off, absent columns, invalid old film — moved 0, rows byte-identical
 const off=world();film(off,'film:a',{tmdb:'101'});film(off,'film:b',{tmdb:'202'});
 show(off,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:a',tmdb:'202'});
 const before=canonOf(off);
 assert.deepEqual(await Binding.correctAvailabilityBinding(envOf(off),{oldFilmId:'film:a',tuples:[{lid:null,tmdb:'202'}],pin:PIN,lease:LEASE}),{moved:0,survivor:null,reason:'inert_setting_off'});
 assert.deepEqual(canonOf(off),before);
 const legacy=legacyWorld();film(legacy,'film:a',{tmdb:'101'});film(legacy,'film:b',{tmdb:'202'});
 assert.equal((await Binding.correctAvailabilityBinding(envOn(legacy),{oldFilmId:'film:a',tuples:[{lid:null,tmdb:'202'}],pin:PIN,lease:LEASE})).reason,'inert_schema_absent');
 assert.equal((await Binding.correctAvailabilityBinding(envOn(off),{oldFilmId:'tmdb_1',tuples:[{lid:null,tmdb:'202'}],pin:PIN,lease:LEASE})).reason,'invalid_old_film');
 assert.equal((await Binding.correctAvailabilityBinding(envOn(off),{oldFilmId:'film:a',tuples:[{lid:null,tmdb:'202'}]})).reason,'invalid_pin','no pin, no correction');
 // pin: a generation moved since the decision was addressed to leaves every row untouched, in the new run too
 const pinned=world();leaseSeed(pinned);film(pinned,'film:a',{tmdb:'101'});film(pinned,'film:b',{tmdb:'202'});
 show(pinned,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:a',tmdb:'202'});
 show(pinned,{filmId:'AAA1',start:NOW-H,end:NOW,canon:'film:a',tmdb:'202',channelId:'c2',run:'run-2'});
 sqlite(pinned,"UPDATE published_epg_authority SET programme_run_id='run-2',generation=6");
 const movedPin=await Binding.correctAvailabilityBinding(envOn(pinned),{oldFilmId:'film:a',tuples:[{lid:null,tmdb:'202'}],pin:PIN,lease:LEASE});
 assert.equal(movedPin.moved,0,'a moved generation transfers nothing, least of all in the new run');
 assert.deepEqual(canonOf(pinned).map(r=>r.canonical_film_id),['film:a']);
 assert.equal(canonOf(pinned,'run-2')[0].canonical_film_id,'film:a');
 // retired alias: B owns 202 and a retired 303; only the 202 row moves, the retired-alias row stays stale under A
 const retired=world();leaseSeed(retired);
 film(retired,'film:a',{tmdb:'101'});
 film(retired,'film:b',{tmdb:'202',lid:'BBB2'});
 sqlite(retired,`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:b','tmdb','303',1,0);INSERT INTO tmdb_retirement_decision (request_id,film_id,kind,lid,movie_id,tv_id,evidence_json,confirmation_json,origin,payload_json,recorded_at) VALUES ('req-303','film:b','retire','BBB2','303','1303','{}','{"by":"owner","at":"${AT}","source":"test"}','owner_request','{}','${AT}')`);
 show(retired,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:a',tmdb:'202'});
 show(retired,{filmId:'AAA1',start:NOW-H,end:NOW,canon:'film:a',tmdb:'303',channelId:'c2'});
 const corrRetired=await Binding.correctAvailabilityBinding(envOn(retired),{oldFilmId:'film:a',tuples:[{lid:null,tmdb:'202'}],pin:PIN,lease:LEASE});
 assert.equal(corrRetired.moved,1,'only the row whose reference is authorized for B moves');
 assert.deepEqual(canonOf(retired).map(r=>r.canonical_film_id),['film:b','film:a'],'the retired-alias row is not transferred by its raw claim row');
 // guard: identity moves between the resolve and the correction write -> no row moves
 const raced=world();leaseSeed(raced);film(raced,'film:a',{tmdb:'101',lid:'AAA1'});film(raced,'film:b',{tmdb:'202'});
 show(raced,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:a',tmdb:'202'});
 const resolved=(await Binding.resolveAttachments(envOn(raced),[{lid:null,tmdb:'202'}])).attached[0];
 const statement=Binding.correctionStatement('film:a',resolved,{pin:PIN,lease:LEASE});
 assert.ok(statement,'the correction statement builds');
 sqlite(raced,"UPDATE film_external_id SET film_id='film:a',value='999' WHERE value='202'");
 assert.equal((await many(envOf(raced).DB,statement[0],statement[1])).length,0,'the captured-read-set guard refuses a moved identity');
 assert.equal(canonOf(raced)[0].canonical_film_id,'film:a');
 // lease: missing, lost (another holder) and expired leases move nothing at commit
 assert.equal((await Binding.correctAvailabilityBinding(envOn(file),{oldFilmId:'film:a',tuples:[{lid:null,tmdb:'202'}],pin:PIN})).reason,'invalid_lease','no lease, no correction');
 const lostLease=world();leaseSeed(lostLease);film(lostLease,'film:a',{tmdb:'101'});film(lostLease,'film:b',{tmdb:'202'});
 show(lostLease,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:a',tmdb:'202'});
 assert.equal((await Binding.correctAvailabilityBinding(envOn(lostLease),{oldFilmId:'film:a',tuples:[{lid:null,tmdb:'202'}],pin:PIN,lease:{id:'lease-other'}})).moved,0,'a lease this invocation no longer holds moves nothing');
 assert.equal(canonOf(lostLease)[0].canonical_film_id,'film:a');
 const expiredLease=world();film(expiredLease,'film:a',{tmdb:'101'});film(expiredLease,'film:b',{tmdb:'202'});
 const expiry=Date.now()+3600000;
 sqlite(expiredLease,"UPDATE discovery_lease SET lease_id='lease-test-1',expires_at="+expiry+" WHERE id=1");
 show(expiredLease,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:a',tmdb:'202'});
 assert.equal((await Binding.correctAvailabilityBinding(envOn(expiredLease),{oldFilmId:'film:a',tuples:[{lid:null,tmdb:'202'}],pin:PIN,lease:LEASE,nowMs:expiry+1000})).moved,0,'an expired lease moves nothing at commit');
 assert.equal(canonOf(expiredLease)[0].canonical_film_id,'film:a');
 // exact authorized sets: the resolver caps authorized aliases to 8 per scheme; the ninth LID alias never transfers
 const capped=world();leaseSeed(capped);
 film(capped,'film:a',{tmdb:'101'});
 film(capped,'film:b',{tmdb:'202'});
 for(let i=1;i<=9;i++)sqlite(capped,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('film:b','letterboxd','L0"+i+"',1,0);");
 show(capped,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:a',lid:'L01',tmdb:'202'});
 show(capped,{filmId:'AAA1',start:NOW-H,end:NOW,canon:'film:a',lid:'L09',tmdb:'202',channelId:'c2'});
 const corrCapped=await Binding.correctAvailabilityBinding(envOn(capped),{oldFilmId:'film:a',tuples:[{lid:null,tmdb:'202'}],pin:PIN,lease:LEASE});
 assert.equal(corrCapped.moved,1,'only the row whose LID is inside the capture\'s authorized set moves');
 assert.deepEqual(canonOf(capped).map(r=>r.canonical_film_id),['film:b','film:a'],'the ninth-alias row stays, although its raw claim row is trusted');
}

// ---- 7. Unavailable is typed, never an empty list: marker, no run, held identity, old schema, budget ----
{
 const file=world();
 film(file,'film:a',{tmdb:'101'});
 sqlite(file,"UPDATE published_epg_authority SET mode='r2'");
 let out=await read(file,['film:a']);
 assert.deepEqual([out.status,out.http,out.reason],['unavailable',503,'published_marker_invalid']);
 const noRun=world();film(noRun,'film:a',{tmdb:'101'});
 sqlite(noRun,"UPDATE published_epg_authority SET programme_run_id=NULL");
 out=await read(noRun,['film:a']);
 assert.equal(out.reason,'published_marker_invalid','no pinned run is unavailable');
 const held=world();film(held,'film:a',{tmdb:'101'});
 sqlite(held,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1");
 out=await read(held,['film:a']);
 assert.deepEqual([out.status,out.reason],['unavailable','film_person_held'],'a held Film/Person marker is the resolver unavailable, typed');
 const legacy=legacyWorld();film(legacy,'film:a',{tmdb:'101'});
 out=await read(legacy,['film:a']);
 assert.deepEqual([out.status,out.http,out.reason],['unavailable',503,'availability_schema_absent'],'the old schema path is safe and typed');
 const win=await Reader.readAvailabilityWindow(envOf(legacy),{nowMs:NOW,asOfMs:NOW});
 assert.equal(win.reason,'availability_schema_absent');
 out=await read(file,['not-a-film']);
 assert.deepEqual([out.status,out.reason],['invalid','invalid_film_id']);
 const budgetFile=world();film(budgetFile,'film:a',{tmdb:'101'});
 out=await Reader.readAvailabilityByFilm(envOf(budgetFile),['film:a'],{nowMs:NOW,budgetLimit:2});
 assert.equal(out.reason,'budget_exceeded');
 out=await Reader.readAvailabilityByFilm(envOf(file),['film:a'],{});
 assert.equal(out.reason,'invalid_now');
}

// ---- 8. Window driver: grouped by resolved survivor, stale merged into the survivor, asOf pinned (review P1.1/P1.3) ----
{
 const file=world();
 film(file,'film:a',{tmdb:'101',lid:'AAA1'});
 film(file,'film:old',{});
 redirect(file,'film:old','film:a');
 film(file,'film:b',{tmdb:'202'});
 show(file,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:old',lid:'AAA1',tmdb:'101'});
 show(file,{filmId:'AAA1',start:NOW-H,end:NOW,canon:'film:a',lid:'AAA1',tmdb:'101',channelId:'c2'});
 show(file,{filmId:'tmdb_202',start:NOW+2*H,end:NOW+4*H,canon:'film:b',tmdb:'202'});
 show(file,{filmId:'tmdb_202',start:NOW+100*H,end:NOW+102*H,canon:'film:b',tmdb:'202',channelId:'c9'}); // outside the window
 show(file,{filmId:'AAA1',start:NOW+3*H,end:NOW+5*H,canon:'film:a',lid:'AAA1',tmdb:'202',channelId:'c5'}); // stale: tmdb belongs to b, stored on a
 const out=await Reader.readAvailabilityWindow(envOf(file),{nowMs:NOW+500*H,asOfMs:NOW});
 assert.equal(out.asOf,NOW,'the driver evaluates at the pinned asOf, not the wall now');
 assert.deepEqual(out.window,{fromMs:NOW-72*H,toMs:NOW+24*H});
 const a=out.films.find(f=>f.filmId==='film:a');
 assert.deepEqual(a.storedFilmIds,['film:a','film:old'],'ancestor and survivor rows group under the resolved survivor');
 assert.equal(a.shows.length,2,'the stale row is excluded from the survivor group');
 assert.equal(a.coverage,'incomplete','the stale row makes the returned survivor incomplete, not a separate side list');
 assert.ok(a.reasons.includes('stale_binding'));
 assert.equal(Reader.availabilitySortKey(a),null,'a partial group has no sort value');
 assert.equal(out.status,'partial');
 const b=out.films.find(f=>f.filmId==='film:b');
 assert.equal(b.shows.length,1,'rows outside [asOf-72h, asOf+24h) are not driver rows');
 assert.equal(b.coverage,'known_only');
 assert.deepEqual(out.films.map(f=>f.filmId),['film:b','film:a'],'the valued Film sorts first; the incomplete survivor follows in the missing phase');
 const capped=await Reader.readAvailabilityWindow(envOf(file),{nowMs:NOW,asOfMs:NOW,requestMax:2});
 assert.equal(capped.caps.globalTruncated,true,'the driver row cap is typed partial');
 // unbound rows of the survivor merge into its coverage; the known show still makes it a known positive for negation
 const unboundFile=world();
 film(unboundFile,'film:a',{tmdb:'101',lid:'AAA1'});
 show(unboundFile,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:a',lid:'AAA1',tmdb:'101'});
 show(unboundFile,{filmId:'tmdb_101',start:NOW+H,end:NOW+2*H,canon:null,tmdb:'101',channelId:'c3'});
 const unboundOut=await Reader.readAvailabilityWindow(envOf(unboundFile),{nowMs:NOW,asOfMs:NOW});
 const ua=unboundOut.films.find(f=>f.filmId==='film:a');
 assert.equal(ua.coverage,'incomplete');
 assert.ok(ua.reasons.includes('unbound_rows'),'window unbound probe merges into the survivor coverage');
 assert.equal(ua.availability.state,'available');
 assert.deepEqual(Reader.negateAvailability(unboundOut.films,['film:a']),[],'a known available show is a known positive even with incomplete coverage');
 // multi-hop runtime: the resolved survivor's canonical runtime, never a one-hop redirect guess
 const hopFile=world();
 film(hopFile,'film:a',{tmdb:'101',lid:'AAA1',runtime:100});
 film(hopFile,'film:mid',{});
 film(hopFile,'film:old2',{});
 redirect(hopFile,'film:mid','film:a');
 redirect(hopFile,'film:old2','film:mid');
 show(hopFile,{filmId:'AAA1',start:NOW-H/2,end:NOW-H/2,canon:'film:old2',lid:'AAA1',tmdb:'101'});
 const hopOut=await Reader.readAvailabilityWindow(envOf(hopFile),{nowMs:NOW,asOfMs:NOW});
 const hop=hopOut.films.find(f=>f.filmId==='film:a');
 assert.equal(hop.runtimeMinutes,100,'runtime comes from the resolved survivor across the whole chain');
 assert.equal(hop.availability.appearsAt,NOW-H/2+100*60000);
 // ledger-only movement between driver capture and the guarded snapshot: the group is identity_moved, rows withheld
 const raced=world();
 film(raced,'film:a',{tmdb:'101',lid:'AAA1'});
 show(raced,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:a',lid:'AAA1',tmdb:'101'});
 let injected=false;
 const racedEnv={DB:d1Standin(raced,{onQuery:async text=>{
  if(!injected&&text.includes('guardFailed')){injected=true;refutes(raced,'film:a','AAA1','101','window-race');}
 }})};
 const racedOut=await Reader.readAvailabilityWindow(racedEnv,{nowMs:NOW,asOfMs:NOW});
 assert.equal(injected,true);
 const ra=racedOut.films.find(f=>f.filmId==='film:a');
 assert.equal(ra.coverage,'incomplete');
 assert.ok(ra.reasons.includes('identity_moved'),'window capture movement fails closed in the guarded snapshot');
 assert.equal(ra.shows.length,0);
 // late binding between driver and guarded snapshot: a new row stored directly on the resolved survivor B
 // (driver planned only its ancestor A) must not leave B's group known_only
 const late=world();
 film(late,'film:b',{tmdb:'202',lid:'BBB2'});
 film(late,'film:anc',{});
 redirect(late,'film:anc','film:b');
 show(late,{filmId:'BBB2',start:NOW-2*H,end:NOW-H,canon:'film:anc',lid:'BBB2',tmdb:'202'});
 let lateInjected=false;
 const lateEnv={DB:d1Standin(late,{onQuery:async text=>{
  if(!lateInjected&&text.includes('guardFailed')){lateInjected=true;show(late,{filmId:'BBB2',start:NOW-H,end:NOW,canon:'film:b',lid:'BBB2',tmdb:'202',channelId:'c9'});}
 }})};
 const lateOut=await Reader.readAvailabilityWindow(lateEnv,{nowMs:NOW,asOfMs:NOW});
 assert.equal(lateInjected,true);
 const lb=lateOut.films.find(f=>f.filmId==='film:b');
 assert.equal(lb.coverage,'incomplete','an unplanned late binding on the survivor fails closed, never known_only');
 assert.ok(lb.reasons.includes('identity_moved'));
 assert.equal(lb.shows.length,1,'only the planned ancestor row is shown; the late row is withheld');
 assert.ok(lateOut.incompleteFilms.some(item=>item.filmId==='film:b'&&item.reasons.includes('identity_moved')),'the unplanned stored Film is listed typed incomplete');
 // unknown association: an unplanned stored Film with no edge to any returned survivor marks every group incomplete
 const orphan=world();
 film(orphan,'film:a',{tmdb:'101',lid:'AAA1'});
 film(orphan,'film:other',{tmdb:'505'});
 show(orphan,{filmId:'AAA1',start:NOW-2*H,end:NOW-H,canon:'film:a',lid:'AAA1',tmdb:'101'});
 let orphanInjected=false;
 const orphanEnv={DB:d1Standin(orphan,{onQuery:async text=>{
  if(!orphanInjected&&text.includes('guardFailed')){orphanInjected=true;show(orphan,{filmId:'tmdb_505',start:NOW-H,end:NOW,canon:'film:other',tmdb:'505',channelId:'c9'});}
 }})};
 const orphanOut=await Reader.readAvailabilityWindow(orphanEnv,{nowMs:NOW,asOfMs:NOW});
 const oa=orphanOut.films.find(f=>f.filmId==='film:a');
 assert.equal(oa.coverage,'incomplete','with the association unknown every returned group fails closed');
 assert.ok(oa.reasons.includes('identity_moved'));
}

// ---- 9. Indexed probes (actual plans) and dormant surface ----
{
 const file=world();
 film(file,'film:a',{tmdb:'101',lid:'AAA1'});
 const rootsJson=JSON.stringify([['film:a','film:a']]);
 const literal=Reader.availabilityByFilmSnapshotSql(18).replace(/\?/g,(()=>{const values=[rootsJson,'run-1',51,501,JSON.stringify([['film:a','AAA1']]),'run-1',JSON.stringify([['film:a','101']]),'run-1','run-1','[]','run-1'];let i=0;return ()=>{const v=values[i++];return typeof v==='number'?String(v):q(v);};})());
 const text=plan(file,literal);
 assert.match(text,/published_epg_show_unbound_lid/,'the lid unbound probe seeks its partial index');
 assert.match(text,/published_epg_show_unbound_tmdb/,'the tmdb unbound probe seeks its partial index');
 assert.match(text,/published_epg_show_reference_less/,'the reference-less probe seeks its partial index');
 assert.match(text,/published_epg_show_by_film/,'the by-film rows seek the by-film partial index');
 // dormant: the reader holds no write SQL, no route names it, legacy consumers unchanged
 const source=fs.readFileSync('src/availability-reader.js','utf8').replace(/\/\/.*$/gm,'');
 assert.ok(!/\b(INSERT INTO|UPDATE\s+\w+\s+SET|DELETE FROM|REPLACE INTO)\b/.test(source),'the reader is read-only');
 assert.ok(!fs.readFileSync('src/worker.js','utf8').includes('AvailabilityReader'),'no route calls the dormant reader');
 assert.ok(!fs.readFileSync('src/film-aggregate.js','utf8').includes('availability-reader'),'the legacy aggregate bridge is untouched');
}
console.log('availability-reader: all sections passed');
