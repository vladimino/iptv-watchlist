// AIR-1007: after the Personal Stage C flip the rated-archive step and the Diary identity entries run on D1 rows. With the columns of the staged carrier every field round-trips; without them the step starts nothing.
// Offline: a sqlite D1 stand-in on the real migration chain, the real Worker bundle in one vm, invented letterboxd and tmdb answers.
import assert from 'node:assert/strict';
import {createHash, webcrypto} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {sqliteSync} from './sqlite-session.mjs';
import {d1Standin} from './d1-standin.mjs';
import * as RatingsD1 from '../src/ratings-d1.js';

import {workerBundle} from './worker-bundle.mjs';
const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'iptv-rated-wiring-'));
process.on('exit', () => {try {fs.rmSync(root, {recursive: true, force: true});} catch {}});
const sqlite = (file, text) => {const r = sqliteSync(['-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text, encoding: 'utf8', maxBuffer: 1 << 26}); if (r.status !== 0) throw new Error(r.stderr);};
const rows = (file, text) => {const r = sqliteSync(['-json', '-bail', file], {input: 'PRAGMA foreign_keys=ON;\n' + text + ';', encoding: 'utf8'}); if (r.status !== 0) throw new Error(r.stderr); const o = r.stdout.trim(); return o ? JSON.parse(o) : [];};
// The chain before 0093, so each world chooses whether the Stage C fields exist (the carrier is the byte source of 0093).
const files = fs.readdirSync('migrations').filter(name => /^\d{4}_.*\.sql$/.test(name) && name < '0093').sort();
const template = path.join(root, 'template.sqlite');
sqlite(template, files.map(name => fs.readFileSync('migrations/' + name, 'utf8')).join('\n'));
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN = "UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 + "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'" + EMPTY + "','" + EMPTY + "','2026-11-11T09:00:00.000Z');"
 + "UPDATE watchlist_authority SET mode='d1',generation=1 WHERE id=1;UPDATE ratings_domain_authority SET mode='d1', cutover='open', generation=3;";
const STAMP = '2026-12-08T10:00:00.000Z';
const NOW = Date.parse('2026-12-08T10:00:00.000Z');
const MANIFEST = 'letterboxd/imports/documents-manifest.json';
const EMPTY_MANIFEST = {schemaVersion: 1, complete: true, count: 0, keys: [], inventorySha256: createHash('sha256').update('[]').digest('hex')};
const sqlText = text => "'" + String(text).replace(/'/g, "''") + "'";
const setDocD1 = (file, key, value) => {const body = JSON.stringify(value); sqlite(file, 'DELETE FROM ratings_document WHERE key=' + sqlText(key) + ';INSERT INTO ratings_document (key,part,body,etag,updated_at) VALUES (' + sqlText(key) + ',0,' + sqlText(body) + ',' + sqlText(createHash('sha256').update(body).digest('hex')) + ',' + sqlText(STAMP) + ')');};
const getDocD1 = (file, key) => {const found = rows(file, 'SELECT body FROM ratings_document WHERE key=' + sqlText(key) + ' ORDER BY part'); return found.length ? JSON.parse(found.map(row => row.body).join('')) : null;};
let copies = 0;
const fresh = () => {
  const file = path.join(root, 'w-' + (copies++) + '.sqlite'); fs.copyFileSync(template, file); sqlite(file, OPEN);
  sqlite(file, "UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='" + STAMP + "'");
  setDocD1(file, MANIFEST, EMPTY_MANIFEST);
  return file;
};
const bucket = {async get() {return null;}, async put() {throw new Error('no R2 at d1');}, async delete() {throw new Error('no R2 delete');}, async list() {throw new Error('no R2 list');}};
const headersOf = map => ({get: key => map[String(key).toLowerCase()] ?? null});
const http = (status, body, headers = {}) => ({status, ok: status >= 200 && status < 300, headers: headersOf(headers), async text() {return body;}, async json() {return JSON.parse(body);}});
const site = new Map(), movies = new Map(), calls = [];
const pageHtml = (code, slug, tmdb, title, year, extraHead = '') => '<html><head><link rel="canonical" href="https://letterboxd.com/film/' + slug + '/"><link rel="shortlink" href="https://boxd.it/' + code + '">' + extraHead + '<meta property="og:title" content="' + title + ' (' + year + ')"><meta property="og:url" content="https://letterboxd.com/film/' + slug + '/"><input id="url-field-film-0" type="text" value="https://boxd.it/' + code + '" readonly><script type="application/ld+json">' + JSON.stringify({name: title, releasedEvent: [{'@type': 'PublicationEvent', startDate: String(year)}]}) + '</script></head><body class="film" data-tmdb-type="movie" data-tmdb-id="' + tmdb + '"></body></html>';
const add = (lid, slug, tmdb, title, year, html) => {
  site.set(lid, {slug, html: html || pageHtml(lid, slug, tmdb, title, year)});
  movies.set(tmdb, JSON.stringify({id: Number(tmdb), title, original_title: title, release_date: year + '-05-01'}));
};
let fetchHook = null;
const fetchImpl = async url => {
  url = String(url); calls.push(url);
  if (fetchHook) {const hooked = fetchHook(url); if (hooked) return hooked;}
  const boxd = /^https:\/\/boxd\.it\/([A-Za-z0-9]+)$/.exec(url);
  if (boxd) {const item = site.get(boxd[1]); return item ? http(301, '', {location: 'https://letterboxd.com/film/' + item.slug + '/'}) : http(404, '');}
  const film = /^https:\/\/letterboxd\.com\/film\/([a-z0-9-]+)\/$/.exec(url);
  if (film) {const item = [...site.values()].find(entry => entry.slug === film[1]); return item ? http(200, item.html) : http(404, '');}
  const tm = /api\.themoviedb\.org\/3\/movie\/(\d+)/.exec(url);
  if (tm && movies.has(tm[1])) return http(200, movies.get(tm[1]));
  return http(404, '');
};
const fetchCalls = () => calls.filter(url => url.includes('boxd.it') || url.includes('themoviedb')).length;
const atNow = () => new Date().toISOString();

const source=fs.readFileSync(workerBundle().index,'utf8').replace(/^export default /m,'globalThis.__default=').replace(/^export \{[^}]*\};?/gm,'').replace(/^export (const|async function|function|class) /gm,'$1 ').replace(/^import .*$/gm,'');
const ctx=vm.createContext({URL,URLSearchParams,TextEncoder,TextDecoder,Uint8Array,AbortSignal,AbortController,crypto:webcrypto,structuredClone,console:{log(){},warn(){},error(){}},Response,Request,Headers,setTimeout,clearTimeout,atob,btoa,fetch:()=>{throw new Error('no network');}});
vm.runInContext(source,ctx);
const Facts=vm.runInContext('LetterboxdFacts',ctx),D1=vm.runInContext('LetterboxdAdmissionD1',ctx),Candidates=vm.runInContext('LetterboxdRatedCandidates',ctx);
const world = file => ({DB: d1Standin(file), BUCKET: bucket, TMDB_API_READ_ACCESS_TOKEN: 'fixture-token'});
const SHA = 'd'.repeat(64);
const KEY = 'letterboxd/imports/' + SHA + '/rated-candidates.json';
const candidateDoc = (code, name, year, extra = {}) => ({schemaVersion: 1, archiveSha256: SHA, generatedAt: '2026-12-08T09:00:00.000Z', candidates: {[code]: {code, state: 'pending', reason: null, rating: 4, observedAt: '2026-12-08T09:00:00.000Z', name, year, historicalTmdb: null, tmdb: null, chunk: 0, registeredAt: '2026-12-08T09:00:00.000Z', enrichment: null, ...extra}}, checkpoint: {cursor: null, stopped: null}});
const claimsOf = (file, filmId) => rows(file, "SELECT scheme,value,trusted,conflicting FROM film_external_id WHERE film_id='" + filmId + "' ORDER BY scheme").map(r => [r.scheme, r.value, r.trusted, r.conflicting]);


import {markerSql} from './personal-facts-support.mjs';
import * as PersonalStageC from '../src/personal-stage-c-route.js';

const CARRIER=fs.readFileSync('migrations/staged/personal-stage-c-fields.sql','utf8');
const manifestRow="INSERT INTO personal_documents_manifest (manifest_id,schema_version,complete,document_count,inventory_sha256,rev,created_at) VALUES ('m',1,1,0,'"+EMPTY_MANIFEST.inventorySha256+"',1,'"+STAMP+"');";
const RULES={eligibleTypes:['video.movie'],idBlockMarker:'<section class="film-ids">'};
// `movie` and `tv` name a TMDB id on the page; `none` proves (under the test rules) that the page names none.
const kindPage=(lid,kind)=>'<html><head><link rel="canonical" href="https://letterboxd.com/film/'+lid.toLowerCase()+'/"><link rel="shortlink" href="https://boxd.it/'+lid+'"><meta property="og:type" content="video.movie"><meta property="og:title" content="Fixture (1999)"><script type="application/ld+json">'
 +JSON.stringify({name:'Fixture',releasedEvent:[{'@type':'PublicationEvent',startDate:'1999'}]})+'</script></head><body class="film"'+(kind==='none'?'><section class="film-ids"></section>':' data-tmdb-type="'+kind+'" data-tmdb-id="900001">')+'</body></html>';
const pagesOf=(lid,kind,{down=false,during=null}={})=>async url=>{
 url=String(url);
 if(url==='https://boxd.it/'+lid)return http(301,'',{location:'https://letterboxd.com/film/'+lid.toLowerCase()+'/'});
 if(url==='https://letterboxd.com/film/'+lid.toLowerCase()+'/'){if(during){const run=during;during=null;run();}return down?http(503,''):http(200,kindPage(lid,kind));}
 if(url.startsWith('https://api.themoviedb.org/3/tv/900001'))return http(200,JSON.stringify({id:900001,name:'Fixture',original_name:'Fixture',first_air_date:'1999-05-01'}));
 if(url.startsWith('https://api.themoviedb.org/3/movie/900001'))return http(200,JSON.stringify({id:900001,title:'Fixture',original_title:'Fixture',release_date:'1999-05-01'}));
 return http(404,'');
};
const LID='Aa1';
async function stageWorld({columns=true,onBatch=null}={}){
 const file=fresh();
 sqlite(file,markerSql('A')+markerSql('C')+manifestRow+(columns?CARRIER:''));
 const env=world(file);
 if(onBatch){const db=env.DB;env.DB={...db,prepare:sql=>{const statement=db.prepare(sql);return Object.assign(statement,{text:sql});},batch:async list=>{onBatch(list.map(item=>String(item.text||item.sql||'')),file);return db.batch(list);}};}
 assert.deepEqual([...(await Candidates.registerCandidates(env,{sha:SHA,generatedAt:'2026-12-08T09:00:00.000Z',chunk:0,rows:[{code:LID,state:'pending',reason:'unmatched',rating:4,name:'Fixture',year:1999,historicalTmdb:null,disposition:'pending'}]})).added],[LID]);
 return {file,env,
  row:()=>rows(file,"SELECT * FROM personal_rated_candidate WHERE code='"+LID+"'")[0],
  read:async()=>(await Candidates.readDoc(env,KEY)).value.candidates[LID],
  facts:()=>rows(file,'SELECT film_id,kind,value FROM personal_fact ORDER BY film_id,kind').map(item=>[item.film_id,item.kind,item.value].join(' ')),
  step:(kind,options={},extra={})=>Candidates.identityStep(env,{sha:SHA,fetchImpl:pagesOf(LID,kind,options),lidOnlyRules:RULES,...extra})};
}

// Before the carrier is applied the step starts nothing: no fetch, no write, the row stays as registered.
{
 const w=await stageWorld({columns:false}),before=w.row();
 assert.equal((await w.read()).code,undefined);
 let fetched=0;
 const out=await Candidates.identityStep(w.env,{sha:SHA,fetchImpl:async()=>{fetched++;return http(404,'');},lidOnlyRules:RULES});
 assert.deepEqual([out.pending,out.remaining,fetched],[false,0,0],JSON.stringify(out));
 assert.deepEqual(w.row(),before);assert.deepEqual(w.facts(),[]);
 // An explicit code is no way around it: the row would collide with itself and be written as same_title_year.
 const named=await Candidates.identityStep(w.env,{sha:SHA,code:LID,fetchImpl:async()=>{fetched++;return http(404,'');},lidOnlyRules:RULES});
 assert.deepEqual([named.error,fetched],['not_eligible',0],JSON.stringify(named));
 assert.deepEqual(w.row(),before);assert.deepEqual(w.facts(),[]);
}

// With the columns: a movie, a Film without a TMDB id and a TV Film each reach `verified` with both facts.
for(const [kind,film] of [['movie','film:tmdb:900001'],['none','film:lb:Aa1'],['tv','film:tmdb_tv:900001']]){
 const w=await stageWorld();
 const out=await w.step(kind);
 assert.equal(out.verified,true,kind+JSON.stringify(out));
 assert.deepEqual(w.facts(),[film+' rating 4',film+' watched 1'],kind);
 const stored=await w.read();
 assert.equal(stored.state,'verified',kind);
 assert.equal(stored.scheme,kind==='tv'?'tmdb_tv':undefined,kind);
 if(kind!=='none')assert.equal(stored.evidenceDue,false,kind);
 if(kind==='movie')assert.ok(stored.unifiedProof?.root,'the unified proof round-trips');
 assert.equal((await w.step(kind)).pending,false,kind+': nothing is left');
}

// A source that cannot be read: the sixth failure parks the row for 48 hours, and the parked time holds it back.
{
 const w=await stageWorld();
 sqlite(w.file,"UPDATE personal_rated_candidate SET state='admitting',intended_tmdb='900001',film_path='/film/aa1/',source_attempts=5 WHERE code='"+LID+"'");
 const out=await w.step('movie',{down:true});
 assert.equal(out.reason,'source_unavailable',JSON.stringify(out));
 assert.equal(w.row().source_attempts,6);assert.ok(Date.parse(w.row().source_retry_at)>Date.now()+47*3600000);
 const again=await w.step('movie',{down:true});
 assert.equal(again.waiting,true,JSON.stringify(again));assert.equal(again.retryAt,w.row().source_retry_at);assert.equal(w.row().source_attempts,6);
 assert.deepEqual(w.facts(),[]);
}

// The owner retry: the reason list and the retry record survive the row.
{
 const w=await stageWorld();
 sqlite(w.file,"UPDATE personal_rated_candidate SET state='needs_review',reason='shortlink_missing',reasons_json='[\"shortlink_missing\"]' WHERE code='"+LID+"'");
 assert.deepEqual([...(await w.read()).reasons],['shortlink_missing']);assert.equal((await w.read()).reasonKind,'page_incomplete');
 const item=await w.read(),expected={[LID]:{state:item.state,reason:item.reason,fingerprint:[item.state,item.reason,item.observedAt,item.registeredAt].join('|'),observedAt:item.observedAt,registeredAt:item.registeredAt}};
 const retried=await Candidates.retryCandidates(w.env,{sha:SHA,codes:[LID],expected});
 assert.equal(retried.outcomes[0].outcome,'written',JSON.stringify(retried));
 const row=await w.read();
 assert.deepEqual([row.state,row.retryOf,row.previousReason,row.reasons],['pending','shortlink_missing','shortlink_missing',undefined]);
 assert.ok(row.retriedAt);
 assert.equal((await Candidates.retryCandidates(w.env,{sha:SHA,codes:[LID],expected})).outcomes[0].outcome,'already_applied');
 assert.equal((await w.step('movie')).verified,true);
}

// No fact is written when the row is replaced under the check, when it is replaced or its ownership is lost just before the fact batch, or when stage C closes.
const REPLACE="UPDATE personal_rated_candidate SET rating=2,observed_at='2026-12-09T09:00:00.000Z',rev=rev+1 WHERE code='Aa1';";
const CLOSE="UPDATE personal_stage SET state='held' WHERE stage='C';";
const LOSE="UPDATE film_external_id SET conflicting=1 WHERE scheme='letterboxd' AND value='Aa1';";
for(const [name,change] of [['replaced',"DELETE FROM personal_rated_candidate WHERE code='Aa1';"],['closed',CLOSE]])for(const kind of ['movie','none','tv']){
 const w=await stageWorld();
 await w.step(kind,{during:()=>sqlite(w.file,change)}).catch(error=>assert.ok(error.code||error.message,name));
 assert.deepEqual(w.facts(),[],name+' during the check: '+kind);
}
const MOVIE_LOSE="UPDATE film_external_id SET conflicting=1 WHERE scheme='tmdb' AND value='900001';";
for(const [name,lidChange] of [['replaced',REPLACE],['closed',CLOSE],['ownership lost',LOSE]])for(const kind of ['movie','none','tv']){
 const change=kind==='movie'&&name==='ownership lost'?MOVIE_LOSE:lidChange;
 let armed=true;
 const w=await stageWorld({onBatch:(texts,file)=>{if(armed&&texts.some(text=>/INTO personal_fact /.test(text))){armed=false;sqlite(file,change);}}});
 const out=await w.step(kind).catch(error=>({verified:false,error:error.code}));
 assert.equal(armed,false,name);assert.notEqual(out.verified,true,name+JSON.stringify(out));
 assert.deepEqual(w.facts(),[],name+' before the fact batch: '+kind);
}

// A Diary identity entry round-trips every field through its row; without the columns it reads as before.
const DIARY='letterboxd/facts/scans/diary-identity.json';
const at='2026-12-08T10:00:00.000Z',base={class:'intent',attempts:1,streak:0,queuedAt:at,lastAttemptAt:at,nextAttemptAt:at,route:'ratings_diary'};
const evidence={subject:{kind:'letterboxd_lid',value:'Aa1'},relation:'same_work',object:{kind:'tmdb_movie',value:'900001'},polarity:'asserts',route:'ratings_diary',method:'page_check',sourceRoot:'a'.repeat(64),sourceRef:'diary:Aa1',observedAt:at};
const entries={
 lk:{reason:'linking',evidenceDue:true,tmdb:'900001',pendingEvidence:evidence,...base},
 ca:{reason:'deferred',...base,class:'not_now',intent:{tmdb:'900001',evidenceDue:true},admissionEnvelope:{v:1,pair:{tmdb:'900001',lid:'ca',title:'Фильм',year:1999},evidence,source:null}},
 lo:{reason:'lid_only_intent',...base,kind:'lid_only',proofDigest:'b'.repeat(64)},
 lc:{reason:'deferred',...base,class:'not_now',lidIntent:{proofDigest:'c'.repeat(64)}},
};
for(const columns of [true,false]){
 const file=fresh();sqlite(file,markerSql('C')+(columns?CARRIER:''));
 const env=world(file);
 const saved=await PersonalStageC.putOwned(env,DIARY,null,{schemaVersion:1,films:entries,backlog:{}});
 assert.ok(saved.saved,JSON.stringify(saved));
 const read=(await PersonalStageC.readOwned(env,DIARY)).value.films;
 const form=await PersonalStageC.storedDiaryForm(env);
 for(const [lid,entry] of Object.entries(entries)){
  assert.deepEqual(read[lid],form(entry),lid);
  if(columns)assert.deepEqual(read[lid],entry,lid);
  else for(const name of ['evidenceDue','pendingEvidence','intent','admissionEnvelope','lidIntent','proofDigest','kind'])assert.equal(read[lid][name],undefined,lid+' '+name);
 }
 const same=await PersonalStageC.putOwned(env,DIARY,(await PersonalStageC.readOwned(env,DIARY)).etag,{schemaVersion:1,films:read,backlog:{}});
 assert.ok(same.saved);
 assert.deepEqual(rows(file,'SELECT MAX(rev) AS rev FROM personal_diary_identity'),[{rev:1}],'an unchanged entry is not rewritten');
}

// AIR-951: the Monitor on the row-backed Stage C document. The rows hold no `lastCheckAt`, so an answered check must be read from the facts that survive: a resolved ledger row or a charged entry.
{
 const file=fresh();sqlite(file,markerSql('C')+CARRIER);
 const env=world(file),monitorAt=Date.parse('2026-12-09T12:00:00.000Z'),hoursAgo=hours=>new Date(monitorAt-hours*3600000).toISOString();
 const Monitor=vm.runInContext('Monitor',ctx),Policy=vm.runInContext('MonitorPolicy',ctx),Sync=vm.runInContext('LetterboxdSync',ctx);
 const readModel=Sync.readModel;Sync.readModel=async()=>({mode:'cloudflare'});
 const judge=async()=>{const facts=await Monitor.collect(env,monitorAt,null),check=facts.letterboxd.identityCheck;
  return {check,stale:Policy.evaluateLetterboxd(facts.letterboxd,monitorAt).issues.some(issue=>issue.key==='letterboxd_identity_check_stale')};};
 const waiting={reason:'deferred',class:'not_now',attempts:0,streak:0,queuedAt:hoursAgo(30),lastAttemptAt:hoursAgo(30),nextAttemptAt:hoursAgo(30)};
 await Facts.updateDiaryIdentity(env,{set:{wait1:waiting},checkedAt:hoursAgo(1)});
 let seen=await judge();
 assert.equal((await Facts.readDiaryIdentity(env)).lastCheckAt,undefined,'the rows do not keep lastCheckAt');
 assert.deepEqual([seen.check.work,seen.stale],[1,true],'no surviving answer: waiting work older than 24 h alerts');
 const ledgerRow=(lid,state,at)=>sqlite(file,"INSERT INTO watchlist_admission_pending (lid,first_seen_snapshot_id,first_seen_version,state,attempts,next_retry_at,last_reason,resolved_by,updated_at) VALUES ('"+lid+"','pruned',1,'"+state+"',0,NULL,NULL,"+(state==='resolved'?"'identity:900001'":'NULL')+",'"+at+"')");
 ledgerRow('old','resolved',hoursAgo(25));ledgerRow('dismissed','terminal',hoursAgo(1));
 seen=await judge();assert.deepEqual([seen.check.lastCheckAt,seen.stale],[hoursAgo(25),true],'an old success and a fresh owner dismissal are no progress');
 ledgerRow('done','resolved',hoursAgo(1));
 seen=await judge();assert.deepEqual([seen.check.lastCheckAt,seen.stale],[hoursAgo(1),false],'a resolved Watchlist row is an answered check: '+JSON.stringify(seen.check));
 await Facts.updateDiaryIdentity(env,{set:{gone1:{...waiting,reason:'not_found',class:'gone',attempts:1,lastAttemptAt:hoursAgo(0.5),nextAttemptAt:hoursAgo(-12)}}});
 seen=await judge();assert.deepEqual([seen.check.lastCheckAt,seen.stale],[hoursAgo(0.5),false],'the newest of the two sources wins');
 Sync.readModel=readModel;
}

console.log('letterboxd-rated-stage-c: ok');
