import {sql} from './prediction-d1-flow-lib.mjs';
// AIR-1190, ADR 0305 (amendment of 2026-12-26): the owner replaces the TMDB id of a Film stopped as not found. Real migrated schema, injected responses, no network. The id pairs are the acceptance cases of the card.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import * as S from '../src/catalog-enrichment-store.js';
import * as PR from '../src/catalog-enrichment-producer.js';
import crypto from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {workerBundle} from './worker-bundle.mjs';
import {catalogCanonicalFilmFromD1} from '../src/canonical-catalog-reader.js';
import {res,tools,movie,lbPage} from './catalog-enrichment-fixtures.mjs';
import {migratedCopy} from './schema-template.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-tmdb-replace-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const run=(file,text)=>{const r=sqlite(file,text);assert.equal(r.status,0,r.stderr+' '+text);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
// The replacement and the card check run as the BUILT Worker bundle holds them.
const bundle=workerBundle();
fs.copyFileSync(bundle.workflow,path.join(root,'workflow-entry.js'));
fs.writeFileSync(path.join(root,'index.js'),fs.readFileSync(bundle.index,'utf8')+'\nexport {FilmTmdbReplace, FilmLetterboxdCheck, catalogAttentionFilms, FilmAdmissionUnified, LetterboxdAdmissionD1, IdentityEvidence};\n');
const {default:worker,FilmTmdbReplace:R,FilmLetterboxdCheck:LB,catalogAttentionFilms,FilmAdmissionUnified:FA,LetterboxdAdmissionD1:LD,IdentityEvidence:IE}=await import(pathToFileURL(path.join(root,'index.js')).href);
const template=path.join(root,'template.sqlite');
migratedCopy(template);
run(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:01.000Z');";
const T='2026-11-26T10:00:00.000Z';
const at=s=>new Date(Date.parse(T)+s*1000).toISOString();
let n=0;
// One stopped Film: its anchors checked and every part row created, then stopped as not found, as after 20 answers.
async function stopped({old='494058',lid=null,seed=''}={}){
 const file=path.join(root,'w-'+(n++)+'.sqlite'),FILM='film:tmdb:'+old;
 fs.copyFileSync(template,file);
 for(const text of [VERIFY,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1","UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1",BASELINE])run(file,text);
 run(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${FILM}',2,'tmdb:${old}','Kept','${T}');INSERT INTO film_external_id VALUES ('${FILM}','tmdb','${old}',1,0,NULL);`+(lid?`INSERT INTO film_external_id VALUES ('${FILM}','letterboxd','${lid}',1,0,NULL);`:'')+'DELETE FROM enrichment_signal;');
 const env={DB:d1Standin(file)};
 run(file,`INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'${T}');INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('present','${FILM}','','',1,'pending','${T}') ON CONFLICT DO NOTHING;`);
 const generation=rows(file,'SELECT generation FROM catalog_enrichment_control')[0].generation;
 const lease=await S.acquireLease(env,{leaseId:'lease-'+n+'-aaaaaaaa',now:T});
 const [signal]=await S.runnableSignals(env,{now:at(1)});
 assert.equal((await S.consumeSignal(env,{signal,generation,leaseId:lease.leaseId,now:at(1)})).consumed,true);
 const w={file,env,FILM,old,generation,leaseId:lease.leaseId};
 const up=upstream({old,lid});
 assert.equal((await step(w,up,10)).state,'replan');
 await step(w,up,11);
 run(file,"UPDATE catalog_enrichment_state SET status='needs_attention',reason='not_found_stopped',failure_class='repairable',failure_signature='not_found',failures=20,retry_at=NULL WHERE part<>'film' AND source<>'letterboxd'");
 if(seed)run(file,seed.replaceAll('$F',FILM)+';DELETE FROM enrichment_signal');
 return w;
}
const step=(w,fetchImpl,seconds)=>PR.processFilm(w.env,{filmId:w.FILM,leaseId:w.leaseId,generation:w.generation,now:at(seconds),tools,fetchImpl,env:w.env});
// TMDB knows the new ids and nothing under the old one; the Letterboxd page still names the old id.
function upstream({old,lid=null,title='Kept',pageTmdb=old,tmdb=null,during=null}={}){
 const calls=[];
 const impl=async url=>{
  url=String(url);calls.push(url);
  if(url.startsWith('https://boxd.it/'))return res(301,'',{location:'https://letterboxd.com/film/the-matrix/'});
  if(url.startsWith('https://letterboxd.com/film/'))return res(200,lbPage({tmdb:[pageTmdb]}).replace('boxd.it/abc','boxd.it/'+lid));
  const id=/^https:\/\/api\.themoviedb\.org\/3\/movie\/(\d+)/.exec(url)?.[1];
  if(id){
   during?.();
   if(tmdb==='outage')return res(503);
   if(id===old||id==='999999999')return res(404,'{}');
   return res(200,JSON.stringify(movie({id:Number(id),original_title:title,title})));
  }
  if(url.startsWith('https://api.themoviedb.org/'))return res(404,'{}');
  if(url.startsWith('https://query.wikidata.org/'))return res(200,JSON.stringify({results:{bindings:[]}}));
  throw new Error('unexpected '+url);
 };
 impl.calls=calls;
 return impl;
}
const claims=w=>rows(w.file,'SELECT film_id,scheme,value,trusted FROM film_external_id ORDER BY film_id,scheme,value').map(r=>[r.film_id,r.scheme,r.value,r.trusted].join(' '));
const snapshot=w=>JSON.stringify([claims(w),rows(w.file,'SELECT * FROM canonical_revision ORDER BY kind,id'),rows(w.file,'SELECT * FROM film ORDER BY id')]);
const preview=(w,input,up=upstream({old:w.old}))=>R.previewTmdbReplace(w.env,w.FILM,{input,fetchImpl:up});
async function replace(w,to,{up=upstream({old:w.old}),from=w.old,revision=null}={}){
 const seen=revision??Number(rows(w.file,`SELECT revision FROM canonical_revision WHERE kind='film' AND id='${w.FILM}'`)[0]?.revision??0);
 return R.replaceTmdbId(w.env,w.FILM,{from,to,revision:seen,fetchImpl:up,now:()=>at(20)});
}

assert.deepEqual([R.parseTmdbInput(' 1889702 '),R.parseTmdbInput('https://www.themoviedb.org/movie/1889702-selfie?language=ru'),R.parseTmdbInput('themoviedb.org/movie/5/'),R.parseTmdbInput('https://www.themoviedb.org/tv/49426'),R.parseTmdbInput('https://example.com/movie/5'),R.parseTmdbInput('0'),R.parseTmdbInput('tt123')],
 [{id:'1889702'},{id:'1889702'},{id:'5'},{reason:'series'},{reason:'bad_input'},{reason:'bad_input'},{reason:'bad_input'}]);

const missingOnPanel=async w=>(await catalogAttentionFilms(w.env)).films.find(film=>film.filmId===w.FILM)?.missingTmdbId??null;

// The three acceptance cases: the same film.id takes the new id; ratings and history stay; the old address opens it; core, credits and localization of TMDB and Wikidata reopen; the old id is not asked again.
for(const [old,next] of [['1370704','1168720'],['494058','1889702'],['1382341','1300891']]){
 const w=await stopped({old,seed:"INSERT INTO personal_stage (stage,state,generation,flip_generation,updated_at) VALUES ('A','open',1,1,'"+T+"');INSERT INTO personal_fact (film_id,kind,value,observed_at,source,source_key,observation_id,rev,updated_at) VALUES ('$F','rating',4,'"+T+"','owner','owner:x','"+'a'.repeat(64)+"',1,'"+T+"')"});
 assert.deepEqual(await R.readTmdbReplace(w.env,w.FILM),{state:'stopped',tmdbId:old,failures:20});
// ADR 0311: a removed Film offers no other id; restored, the card is back. (A second world, so this one keeps its history.)
{
 const exec=text=>sql(w.file,text);
 exec("INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) VALUES ('rm','"+w.FILM+"','remove',NULL,'site','2026-12-26T12:00:00.000Z')");
 assert.deepEqual(await R.readTmdbReplace(w.env,w.FILM),{state:'none'});
 exec("INSERT INTO film_catalog_removal_decision (request_id,film_id,kind,supersedes_seq,origin,recorded_at) SELECT 'rs',film_id,'restore',seq,'site','2026-12-26T12:00:00.000Z' FROM film_removed");
 assert.equal((await R.readTmdbReplace(w.env,w.FILM)).state,'stopped');
}
 assert.equal(await missingOnPanel(w),old);
 const before=snapshot(w);
 // the title does not match: a warning, never a refusal, and the preview writes nothing
 const found=await preview(w,'https://www.themoviedb.org/movie/'+next,upstream({old,title:'Другое название'}));
 assert.deepEqual([found.result,found.from,found.to,found.match.title,found.match.year],['found',old,next,'differs','unknown']);
 assert.equal(snapshot(w),before);
 assert.deepEqual(await replace(w,next),{result:'replaced',from:old,to:next});
 // before enrichment runs the stopped row is still there, but it is about the old id: the card, the panel and a second press do not treat the new id as missing
 assert.equal(rows(w.file,"SELECT status FROM catalog_enrichment_state WHERE part='core' AND source='tmdb'")[0].status,'needs_attention');
 assert.deepEqual(await R.readTmdbReplace(w.env,w.FILM),{state:'none'});
 assert.equal((await missingOnPanel(w)),null);
 assert.deepEqual(await replace(w,'801',{from:next}),{result:'refused',reason:'changed'});
 assert.equal(claims(w).some(row=>row.endsWith('tmdb_dead '+next+' 0')),false);
 assert.deepEqual(claims(w),[w.FILM+' tmdb '+next+' 1',w.FILM+' tmdb_dead '+old+' 0']);
 assert.equal(rows(w.file,'SELECT canonical_identity AS c FROM film')[0].c,'tmdb:'+next);
 assert.equal(rows(w.file,`SELECT value FROM personal_fact WHERE film_id='${w.FILM}'`)[0].value,4);
 const opened=await catalogCanonicalFilmFromD1(w.env,old);
 assert.deepEqual([opened.state,opened.film.tmdbId],['found',next]);
 const up=upstream({old});
 assert.equal((await step(w,up,30)).state,'replan');
 const reopened=rows(w.file,"SELECT part,source,status,failures FROM catalog_enrichment_state WHERE part NOT IN ('film','release') AND source<>'letterboxd' ORDER BY part,source");
 assert.deepEqual(reopened.map(r=>[r.part,r.source,r.status,r.failures].join(' ')),['core tmdb due 0','credits tmdb due 0','localization tmdb due 0','localization wikidata due 0']);
 await step(w,up,31);
 assert.equal(rows(w.file,"SELECT status FROM catalog_enrichment_state WHERE part='core' AND source='tmdb'")[0].status,'complete');
 assert.equal(up.calls.some(url=>url.includes('/movie/'+old)),false);
 assert.deepEqual(await R.readTmdbReplace(w.env,w.FILM),{state:'none'});
}

// A new id that really is missing stops again after enrichment reopened the Film, and can then be replaced.
{
 const w=await stopped();
 await replace(w,'800');
 await step(w,upstream({old:w.old}),30);
 run(w.file,"DELETE FROM enrichment_signal;UPDATE catalog_enrichment_state SET status='needs_attention',reason='not_found_stopped',failures=20 WHERE part='core' AND source='tmdb'");
 assert.deepEqual(await R.readTmdbReplace(w.env,w.FILM),{state:'stopped',tmdbId:'800',failures:20});
}

// Every refusal is typed and writes nothing.
{
 const w=await stopped({seed:"INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:tmdb:700',2,'Held','"+T+"');INSERT INTO film_external_id VALUES ('film:tmdb:700','tmdb','700',1,0,NULL);INSERT INTO film_external_id VALUES ('film:tmdb:700','tmdb_dead','701',0,0,NULL)"});
 const before=snapshot(w);
 for(const [input,reason,up] of [['нет','bad_input'],['https://www.themoviedb.org/tv/49426','series'],[w.old,'same_id'],['700','taken'],['701','removed_id'],['999999999','not_found'],['800','tmdb_unavailable',upstream({old:w.old,tmdb:'outage'})]]){
  const answer=await preview(w,input,up);
  assert.deepEqual([answer.result,answer.reason],['refused',reason],input);
  if(reason==='taken')assert.equal(answer.other.filmId,'film:tmdb:700');
  if(/^\d+$/.test(input))assert.equal((await replace(w,input,{up:up??upstream({old:w.old})})).reason,reason,input);
  assert.equal(snapshot(w),before,input);
 }
 // what the owner saw no longer holds
 assert.equal((await replace(w,'800',{revision:99})).reason,'changed');
 assert.equal((await replace(w,'800',{from:'1'})).reason,'changed');
 assert.equal(snapshot(w),before);
}
// Outside the scope: named, and nothing is asked of TMDB.
for(const [seed,why] of [
 ["INSERT INTO film_external_id VALUES ('$F','tmdb','604',0,0,NULL)",'claims_not_single'],
 ["UPDATE film SET canonical_identity='tmdb:604' WHERE id='$F'",'canonical_identity_differs'],
]){
 const w=await stopped({seed}),up=upstream({old:w.old});
 assert.deepEqual(await preview(w,'800',up),{result:'refused',reason:'unavailable_for_film',why});
 assert.equal(up.calls.length,0);
}
// A Film that is not stopped is not offered.
{
 const w=await stopped({seed:"UPDATE catalog_enrichment_state SET status='due',reason=NULL WHERE part='core' AND source='tmdb'"});
 assert.deepEqual(await R.readTmdbReplace(w.env,w.FILM),{state:'none'});
 assert.equal((await replace(w,'800')).reason,'changed');
}
// The conditions are checked again inside the batch: what changes while TMDB answers refuses the whole write.
for(const [change,reason] of [
 ["INSERT INTO film_external_id VALUES ('$F','tmdb_tv','5',0,0,NULL)",'changed'],
 ["UPDATE catalog_enrichment_state SET status='due',reason=NULL WHERE part='core' AND source='tmdb'",'changed'],
 ["INSERT INTO film (id,contract_version,updated_at) VALUES ('film:tmdb:800',2,'"+T+"')",'changed'],
 ["INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('anchor_changed','$F','','',1,'pending','"+T+"')",'changed'],
]){
 const w=await stopped();
 let done=false;
 const up=upstream({old:w.old,during:()=>{if(!done){done=true;run(w.file,change.replaceAll('$F',w.FILM));}}});
 assert.equal((await replace(w,'800',{up})).reason,reason,change);
 assert.equal(claims(w).some(row=>row.includes(' tmdb 800 ')||row.includes('tmdb_dead')),false,change);
}
// An identity the owner confirmed earlier is replaced by the new choice.
{
 const w=await stopped({seed:"INSERT INTO film_dimension (film_id,dimension,status,attempts,next_action,updated_at) VALUES ('$F','identity','reviewed',0,'none','"+T+"')"});
 assert.equal((await preview(w,'800')).ownerHeld,true);
 assert.equal((await replace(w,'800')).result,'replaced');
}
// A Letterboxd claim is allowed; its page still naming the old id neither blocks the Film nor takes the choice back.
{
 const w=await stopped({lid:'abc'});
 assert.equal((await replace(w,'800')).result,'replaced');
 const up=upstream({old:w.old,lid:'abc'});
 assert.equal((await step(w,up,30)).state,'replan');
 for(let i=31;i<35;i++)await step(w,up,i);
 assert.equal(up.calls.some(url=>url.includes('letterboxd.com/film/')),true,'the page is read');
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM catalog_enrichment_state WHERE status='identity_disagreement'")[0].n,0);
 assert.equal(rows(w.file,"SELECT status FROM catalog_enrichment_state WHERE part='core' AND source='tmdb'")[0].status,'complete');
 assert.deepEqual(claims(w),[w.FILM+' letterboxd abc 1',w.FILM+' tmdb 800 1',w.FILM+' tmdb_dead '+w.old+' 0']);
 // «Это не тот фильм» on the same page: the page names this Film, nothing moves
 const before=snapshot(w);
 assert.deepEqual(await LB.checkLetterboxdFilm(w.env,w.FILM,{fetchImpl:upstream({old:w.old,lid:'abc'}),tools}),{result:'correct'});
 assert.equal(snapshot(w),before);
}
// A Film from a Letterboxd import (Diary, Watchlist, ratings): its admission record moves with the id, in the same batch.
const admitted=(film,tmdb,lid)=>`INSERT INTO film_rated_admission (film_id,tmdb,source_code,archive_sha256,title,year,receipt_key,receipt_film_key,verified_at,request_id,updated_at) VALUES ('${film}','${tmdb}','${lid}','${'e'.repeat(64)}','Kept',1999,'d1','tmdb_${tmdb}','${T}','r-${lid}','${T}')`;
const admissionRows=w=>rows(w.file,'SELECT film_id,tmdb,source_code,receipt_film_key FROM film_rated_admission ORDER BY film_id').map(r=>[r.film_id,r.tmdb,r.source_code,r.receipt_film_key].join(' '));
const everything=w=>JSON.stringify([claims(w),admissionRows(w),rows(w.file,'SELECT * FROM film ORDER BY id'),rows(w.file,'SELECT * FROM film_alias ORDER BY film_id,kind,value'),rows(w.file,'SELECT * FROM canonical_revision ORDER BY kind,id')]);
{
 const w=await stopped({lid:'abc',seed:admitted('$F','494058','abc')});
 assert.equal((await R.readTmdbReplace(w.env,w.FILM)).state,'stopped');
 assert.deepEqual(await replace(w,'800'),{result:'replaced',from:w.old,to:'800'});
 assert.deepEqual(admissionRows(w),[w.FILM+' 800 abc tmdb_800'],'the record names the new id');
 assert.deepEqual(claims(w),[w.FILM+' letterboxd abc 1',w.FILM+' tmdb 800 1',w.FILM+' tmdb_dead '+w.old+' 0']);
 // Later Diary and Watchlist admissions of a page that still names the old id: refused, nothing is written, no second Film, no way back.
 run(w.file,"UPDATE letterboxd_admission_authority SET mode='closed',generation=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='"+T+"'");
 const before=everything(w);
 const now=()=>new Date().toISOString();
 const evidence=await IE.planIdentityEvidence({subject:{kind:'letterboxd_lid',value:'abc'},relation:'same_work',object:{kind:'tmdb_movie',value:w.old},polarity:'asserts',route:'ratings_diary',method:'page_check',sourceRoot:'e'.repeat(64),sourceRef:'check:abc',observedAt:T});
 const unified=await FA.admitUnified(w.env,{pair:{lid:'abc',tmdb:w.old,kind:'page_check',proofDigest:'e'.repeat(64),title:'Kept',year:1999},evidence,now});
 assert.deepEqual([unified.outcome,unified.reason],['conflict','tmdb_retired'],JSON.stringify(unified));
 const older=await LD.admitVerifiedFilm(w.env,{kind:'lid',lid:'abc',receipt:{tmdb:w.old,archiveSha256:'e'.repeat(64),title:'Kept',year:1999},evidence:null,now});
 assert.deepEqual([older.outcome,older.reason],['held','retired_tmdb_id'],JSON.stringify(older));
 assert.equal(everything(w),before);
 // a page that already names the new id is the admitted pair
 const present=await LD.planAdmissionD1(w.env,{tmdb:'800',sourceCode:'abc'});
 assert.deepEqual([present.outcome,present.id],['present',w.FILM]);
 const plan=await FA.planUnifiedAdmission(w.env,{tmdb:'800',lid:'abc'});
 assert.deepEqual([plan.id,plan.add],[w.FILM,[]],JSON.stringify(plan));
}
// The admission record refuses in three ways, and an unfinished import chunk in a fourth; nothing is written.
const chunk=(film,tmdb)=>`INSERT INTO personal_import_intent VALUES ('${'a'.repeat(64)}',0,'${'b'.repeat(64)}','${T}','archive_name',1,'${T}');INSERT INTO personal_import_chunk_item (archive_sha256,chunk_no,lid,tmdb,admit,film_id,verdict,planned_json,item_digest,state,rev,updated_at) VALUES ('${'a'.repeat(64)}',0,'abc','${tmdb}',0,'${film}',NULL,'{}','${'c'.repeat(64)}','applied',1,'${T}')`;
for(const [seed,why] of [[admitted('$F','604','abc'),'rated_admission_differs'],[chunk('$F','494058'),'import_in_progress']]){
 const w=await stopped({seed}),before=everything(w);
 assert.deepEqual(await R.readTmdbReplace(w.env,w.FILM),{state:'blocked',tmdbId:w.old,failures:20,reason:why});
 assert.deepEqual(await replace(w,'800'),{result:'refused',reason:'unavailable_for_film',why});
 assert.equal(everything(w),before);
}
{
 const w=await stopped({seed:admitted('$F','494058','abc')+";INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:other',2,'Other','"+T+"');"+admitted('film:other','800','zzz')}),before=everything(w);
 const answer=await replace(w,'800');
 assert.deepEqual([answer.reason,answer.other.filmId],['taken','film:other']);
 assert.equal(everything(w),before);
}
// A sealed chunk does not block.
{
 const w=await stopped({seed:chunk('$F','494058')+";INSERT INTO personal_import_receipt VALUES ('"+'a'.repeat(64)+"',0,'"+'b'.repeat(64)+"','"+T+"',1,0)"});
 assert.equal((await replace(w,'800')).result,'replaced');
}
// What appears while TMDB answers refuses the whole batch, the claim included.
for(const change of [
 "INSERT INTO film (id,contract_version,updated_at) VALUES ('film:other',2,'"+T+"');"+admitted('film:other','800','zzz'),
 "UPDATE film_rated_admission SET tmdb='604',receipt_film_key='tmdb_604' WHERE film_id='$F'",
 chunk('$F','494058'),
]){
 const w=await stopped({seed:admitted('$F','494058','abc')});
 let done=false;
 const up=upstream({old:w.old,during:()=>{if(!done){done=true;run(w.file,change.replaceAll('$F',w.FILM));}}});
 assert.equal((await replace(w,'800',{up})).reason,'changed',change);
 assert.equal(claims(w).some(row=>row.includes(' tmdb 800 ')||row.includes('tmdb_dead')),false,change);
}
// A page naming a third id is still a disagreement.
{
 const w=await stopped({lid:'abc'});
 await replace(w,'800');
 const up=upstream({old:w.old,lid:'abc',pageTmdb:'12345'});
 for(let i=30;i<35;i++)await step(w,up,i);
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM catalog_enrichment_state WHERE status='identity_disagreement'")[0].n,1);
}
// The route: the read is open to the page, both presses are the owner's only.
{
 const w=await stopped();
 const url='https://iptv.test/api/admin/films/'+encodeURIComponent(w.FILM)+'/tmdb-replace';
 const call=(init,env={...w.env,BUCKET:{}})=>worker.fetch(new Request(url,init),env,{waitUntil(){}});
 assert.deepEqual(await (await call()).json(),{state:'stopped',tmdbId:w.old,failures:20});
 const post=(headers,body,env)=>call({method:'POST',headers,body:JSON.stringify(body)},env);
 assert.equal((await post({},{action:'preview',input:'800'})).status,403);
 assert.equal((await post({Origin:'https://iptv.test','X-IPTV-Admin-Action':'film_tmdb_replace'},{action:'replace'})).status,503,'unconfigured owner authorization is closed');
 const TEAM='https://probe-team.cloudflareaccess.com',AUD='b2'.repeat(32);
 const signing=await crypto.webcrypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
 const jwk={...await crypto.webcrypto.subtle.exportKey('jwk',signing.publicKey),kid:'kid-1',alg:'RS256',use:'sig'};
 const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
 const now=Math.floor(Date.now()/1000),input=encode({alg:'RS256',kid:'kid-1',typ:'JWT'})+'.'+encode({aud:[AUD],email:'owner@example.test',exp:now+300,iat:now,iss:TEAM,sub:'owner'});
 const jwt=input+'.'+Buffer.from(await crypto.webcrypto.subtle.sign('RSASSA-PKCS1-v1_5',signing.privateKey,new TextEncoder().encode(input))).toString('base64url');
 const stub=upstream({old:w.old});
 globalThis.fetch=async target=>String(target)===TEAM+'/cdn-cgi/access/certs'?Response.json({keys:[jwk]}):stub(target);
 const env={...w.env,BUCKET:{},MCP_ACCESS_TEAM_DOMAIN:TEAM,MCP_ACCESS_AUD:'a1'.repeat(32),ADMIN_ACCESS_AUD:AUD,ADMIN_OWNER_EMAIL:'owner@example.test'};
 const headers={Origin:'https://iptv.test','X-IPTV-Admin-Action':'film_tmdb_replace','Cf-Access-Jwt-Assertion':jwt};
 const seen=await (await post(headers,{action:'preview',input:'800'},env)).json();
 assert.equal(seen.result,'found');
 assert.deepEqual(await (await post(headers,{action:'replace',from:seen.from,to:seen.to,revision:seen.revision},env)).json(),{result:'replaced',from:w.old,to:'800',paused:false});
}
console.log('film tmdb replace: ok');
