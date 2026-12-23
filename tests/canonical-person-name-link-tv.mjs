// AIR-1013 (ADR 0283): the name link of a Film admitted as TMDB TV, on the real migrated schema, producer and re-arm operator. TMDB bodies are recorded public responses (tv 8042 and 64099, trimmed); Letterboxd pages are synthetic. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {migratedCopy} from './schema-template.mjs';
import {tools,upstream,lbPage} from './catalog-enrichment-fixtures.mjs';
import * as S from '../src/catalog-enrichment-store.js';
import * as PR from '../src/catalog-enrichment-producer.js';
import * as D from '../src/catalog-enrichment-drain.js';
import * as Op from '../scripts/canonical-person-name-link-rearm-production.mjs';
import {linkFilmCreditNames} from '../src/canonical-person-name-link.js';
import {res} from './catalog-enrichment-fixtures.mjs';
import {mutatePerson} from '../src/canonical-mutations.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-name-link-tv-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr||text);return r;};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:text+';',encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const template=path.join(root,'template.sqlite');
migratedCopy(template);
sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const T='2026-11-26T10:00:00.000Z';
const at=s=>new Date(Date.parse(T)+s*1000).toISOString();
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"+
 "INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'"+T+"');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','"+T+"');";
const FILM='film:3tCe';
let n=0;
const copy=()=>{const file=path.join(root,'w-'+(n++)+'.sqlite');fs.copyFileSync(template,file);sqlite(file,OPEN);return file;};

// ---- the Catalog Enrichment producer world (AIR-605 harness, reduced) ----
async function world({tv='8042',movie=null,extra=''}={}){
 const file=copy();
 sqlite(file,`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${FILM}',2,NULL,'Kept','${T}');INSERT INTO film_external_id VALUES ('${FILM}','letterboxd','abc',1,0,NULL);`+(tv?`INSERT INTO film_external_id VALUES ('${FILM}','tmdb_tv','${tv}',1,0,NULL);`:'')+(movie?`INSERT INTO film_external_id VALUES ('${FILM}','tmdb','${movie.id}',${movie.trusted},0,NULL);`:'')+extra+
  `DELETE FROM enrichment_signal;INSERT INTO catalog_enrichment_control (id,state,generation,revision,updated_at,updated_by) VALUES (1,'inactive',0,1,'${T}','owner');UPDATE catalog_enrichment_control SET state='active',generation=1,revision=2;INSERT INTO catalog_enrichment_scope (scope,activated,enabled,revision,updated_at) VALUES ('rated',1,1,1,'${T}');UPDATE catalog_enrichment_control SET universal_enabled=1,generation=generation+1,revision=revision+1;INSERT INTO enrichment_signal (kind,subject,source,part,version,state,armed_at) VALUES ('present','${FILM}','','',1,'pending','${T}');`);
 const env={DB:d1Standin(file)};
 const generation=rows(file,'SELECT generation FROM catalog_enrichment_control')[0].generation;
 const lease=await S.acquireLease(env,{leaseId:'lease-'+n+'-aaaaaaaa',now:T});
 const [signal]=(await S.runnableSignals(env,{now:at(1)})).filter(item=>item.kind==='present');
 assert.equal((await S.consumeSignal(env,{signal,generation,leaseId:lease.leaseId,now:at(1)})).consumed,true);
 return {file,env,generation,leaseId:lease.leaseId};
}
const step=(w,fetchImpl,now,over={})=>PR.processFilm(w.env,{universal:true,filmId:FILM,leaseId:w.leaseId,generation:w.generation,now,tools,fetchImpl,env:w.env,...over});
// A credits re-arm by the source (the real signal path): every persisted plan is dropped and the source is fetched again.
async function rearm(w,source,digest,now){
 sqlite(w.file,`INSERT INTO enrichment_signal (kind,subject,source,part,version,state,cause_digest,armed_at) VALUES ('source_changed','${FILM}','${source}','credits',1,'pending','${digest.repeat(64)}','${now}') ON CONFLICT(kind,subject,source,part) DO UPDATE SET version=enrichment_signal.version+1,state='pending',cause_digest=excluded.cause_digest,armed_at=excluded.armed_at`);
 const [signal]=(await S.runnableSignals(w.env,{now})).filter(item=>item.kind==='source_changed');
 assert.equal((await S.consumeSignal(w.env,{signal,generation:w.generation,leaseId:w.leaseId,now})).consumed,true);
}

const canonical=w=>sqlite(w.file,"UPDATE canonical_person_authority SET mode='canonical',generation=generation+1 WHERE id=1");
const recorded=id=>JSON.parse(fs.readFileSync(new URL('./fixtures/tmdb-recorded/tv-'+id+'.json',import.meta.url),'utf8'));
const slug=name=>name.toLowerCase().replace(/[^a-z]+/g,'-');
const person=(role,name)=>({name,url:'/'+role+'/'+slug(name)+'/'});
const page=(directors,actors)=>lbPage({actors:actors.map(name=>person('actor',name)),tmdb:[]}).replace(JSON.stringify([{name:'Lana',url:'/director/lana/'}]),JSON.stringify(directors.map(name=>person('director',name))));
// TMDB answers by path: `tv/<id>` from `tv` (a body, a status or 'challenge'); every other host is the shared fixture
function net({lb,tv=recorded('8042'),onTv=null}){
 const base=upstream({lb});
 const impl=async(url,init)=>{
  url=String(url);
  if(!url.startsWith('https://api.themoviedb.org/'))return base(url,init);
  impl.tmdb.push(url);
  assert.match(url,/\/3\/tv\/\d+\?append_to_response=aggregate_credits$/,'a TV Film asks TMDB for the TV credits only');
  if(onTv)onTv();
  return typeof tv==='number'?res(tv):tv==='challenge'?res(403,'<title>Just a moment...</title>'):res(200,typeof tv==='string'?tv:JSON.stringify(tv));
 };
 impl.tmdb=[];
 return impl;
}
const quiet=async fn=>{const log=console.log;console.log=()=>{};try{return await fn();}finally{console.log=log;}};
async function prepared(options,lb){const w=await world(options);canonical(w);await quiet(()=>step(w,net({lb}),at(10)));return w;}
const holder=(file,record)=>rows(file,`SELECT person_id FROM person_record WHERE record_id='${record}'`)[0]?.person_id;
const claims=file=>rows(file,"SELECT record_id,value,provenance_json FROM person_record_external_id WHERE scheme='tmdb_person' AND obtained='bridge' ORDER BY record_id");
const liveRow=file=>rows(file,"SELECT status,reason,failures,transport_streak,retry_at FROM catalog_enrichment_state WHERE part='credits' AND source='letterboxd'")[0];
const films=file=>rows(file,`SELECT person_id,role FROM film_person_credit WHERE film_id='${FILM}' ORDER BY person_id,role`);
const idOf=(body,name)=>String([...body.aggregate_credits.cast,...body.aggregate_credits.crew].find(item=>item.original_name===name).id);

// ---- recorded responses: Tess (tv 8042) and War and Peace (tv 64099), each with an UNtrusted movie id as in production ----
for(const [tv,director,actors] of [['8042','David Blair',['Gemma Arterton','Eddie Redmayne','Hans Matheson']],['64099','Tom Harper',['Paul Dano','Lily James','James Norton']]]){
 const body=recorded(tv),lb=page([director],actors);
 const w=await prepared({tv,movie:{id:'999',trusted:0}},lb);
 const existing=idOf(body,actors[0]);
 await mutatePerson(w.env,{id:'person:tmdb_actor/'+existing,expectedRevision:0,at:T,person:{roleId:'tmdb_actor/'+existing,contractVersion:1,aliases:[{kind:'name',value:actors[0]}]}});
 const impl=net({lb,tv:body});
 const done=await quiet(()=>step(w,impl,at(11)));
 assert.equal(done.report?.creditsComplete,true,JSON.stringify([done,liveRow(w.file),rows(w.file,"SELECT part,source,status,reason FROM catalog_enrichment_state")]));
 assert.deepEqual(done.report.nameLink,{state:'done',linked:1,claimed:3,already:0,ambiguous:0,conflicts:0,failed:0,deferred:0});
 assert.equal(impl.tmdb.length,1);
 assert.equal(holder(w.file,'person:tmdb_actor/'+existing),'person:actor/'+slug(actors[0]));
 const stored=claims(w.file);
 assert.equal(stored.find(row=>row.record_id==='person:director/'+slug(director)).value,idOf(body,director));
 assert.ok(stored.every(row=>{const p=JSON.parse(row.provenance_json).observation.provenance;return p.tmdbTv===tv&&p.tmdbMovie===undefined;}),JSON.stringify(stored));
 assert.ok(films(w.file).every(row=>!row.person_id.includes('tmdb_')),'no TMDB credit is written');
 assert.equal(films(w.file).length,4);
 assert.equal(liveRow(w.file).status,'complete');
 assert.equal(rows(w.file,"SELECT COUNT(*) AS n FROM catalog_enrichment_state WHERE source IN ('tmdb','wikidata')")[0].n,0,'TMDB TV is not an enrichment source');
}

// ---- namesakes: a guest of one episode with the same original name, or a second director, keeps the pair unlinked ----
{
 const body=recorded('8042');
 body.aggregate_credits.cast.push({id:900001,name:'Гость',original_name:'Gemma Arterton',order:900,total_episode_count:1});
 body.aggregate_credits.crew.push({id:900002,name:'Другой',original_name:'David Blair',jobs:[{job:'Director',episode_count:1}]});
 const lb=page(['David Blair'],['Gemma Arterton','Eddie Redmayne']);
 const w=await prepared({},lb);
 const done=await quiet(()=>step(w,net({lb,tv:body}),at(11)));
 assert.deepEqual([done.report.nameLink.claimed,done.report.nameLink.ambiguous],[1,2],JSON.stringify(done.report));
 assert.deepEqual(claims(w.file).map(row=>row.record_id),['person:actor/eddie-redmayne']);
}

// ---- unreadable, 404 and a challenge: credits are written, the link backs off ----
for(const [label,tv,reason] of [['no aggregate_credits',{id:8042},'name_link_no_tmdb_credits'],['crew without jobs',{id:8042,aggregate_credits:{cast:[],crew:[{id:1}]}},'name_link_no_tmdb_credits'],['another series',recorded('64099'),'name_link_no_tmdb_credits'],['404',404,'name_link_no_tmdb_credits'],['challenge','challenge','name_link_pending']]){
 const lb=page(['David Blair'],['Gemma Arterton']);
 const w=await prepared({},lb);
 await quiet(()=>step(w,net({lb,tv}),at(11)));
 const row=liveRow(w.file);
 assert.deepEqual([row.status,row.reason],['due',reason],label+' '+JSON.stringify(row));
 assert.ok(Date.parse(row.retry_at)>Date.parse(at(11)),label);
 assert.equal(reason==='name_link_pending'?row.transport_streak:row.failures,1,label);
 assert.equal(films(w.file).length,2,label);
 assert.equal(claims(w.file).length,0,label);
}

// ---- a TV id that changes: during the fetch nothing is linked and the next pass reads the new anchor; between the read and a write the batch refuses ----
{
 const lb=page(['David Blair'],['Gemma Arterton']);
 const swap=(w,id)=>sqlite(w.file,`UPDATE film_external_id SET value='${id}' WHERE scheme='tmdb_tv'`);
 const w=await prepared({},lb);
 await quiet(()=>step(w,net({lb,onTv:()=>swap(w,'7')}),at(11)));
 assert.equal(claims(w.file).length,0);
 assert.deepEqual([liveRow(w.file).status,liveRow(w.file).reason],['due','name_link_pending']);
 const probe=net({lb,tv:404});
 await quiet(()=>step(w,probe,at(12)));
 await quiet(()=>step(w,probe,at(13)));
 assert.ok(probe.tmdb[0].includes('/tv/7?'),probe.tmdb[0]);
 swap(w,'8042');
 const lists={filmId:FILM,tmdbId:'8042',tmdbScheme:'tmdb_tv',at:at(14),letterboxd:[{role:'actor',key:'gemma-arterton',name:'Gemma Arterton'}],tmdb:[{role:'actor',key:idOf(recorded('8042'),'Gemma Arterton'),name:'Gemma Arterton',originalName:'Gemma Arterton'}]};
 const refused=await linkFilmCreditNames(w.env,{...lists,canWrite:async()=>{swap(w,'7');return true;}});
 assert.deepEqual([refused.claimed.length,refused.failed.length],[0,1],JSON.stringify(refused));
 assert.equal(claims(w.file).length,0);
}

// ---- who is not a TV anchor: a trusted movie id beside it, two TV ids, a conflicting one (another Film cannot hold the id: the schema refuses it) ----
for(const [label,options,change] of [
 ['trusted movie beside it',{movie:{id:'999',trusted:1}},null],
 ['two TV ids',{},`INSERT INTO film_external_id VALUES ('${FILM}','tmdb_tv','7',1,0,NULL)`],
 ['conflicting',{},"UPDATE film_external_id SET conflicting=1 WHERE scheme='tmdb_tv'"]]){
 const w=await world(options);
 if(change)sqlite(w.file,change);
 canonical(w);
 const out=await linkFilmCreditNames(w.env,{filmId:FILM,tmdbId:'8042',tmdbScheme:'tmdb_tv',at:T,letterboxd:[{role:'actor',key:'a',name:'A'}],tmdb:[{role:'actor',key:'1',name:'A',originalName:'A'}]});
 assert.equal(out.state,'unanchored',label);
}

// ---- the re-arm operator selects a finished TV Film and the drain links it ----
{
 const lb=page(['David Blair'],['Gemma Arterton']);
 const w=await world({movie:{id:'999',trusted:0}});
 await S.releaseLease(w.env,{leaseId:w.leaseId,now:at(2)});
 const drain=(fetchImpl,now,id)=>D.drain(w.env,{runId:'run-tv-'+id+'-abcdef',clock:()=>now,tools,fetchImpl});
 await quiet(()=>drain(net({lb}),at(10),1));
 assert.equal(liveRow(w.file).status,'complete');
 canonical(w);
 const argv=(...args)=>['node','op','--target','iptv',...args];
 const run=args=>Op.runRearmProduction({argv:argv(...args),deps:{binding:d1Standin(w.file)}});
 const dry=await run(['--dry-run']);
 assert.deepEqual(dry.result.films.map(item=>[item.filmId,item.tmdbTv,item.tmdb]),[[FILM,'8042',undefined]],JSON.stringify(dry.result));
 const applied=await run(['--apply','--confirm','apply','--at',at(100),'--operator-sha256',Op.operatorSha256(),'--limit','5']);
 assert.equal(applied.result.totals.armed,1,JSON.stringify(applied.result));
 await quiet(()=>drain(net({lb}),at(200),2));
 assert.equal(claims(w.file).length,2);
 assert.equal(liveRow(w.file).status,'complete');
}
console.log('canonical person name link of TMDB TV Films (AIR-1013, ADR 0283): ok');
