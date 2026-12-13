// AIR-721 (after the production visual acceptance of Wolf Man): the Russian title of a Discovery admission reaches the canonical localization source, so the shared display-title reader (and with it the Events journal) shows it.
// Through the ACTUAL writers: the acquisition record (src/discovery.js catalogFilmFromDetail), admissionInput, admitDiscoveryFilms, the receipted localization_source unit, then the shared displayTitles and the Events film reader.
// The language is the one TMDB explicitly states for the title (a `ru` translation of that very value); nothing is inferred. No proof, no write. Offline: sqlite3 D1 stand-in, fixtures only. No production read, no network.
import vm from 'node:vm';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const SRC=process.env.DISCOVERY_ADM_SRC?path.resolve(process.env.DISCOVERY_ADM_SRC):path.resolve('src');
const load=name=>import(pathToFileURL(path.join(SRC,name)).href);
const M=await load('canonical-discovery-admission-producer.js');
const {PRODUCER_OPERATIONS,PRODUCER_WIRING}=await load('canonical-producers.js');
const {OPERATION_KINDS,reconcileReceipts}=await load('canonical-receipts.js');
const {writerRoute}=await load('canonical-writer-route.js');
const {admissionInput,admitDiscoveryFilms,applyDiscoveryAdmission,discoveryAdmissionDigest,discoveryAdmissionContent,discoveryAdmissionOperation,discoveryAdmissionRegistry,planAdmissionFilm,ADMIT_PER_CALL,SWEEP_PER_CALL,DISCOVERY_ORIGIN}=M;
const policyContext=vm.createContext({console});
vm.runInContext(fs.readFileSync('src/domain/resolution-acceptance.js','utf8'),policyContext);
globalThis.policyExcludedPresentedFilm=policyContext.policyExcludedPresentedFilm;

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-discovery-adm-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const one=(file,text)=>Object.values(rows(file,text)[0]||{})[0];
const template=path.join(root,'template.sqlite');
if(process.env.DISCOVERY_ADM_TEMPLATE)fs.copyFileSync(process.env.DISCOVERY_ADM_TEMPLATE,template);
else{
 const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
 assert.equal(sqlite(template,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n')).status,0);
 sqlite(template,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
}
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');";
let n=0;
function database(stage='open'){
 const file=path.join(root,'e-'+(n++)+'.sqlite');
 fs.copyFileSync(template,file);
 if(['r2','prepared','open','held'].includes(stage))assert.equal(sqlite(file,VERIFY).status,0);
 if(['prepared','open','held'].includes(stage))assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1").status,0);
 if(stage==='open'||stage==='held')assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1").status,0);
 if(stage==='open')assert.equal(sqlite(file,BASELINE+"UPDATE letterboxd_admission_authority SET mode='closed',generation=1 WHERE id=1;UPDATE letterboxd_admission_authority SET mode='d1',generation=2,activated_at='2026-11-25T10:00:00.000Z' WHERE id=1;").status,0);
 if(stage==='held')assert.equal(sqlite(file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1").status,0);
 return file;
}
const envOf=(file,options)=>({DB:d1Standin(file,options)});
const code=expected=>error=>error.code===expected;
const T='2026-11-13T10:00:00.000Z';
const SOON=()=>new Date(Date.now()+120000).toISOString();
const LATER='2026-11-13T11:00:00.000Z';
const U='2026-11-01T00:00:00.000Z';
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const FID=k=>'film:tmdb:'+k;
// A Film of the canonical store with stored ids [scheme,value,trusted,conflicting].
const seedFilm=(file,id,{title='Kept',identity=null,ids=[],version=2}={})=>{
 assert.equal(sqlite(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ("+q(id)+","+version+","+q(identity)+","+q(title)+",'"+U+"');"+ids.map(([scheme,value,trusted=1,conflicting=0])=>"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ("+q(id)+","+q(scheme)+","+q(value)+","+trusted+","+conflicting+",NULL);").join('')).status,0);
};
const admit=(file,tmdb,{title='Admitted Title',state='current',kind='movie',id=null}={})=>assert.equal(sqlite(file,"INSERT INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,observation_key,programme_run_id,generation,state,payload_json) VALUES ("+q(id||'tmdb_'+tmdb)+","+q(String(tmdb))+","+q(kind)+","+q((kind==='tv'?'tmdb_tv:':'tmdb:')+tmdb)+",NULL,'run-1',1,"+q(state)+","+q(JSON.stringify({id:id||'tmdb_'+tmdb,tmdbId:String(tmdb),canonicalIdentity:(kind==='tv'?'tmdb_tv:':'tmdb:')+tmdb,title}))+");").status,0);
const entry=(tmdb,over={})=>({id:'tmdb_'+tmdb,tmdbId:String(tmdb),canonicalIdentity:'tmdb:'+tmdb,title:'Admitted Title',...over});
const film=(file,id)=>rows(file,"SELECT contract_version,canonical_identity,original_title,updated_at FROM film WHERE id="+q(id))[0];
const {readFilms,displayTitles}=await load('canonical-read-model.js');
const reader=await load('canonical-catalog-reader.js');
const SOURCES="SELECT source,value,source_version,provenance_json,observed_at FROM film_localization_source WHERE film_id=";
const WOLF='film:tmdb:710295';
const wolfEntry=(over={})=>entry(710295,{title:'Вульфмен',original:'Wolf Man',year:2025,titleSource:{source:'tmdb',language:'ru',languageBasis:'explicit',languageValue:'Вульфмен',originalTitle:'Wolf Man',observedAt:'2026-12-09T10:00:00.000Z'},...over});
const world=(file)=>{seedFilm(file,WOLF,{title:'Wolf Man',identity:'tmdb:710295',ids:[['tmdb','710295'],['letterboxd','qzSI']]});};
const titleOf=async(file,id=WOLF)=>(await displayTitles(envOf(file),[id])).titles.get(id);
const sources=(file,id=WOLF)=>rows(file,SOURCES+q(id));
const DIM="SELECT status,source,value FROM film_dimension WHERE dimension='localization' AND film_id=";
// The COMMITTED admission row the writer reads (what upsertAdmissions stores): the in-memory entry of the call site is never the evidence.
const commit=(file,entryObj,generation=1,state='current',id='tmdb_710295')=>assert.equal(sqlite(file,"INSERT OR REPLACE INTO discovery_admission (film_id,tmdb_id,media_kind,canonical_identity,observation_key,programme_run_id,generation,state,payload_json) VALUES ("+q(id)+","+q(id.replace('tmdb_',''))+",'movie',"+q('tmdb:'+id.replace('tmdb_',''))+",NULL,NULL,"+generation+","+q(state)+","+q(JSON.stringify(entryObj))+")").status,0);
const rowsOf=async(file,options={})=>(await M.pendingLocalizations(envOf(file),{limit:5,after:'',...options})).rows;
const admitWolf=(file,written=['tmdb_710295'],extra={})=>admitDiscoveryFilms(envOf(file),{films:{tmdb_710295:wolfEntry()},written,now:SOON,sweepLimit:0,localizationLimit:0,...extra});

// 1. The acquisition records the language TMDB EXPLICITLY states, and nothing is inferred from letters, locale or a difference from the original.
{
 const context=vm.createContext({TextDecoder,Date,Map,Set,Number,String,JSON,Math,RegExp,Error,Promise,AbortSignal,fetch,console,URL,URLSearchParams});
 vm.runInContext(fs.readFileSync('src/domain/scored-resolution.js','utf8')+'\nglobalThis.showMatchBasis=showMatchBasis;',context);
 vm.runInContext(fs.readFileSync('src/sources.js','utf8')+';globalThis.mergeCatalogIdentity=mergeCatalogIdentity;',context);
 vm.runInContext(fs.readFileSync(path.join(SRC,'discovery.js'),'utf8')+';globalThis.catalogFilmFromDetail=catalogFilmFromDetail;globalThis.movieTitleSource=movieTitleSource;',context);
 const run=(movie,old)=>{context.args=[movie,{title:'Wolf Man',year:2025},old,'run-1','tmdb_710295',true];return JSON.parse(JSON.stringify(vm.runInContext('catalogFilmFromDetail(...args)',context)));};
 const detail=(over={})=>({id:710295,title:'Вульфмен',original_title:'Wolf Man',release_date:'2025-01-15',runtime:103,genres:[],translations:{translations:[{iso_639_1:'ru',data:{title:'Вульфмен'}}]},...over});
 const proven=run(detail());
 assert.equal(proven.title,'Вульфмен');
 assert.deepEqual({...proven.titleSource,observedAt:'T'},{source:'tmdb',language:'ru',languageBasis:'explicit',languageValue:'Вульфмен',originalTitle:'Wolf Man',observedAt:'T'});
 // a detail without original_title: the record's presentation `original` falls back to the candidate, the proof carries NO original
 const noOriginal=run(detail({original_title:undefined}));
 assert.equal(noOriginal.titleSource.originalTitle,undefined);assert.ok(noOriginal.original,'the legacy presentation fallback is still there');
 assert.ok(!Number.isNaN(Date.parse(proven.titleSource.observedAt)));
 // an unchanged value keeps its first observation time: a re-read is not a new observation
 assert.equal(run(detail(),proven).titleSource.observedAt,proven.titleSource.observedAt);
 // no proof, no claim: Cyrillic text without a ru translation entry, another language, a translation of another value, a missing list
 for(const [name,movie] of [
  ['cyrillic title, no translation entry',detail({translations:{translations:[]}})],
  ['only a uk translation',detail({translations:{translations:[{iso_639_1:'uk',data:{title:'Вульфмен'}}]}})],
  ['a ru translation of another value',detail({translations:{translations:[{iso_639_1:'ru',data:{title:'Человек-волк'}}]}})],
  ['no translations at all',detail({translations:undefined})],
  ['the title is the original (no translation)',detail({title:'Wolf Man',translations:{translations:[{iso_639_1:'ru',data:{title:''}}]}})],
 ])assert.equal(run(movie).titleSource,undefined,name);
 // an old snapshot's record never survives a title it no longer proves
 assert.equal(run(detail({translations:{translations:[]}}),proven).titleSource,undefined,'a stale record is dropped');
 assert.equal(run(detail({title:'Другое',translations:{translations:[{iso_639_1:'ru',data:{title:'Другое'}}]}}),proven).titleSource.languageValue,'Другое','a changed verified title is a new observation');
}

// 2. admissionInput carries the proof only when it is this entry's own, explicit, Russian title.
{
 const ok=admissionInput('tmdb_710295',wolfEntry(),T);
 assert.deepEqual(ok.titleSource,{source:'tmdb',language:'ru',languageBasis:'explicit',languageValue:'Вульфмен',originalTitle:'Wolf Man',observedAt:'2026-12-09T10:00:00.000Z'});
 assert.equal(await discoveryAdmissionDigest(ok),await discoveryAdmissionDigest({...ok,titleSource:undefined}),'the film_mutation digest is unchanged by the proof');
 for(const [name,over] of [
  ['no record (an old snapshot)',{titleSource:undefined}],
  ['another language',{titleSource:{...wolfEntry().titleSource,language:'en'}}],['an assumed basis',{titleSource:{...wolfEntry().titleSource,languageBasis:'assumed'}}],
  ['an assumed basis',{titleSource:{...wolfEntry().titleSource,languageBasis:'assumed'}}],
  ['the proof is for another value',{titleSource:{...wolfEntry().titleSource,languageValue:'Другое'}}],
  ['a non-Russian text declared ru',{title:'Wolf Man',titleSource:{...wolfEntry().titleSource,languageValue:'Wolf Man'}}],
  ['no observation time',{titleSource:{...wolfEntry().titleSource,observedAt:undefined}}],
  ['another source',{titleSource:{...wolfEntry().titleSource,source:'epg'}}],
 ])assert.equal(admissionInput('tmdb_710295',wolfEntry(over),T).titleSource,undefined,name);
}

// 3. The actual admission writer: Wolf Man, a Film that already holds its identity and its original title; the committed admission row is the evidence.
{
 const file=database('open');world(file);commit(file,wolfEntry(),7);
 assert.equal((await titleOf(file)).tier,'none','before: no localization');
 const out=await admitWolf(file);
 assert.equal(out.localized,1);assert.equal(out.failed,0);assert.equal(out.refused,0);
 assert.equal(film(file,WOLF).original_title,'Wolf Man','the original title is not replaced by the localized one');
 const [row,...rest]=sources(file);
 assert.equal(rest.length,0);assert.equal(row.source,'discovery');assert.equal(row.value,'Вульфмен');
 assert.deepEqual(JSON.parse(row.provenance_json),{upstream:'tmdb',language:'ru',languageBasis:'explicit',languageValue:'Вульфмен'});
 assert.equal(row.observed_at,'2026-12-09T10:00:00.000Z');
 // ADR 0218 decision 3: the source row AND the effective dimension projection are one write; the receipt is the projection-aware kind.
 const [dim]=rows(file,DIM+q(WOLF));
 assert.deepEqual({status:dim.status,source:dim.source,value:dim.value},{status:'provisional',source:'discovery',value:'Вульфмен'});
 assert.deepEqual(rows(file,"SELECT operation,origin,state FROM canonical_write_receipt WHERE operation='film_localization_projection'").map(item=>[item.operation,item.origin,item.state]),[['film_localization_projection','discovery','applied']]);
 assert.equal(one(file,"SELECT count(*) FROM canonical_write_receipt WHERE operation='localization_source'"),0,'the retired source-only kind is not used for a new write');
 const resolved=await titleOf(file);
 assert.equal(resolved.value,'Вульфмен');assert.equal(resolved.tier,'automatic');assert.equal(resolved.source,'discovery');
 const names=await reader.catalogEventFilmTitles(envOf(file),[{scheme:'tmdb',value:'710295'},{scheme:'letterboxd',value:'qzSI',tmdb:'710295'}],ids=>displayTitles(envOf(file),ids));
 assert.equal(names.get(reader.eventFilmKey('tmdb','710295')),'Вульфмен');
 assert.equal(names.get(reader.eventFilmKey('letterboxd','qzSI','710295')),'Вульфмен');
 // The same observation again (a re-admission, a later generation): nothing is written again.
 const receipts=one(file,'SELECT count(*) FROM canonical_write_receipt');
 const before=rows(file,"SELECT revision FROM canonical_revision WHERE kind='film' AND id="+q(WOLF))[0].revision;
 commit(file,wolfEntry(),8);
 const again=await admitWolf(file,['tmdb_710295'],{now:()=>LATER});
 assert.equal(again.failed,0);assert.equal(again.localized,undefined);
 assert.equal(one(file,'SELECT count(*) FROM canonical_write_receipt'),receipts);
 assert.equal(rows(file,"SELECT revision FROM canonical_revision WHERE kind='film' AND id="+q(WOLF))[0].revision,before);
 // A changed verified title is a new observation: source row and projection are replaced together.
 commit(file,wolfEntry({title:'Вульфмен 2025',titleSource:{...wolfEntry().titleSource,languageValue:'Вульфмен 2025',observedAt:'2026-12-10T10:00:00.000Z'}}),9);
 const changed=await admitWolf(file,['tmdb_710295'],{now:()=>LATER});
 assert.equal(changed.localized,1);
 assert.deepEqual(sources(file).map(item=>item.value),['Вульфмен 2025']);
 assert.equal(rows(file,DIM+q(WOLF))[0].value,'Вульфмен 2025');
 assert.equal((await titleOf(file)).value,'Вульфмен 2025');
}

// 4. No proof, no write; a superseded admission is never written from memory; a foreign identity is refused; an unavailable owner domain writes no source-only row.
{
 const file=database('open');world(file);
 for(const [name,over] of [['old snapshot',{titleSource:undefined}],['another language',{titleSource:{...wolfEntry().titleSource,language:'en'}}]]){
  commit(file,wolfEntry(over),1);
  const out=await admitWolf(file);
  assert.equal(out.localized,undefined,name);assert.equal(sources(file).length,0,name);assert.equal(rows(file,DIM+q(WOLF)).length,0,name);
 }
 // The call site hands a proven entry, but the committed row is superseded: the memory is not evidence.
 commit(file,wolfEntry(),2,'superseded');
 const stale=await admitWolf(file);
 assert.equal(stale.localized,undefined);assert.equal(sources(file).length,0,'a superseded admission writes nothing');
 // The committed row differs from the memory (a re-admission without proof): the committed row wins.
 commit(file,wolfEntry({titleSource:undefined}),3);
 assert.equal((await admitWolf(file)).localized,undefined);assert.equal(sources(file).length,0);
 assert.equal((await titleOf(file)).tier,'none');
 // The same tmdb id held by another Film: the identity is refused before any write.
 const other=database('open');world(other);seedFilm(other,'film:other',{title:'Other',ids:[['tmdb','710295',0,0]]});commit(other,wolfEntry(),1);
 const refused=await admitWolf(other);
 assert.ok(refused.refused>=1);assert.equal(refused.localized,undefined);
 assert.equal(one(other,'SELECT count(*) FROM film_localization_source'),0);
 // The owner domain unreadable: the unit fails before any receipt and never falls back to a source-only write.
 const down=database('open');world(down);commit(down,wolfEntry(),1);
 assert.equal(sqlite(down,'DROP TABLE owner_review_entry').status,0);
 const failedRun=await admitWolf(down);
 assert.equal(failedRun.localized,undefined);assert.ok(failedRun.failed>=1);
 assert.equal(one(down,'SELECT count(*) FROM film_localization_source'),0);
 assert.equal(one(down,"SELECT count(*) FROM canonical_write_receipt WHERE operation IN ('localization_source','film_localization_projection')"),0);
}

// 5. Precedence: an owner or reviewed title keeps its tier over the new automatic candidate, and an existing source of another Film is untouched.
{
 const file=database('open');world(file);commit(file,wolfEntry(),1);
 seedFilm(file,'film:tmdb:603',{title:'Verity',identity:'tmdb:603',ids:[['tmdb','603']]});
 assert.equal(sqlite(file,"INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('film:tmdb:603','tmdb','Матрица','v1','{\"language\":\"ru\",\"languageBasis\":\"explicit\",\"languageValue\":\"Матрица\"}','seed','2026-11-01T00:00:00.000Z','"+U+"');INSERT INTO film_dimension (film_id,dimension,status,source,value,authority,updated_at,attempts) VALUES ("+q(WOLF)+",'localization','reviewed','dictionary','Проверенное название','dictionary','"+U+"',0);").status,0);
 const verity=JSON.stringify(sources(file,'film:tmdb:603'));
 const out=await admitWolf(file);
 assert.equal(out.failed,0);
 assert.equal(out.localized,1,'the observation is recorded as a source; the reviewed projection is left as it is');assert.equal(sources(file).length,1);
 const resolved=await titleOf(file);
 assert.equal(resolved.value,'Проверенное название');assert.equal(resolved.tier,'reviewed','the reviewed title keeps precedence');
 assert.equal(rows(file,DIM+q(WOLF))[0].status,'reviewed','the reviewed dimension row is not replaced');
 assert.equal(JSON.stringify(sources(file,'film:tmdb:603')),verity,'another Film is untouched');
}

// 6. The origin's own reconcile knows the projection-aware unit; a new Film keeps the verified ORIGINAL title; the catch-up finds an unsettled obligation without a new admission and never an unproven historical one.
{
 const file=database('open');
 const registry=discoveryAdmissionRegistry(envOf(file),()=>T);
 assert.deepEqual([...registry.keys()].sort(),['film_localization_projection','film_mutation'],'the registry holds the film unit and the projection-aware localization unit');
 // no Film yet: the film unit creates it with the ORIGINAL title (never the Russian one), the localization follows.
 commit(file,wolfEntry(),1);
 const created=await admitWolf(file);
 assert.equal(created.failed,0);assert.equal(film(file,WOLF).original_title,'Wolf Man','the localized title is not the original');
 assert.equal(one(file,"SELECT count(*) FROM film_localization_source WHERE film_id="+q(WOLF)),1);
 // no original evidence: the Film is admitted without an original title; the Russian title stays only a source candidate.
 const noOrig={original:'Вульфмен-кандидат',titleSource:{...wolfEntry().titleSource,originalTitle:undefined}};
 const bare=database('open');commit(bare,wolfEntry(noOrig),1);
 assert.equal((await admitWolf(bare,['tmdb_710295'],{films:{tmdb_710295:wolfEntry(noOrig)}})).failed,0);
 assert.equal(film(bare,WOLF).original_title,null);
 assert.equal(one(bare,"SELECT count(*) FROM film_localization_source WHERE film_id="+q(WOLF)),1);
 // the catch-up: the Film exists, the explicit observation is committed, the write never happened (interrupted before the receipt): a later call with NO new admission settles it; a second call finds nothing.
 const late=database('open');world(late);commit(late,wolfEntry(),4);
 commit(late,{...wolfEntry({titleSource:undefined,title:'Старое'}),id:'tmdb_603',tmdbId:603,canonicalIdentity:'tmdb:603'},1,'current','tmdb_603');seedFilm(late,'film:tmdb:603',{title:'The Matrix',identity:'tmdb:603',ids:[['tmdb','603']]});
 const first=await admitWolf(late,[],{localizationLimit:5});
 assert.equal(first.localizationSwept,1,'only the proven observation is an obligation; the unproven historical admission is not');assert.equal(first.localized,1);
 assert.equal(sources(late).length,1);assert.equal(sources(late,'film:tmdb:603').length,0);
 const second=await admitWolf(late,[],{localizationLimit:5});
 assert.equal(second.localizationSwept,undefined,'a settled obligation is not selected again');
 // a deferred unit (limit 0) keeps its obligation
 const held=database('open');world(held);commit(held,wolfEntry(),4);
 assert.equal((await admitWolf(held,[],{localizationLimit:0})).localizationSwept,undefined);assert.equal(sources(held).length,0);
 assert.equal((await admitWolf(held,[],{localizationLimit:5})).localized,1,'the deferred obligation is picked up later');
}
// P1.2a: the commit-time fence. The admission is superseded / replaced / its holder changed AFTER the unit was prepared and immediately BEFORE the projection batch: nothing is published.
{
 const interleave=(file,sql)=>{
  const base=envOf(file);let armed=true;
  return {...base,DB:{...base.DB,batch:async(...args)=>{if(armed){armed=false;assert.equal(sqlite(file,sql).status,0);}return base.DB.batch(...args);}}};
 };
 const run=async(label,sql,expectPublished)=>{
  const file=database('open');world(file);commit(file,wolfEntry(),7);
  const out=await admitDiscoveryFilms(interleave(file,sql),{films:{tmdb_710295:wolfEntry()},written:['tmdb_710295'],now:SOON,sweepLimit:0,localizationLimit:0});
  assert.equal(sources(file).length,expectPublished?1:0,label);
  assert.equal(rows(file,DIM+q(WOLF)).length,expectPublished?1:0,label+' (projection)');
  return {file,out};
 };
 await run('the admission is superseded between the read and the batch',"UPDATE discovery_admission SET state='superseded' WHERE tmdb_id='710295'",false);
 await run('the admission is re-admitted with a new generation',"UPDATE discovery_admission SET generation=8 WHERE tmdb_id='710295'",false);
 await run('the admission is replaced by a payload without proof',"UPDATE discovery_admission SET payload_json=json_remove(payload_json,'$.titleSource') WHERE tmdb_id='710295'",false);
 await run('the proven value changes',"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.titleSource.languageValue','Другое') WHERE tmdb_id='710295'",false);
 await run('the trusted tmdb claim is lost',"UPDATE film_external_id SET trusted=0 WHERE value='710295' AND scheme='tmdb'",false);
 // a changed proof IDENTITY under the very same generation (no writer does this; the fence must not depend on that): every bound part is asserted
 await run('the stored title changes under the same generation',"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.title','Другой') WHERE tmdb_id='710295'",false);
 await run('the observation key appears under the same generation',"UPDATE discovery_admission SET observation_key='k-moved' WHERE tmdb_id='710295'",false);
 await run('the canonical identity changes under the same generation',"UPDATE discovery_admission SET canonical_identity='tmdb:1' WHERE tmdb_id='710295'",false);
 await run('the proof source changes under the same generation',"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.titleSource.source','epg') WHERE tmdb_id='710295'",false);
 await run('the observation time changes under the same generation',"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.titleSource.observedAt','2026-12-09T11:00:00.000Z') WHERE tmdb_id='710295'",false);
 // the poster update is the one legitimate same-generation payload change: it does not touch the proof, so it does not block
 await run('the poster of the admission changes (generation unchanged)',"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.poster','https://image.tmdb.org/t/p/w500/x.jpg') WHERE tmdb_id='710295'",true);
 // an unrelated write between the read and the batch does not block it, and no interleaving: the control publishes
 await run('control: nothing moved',"SELECT 1",true);
 // after the refusal the obligation stays derivable: the next catch-up publishes the CURRENT observation of the new generation, once.
 const {file}=await run('re-admitted',"UPDATE discovery_admission SET generation=8 WHERE tmdb_id='710295'",false);
 // the OWN-ORIGIN RECONCILE (no catch-up, no sweep) is the replay path of the refused receipt: it replans against the CURRENT generation and the source fence is applied again on that write
 const replay=await admitDiscoveryFilms(envOf(file),{films:{},written:[],now:SOON,sweepLimit:0,localizationLimit:0});
 const afterReplay=sources(file).length;
 const next=await admitDiscoveryFilms(envOf(file),{films:{},written:[],now:SOON,sweepLimit:0,localizationLimit:5});
 assert.equal(afterReplay+(next.localized||0),1,'the refused observation is published exactly once, by the replay or by the catch-up');assert.equal(sources(file).length,1);
 assert.ok(replay.reconciled>=0);
 // the same content in a LATER generation is another operation identity: it is not replayed as the earlier one.
 const receipts=rows(file,"SELECT request_id,state FROM canonical_write_receipt WHERE operation='film_localization_projection' ORDER BY request_id");
 assert.equal(receipts.filter(item=>item.state==='applied').length,1,'exactly one applied publication');
 assert.equal(new Set(receipts.map(item=>item.request_id)).size,receipts.length,'the refused attempt and the published one are different operations');
}

// P1.4a: the film_mutation recovery rebuilds exactly the input the proof-bearing admission opened its receipt with; a historical receipt (digest of the localized title) is abandoned, never reinterpreted.
{
 const file=database('open');commit(file,wolfEntry(),3);
 const spec=discoveryAdmissionRegistry(envOf(file),()=>T).get('film_mutation');
 const target={kind:'film',id:WOLF};
 const fresh=admissionInput('tmdb_710295',wolfEntry(),T);
 assert.equal(fresh.title,'Wolf Man');
 const ok=await spec.readback(envOf(file),target,{contentDigest:await discoveryAdmissionDigest(fresh),target});
 assert.notEqual(ok.disposition,'abandon','the new receipt is reproduced by the recovery');
 const historical=await discoveryAdmissionDigest({tmdbId:'710295',title:'Вульфмен',at:T});
 const old=await spec.readback(envOf(file),target,{contentDigest:historical,target});
 assert.equal(old.disposition,'abandon','a historical receipt is not reinterpreted');
 // a proof without a verified original: no original title is derived from the localized or the presentation value
 commit(file,wolfEntry({original:'Вульфмен-кандидат',titleSource:{...wolfEntry().titleSource,originalTitle:undefined}}),4);
 const bare=admissionInput('tmdb_710295',wolfEntry({original:'Вульфмен-кандидат',titleSource:{...wolfEntry().titleSource,originalTitle:undefined}}),T);
 assert.equal(bare.title,null);
 assert.notEqual((await spec.readback(envOf(file),target,{contentDigest:await discoveryAdmissionDigest(bare),target})).disposition,'abandon');
}

// The catch-up is bounded per call: two obligations, a limit of one.
{
 // candidates are what the unit would accept: a Latin value, another source, another language or a non-ISO observation time never selects (they would be refused forever)
 const file=database('open');world(file);
 for(const [label,over] of [['latin text',{titleSource:{...wolfEntry().titleSource,languageValue:'Wolf Man'},title:'Wolf Man'}],['another source',{titleSource:{...wolfEntry().titleSource,source:'epg'}}],['another language',{titleSource:{...wolfEntry().titleSource,language:'en'}}],['an assumed basis',{titleSource:{...wolfEntry().titleSource,languageBasis:'assumed'}}],['observation time without milliseconds',{titleSource:{...wolfEntry().titleSource,observedAt:'2026-12-09T10:00:00Z'}}]]){
  commit(file,wolfEntry(over),4);
  assert.deepEqual(await rowsOf(file),[],label+' is not an obligation');
 }
 commit(file,wolfEntry(),4);
 assert.equal((await rowsOf(file)).length,1,'control: the valid proof is an obligation');
 // and an obligation the query selects is one the writer WRITES (never a stale no-op)
 assert.equal((await admitWolf(file,[],{localizationLimit:5})).localized,1);
}
{
 const file=database('open');world(file);commit(file,wolfEntry(),4);
 seedFilm(file,'film:tmdb:603',{title:'The Matrix',identity:'tmdb:603',ids:[['tmdb','603']]});
 commit(file,{...wolfEntry({title:'Матрица',original:'The Matrix',titleSource:{...wolfEntry().titleSource,languageValue:'Матрица'}}),id:'tmdb_603',tmdbId:603,canonicalIdentity:'tmdb:603'},2,'current','tmdb_603');
 const one1=await admitWolf(file,[],{localizationLimit:1});
 assert.equal(one1.localizationSwept,1);assert.equal(one(file,'SELECT count(*) FROM film_localization_source'),1);
 assert.equal((await admitWolf(file,[],{localizationLimit:1})).localizationSwept,1);assert.equal(one(file,'SELECT count(*) FROM film_localization_source'),2);
 assert.equal((await admitWolf(file,[],{localizationLimit:1})).localizationSwept,undefined);
}
// Settlement compares the full source evidence, and the window of one call is bounded but eventually covers every admission.
{
 const file=database('open');world(file);commit(file,wolfEntry(),4);
 // a NEWER observation of another value already holds the Film's discovery source: the older proof loses the writer's monotonic rule for good, so it is settled (never reselected forever)
 assert.equal(sqlite(file,"INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('"+WOLF+"','discovery','Вульфмен 2','v-other','{\"language\":\"ru\",\"languageBasis\":\"explicit\",\"languageValue\":\"Вульфмен 2\"}','seed','2999-01-01T00:00:00.000Z','"+U+"')").status,0);
 assert.deepEqual(await rowsOf(file),[],'a newer observation settles an older proof');
 // the writer replaces a stored row only with a STRICTLY newer observation: an EQUAL observation time with another value is stale for good, so it is settled (it would never be written, reselecting it would spin)
 assert.equal(sqlite(file,"UPDATE film_localization_source SET observed_at='2026-12-09T10:00:00.000Z' WHERE film_id='"+WOLF+"' AND source='discovery'").status,0);
 assert.deepEqual(await rowsOf(file),[],'an equal observation time is settled by the writer rule');
 assert.equal(sqlite(file,"UPDATE film_localization_source SET observed_at='2000-01-01T00:00:00.000Z' WHERE film_id='"+WOLF+"' AND source='discovery'").status,0);
 assert.equal((await rowsOf(file)).length,1,'an OLDER row of another value leaves the proof an open obligation');
}
// P1.3c: the catch-up is a bounded CONTINUATION in the actual (TEXT, lexical) index order, advancing by what it examined, durable across isolates when the staged position table exists.
{
 const IDS=['1000000','1000001','1000002','1000003','1000004','1000005','9'];
 const entryFor=id=>({...wolfEntry({title:'Фильм '+id,original:'Movie '+id,titleSource:{...wolfEntry().titleSource,languageValue:'Фильм '+id}}),id:'tmdb_'+id,tmdbId:id,canonicalIdentity:'tmdb:'+id});
 const build=(ids=IDS)=>{
  const file=database('open');
  for(const id of ids){seedFilm(file,'film:tmdb:'+id,{title:'Movie '+id,identity:'tmdb:'+id,ids:[['tmdb',id]]});commit(file,entryFor(id),3,'current','tmdb_'+id);}
  return file;
 };
 // an env whose projection batches of the listed Films are refused (the refused, failing prefix); the object is stable, so an isolate-local position keyed by it persists, a NEW wrapper is a fresh isolate
 const isolate=(file,refused=[])=>{const base=envOf(file);return {...base,DB:{...base.DB,batch:async(...args)=>{const text=JSON.stringify(args);if(refused.some(id=>text.includes('film:tmdb:'+id+'"')||text.includes("'film:tmdb:"+id+"'")))throw Object.assign(new Error('refused'),{code:'discovery_unavailable'});return base.DB.batch(...args);}}};};
 const call=(env,extra={})=>admitDiscoveryFilms(env,{films:{},written:[],now:SOON,sweepLimit:0,localizationLimit:5,...extra});
 const settled=file=>rows(file,"SELECT film_id FROM film_localization_source WHERE source='discovery' ORDER BY film_id").map(r=>r.film_id.replace('film:tmdb:',''));
 const HELD=IDS.slice(0,5);
 // 1. mixed-width TEXT keys with a held/failing prefix longer than the limit, one isolate: the sixth and seventh key ('1000005' < '9' lexically) are reached on the second call
 {
  const file=build(),env=isolate(file,HELD);
  const first=await call(env);
  assert.equal(first.localizationSwept,5);assert.equal(first.localized,undefined);assert.deepEqual(settled(file),[]);
  const second=await call(env);
  assert.equal(second.localized,2,'the keys after the failing prefix are reached');assert.deepEqual(settled(file),['1000005','9']);
  // the failing prefix is retried on later calls, never forgotten, and never starves the rest
  const third=await call(env);assert.equal(third.localized,undefined);assert.equal(third.localizationSwept,5,'the failing prefix is examined again after the wrap');
 }
 // 2. the same with a FRESH isolate per call and the durable position (the staged table applied): the position survives isolate turnover
 {
  const file=build();
  assert.equal(sqlite(file,fs.readFileSync('migrations/staged/discovery-localization-position.sql','utf8')).status,0);
  const position=()=>rows(file,'SELECT after_tmdb_id AS after, revision FROM discovery_localization_position WHERE id=1')[0];
  const first=await call(isolate(file,HELD));
  assert.equal(first.localizationSwept,5);assert.deepEqual(position(),{after:'1000004',revision:1},'the position stays past the last ATTEMPTED candidate, refused ones included');
  const second=await call(isolate(file,HELD));
  assert.equal(second.localized,2,'a fresh isolate continues from the stored position');assert.equal(position().after,'','the end of the index wraps to the start');
  // repeated empty: nothing unsettled, no attempts, no position churn beyond the wrap
  const emptyFile=build([]);
  assert.equal(sqlite(emptyFile,fs.readFileSync('migrations/staged/discovery-localization-position.sql','utf8')).status,0);
  for(let i=0;i<3;i++)assert.equal((await call(isolate(emptyFile))).localizationSwept,undefined);
  assert.deepEqual(rows(emptyFile,'SELECT after_tmdb_id AS after, revision FROM discovery_localization_position WHERE id=1')[0],{after:'',revision:0},'an empty index writes nothing');
 }
 // 3. dense cohort: five obligations, a limit of two: three calls settle all of them, each exactly once
 {
  const file=build(IDS.slice(0,5)),env=isolate(file);
  const swept=[];
  for(let i=0;i<3;i++)swept.push((await call(env,{localizationLimit:2})).localized||0);
  assert.deepEqual(swept,[2,2,1]);assert.deepEqual(settled(file),IDS.slice(0,5));
  assert.equal((await call(env,{localizationLimit:2})).localizationSwept,undefined,'everything settled: nothing is attempted');
 }
 // 4. an interrupted call (no time for the extra unit): nothing is attempted, the position does not move, the next call attempts the same candidates
 {
  const file=build(IDS.slice(0,3));
  assert.equal(sqlite(file,fs.readFileSync('migrations/staged/discovery-localization-position.sql','utf8')).status,0);
  const early=await call(isolate(file),{deadline:Date.now()+M.LOCALIZATION_RESERVE_MS-1});
  assert.equal(early.localized,undefined);
  assert.equal(rows(file,'SELECT after_tmdb_id AS after FROM discovery_localization_position WHERE id=1')[0].after,'','an interrupted call keeps the position');
  assert.equal((await call(isolate(file))).localized,3);
 }
 // 5. an invalid candidate never reaches the unit and never starves a valid one: a stored title that differs from the proven value, a non-ISO observation time and another canonical identity
 {
  const file=build(['1000000','1000001','1000002','1000003','9']);
  assert.equal(sqlite(file,"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.title','Другое') WHERE tmdb_id='1000000';UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.titleSource.observedAt','2026-02-31T10:00:00.000Z') WHERE tmdb_id='1000001';UPDATE discovery_admission SET canonical_identity='tmdb:1' WHERE tmdb_id='1000002'").status,0);
  assert.deepEqual((await rowsOf(file)).map(r=>String(r.tmdb_id)),['1000003','9'],'only the acceptable candidates are selected');
 }
}
// admitLimit bounds ATTEMPTS whatever their outcome: a film unit that ends in a non-terminal state still counts, so the call never dispatches more than the limit.
{
 const file=database('open');
 const base=envOf(file);let armed=true;
 const lossy={...base,DB:{...base.DB,batch:async(...args)=>{const result=await base.DB.batch(...args);if(armed&&JSON.stringify(args).includes('film_admission')){armed=false;throw Object.assign(new Error('lost reply'),{code:'discovery_unavailable'});}return result;}}};
 admit(file,603,{title:'Матрица'});admit(file,604,{title:'Матрица 2'});admit(file,605,{title:'Матрица 3'});
 const films={tmdb_603:entry(603,{title:'Матрица'}),tmdb_604:entry(604,{title:'Матрица 2'}),tmdb_605:entry(605,{title:'Матрица 3'})};
 const keys=Object.keys(films);
 const first=await admitDiscoveryFilms(lossy,{films,written:keys,now:SOON,sweepLimit:0,localizationLimit:0,admitLimit:1});
 assert.equal(first.failed+first.refused+first.applied+first.noop+(first.unsettled||0),1,'one attempt');assert.equal(first.deferred,2);
 // the second call meets the receipt left by the first (not due yet): a non-terminal outcome that is neither applied nor noop nor an error, and it still counts as the one attempt
 const second=await admitDiscoveryFilms(envOf(file),{films,written:keys,now:SOON,sweepLimit:0,localizationLimit:0,admitLimit:1});
 const attempts=second.applied+second.noop+second.refused+second.failed+(second.unsettled||0);
 assert.equal(attempts,1,'the limit bounds attempts whatever the outcome: '+JSON.stringify(second));assert.equal(second.deferred,2);
 assert.deepEqual([second.applied,second.unsettled],[0,1],'a non-terminal film outcome is `unsettled`, never `applied`');
}
// Deadline reserve and truthful counters: with less than the reserve left the film unit still runs and counts as applied, the localization unit is deferred (counted, not attempted), and a later call settles it.
{
 const file=database('open');world(file);commit(file,wolfEntry(),4);
 const first=await admitWolf(file,['tmdb_710295'],{deadline:Date.now()+M.LOCALIZATION_RESERVE_MS-1,localizationLimit:5});
 assert.equal(first.noop,1);assert.equal(first.applied,0);assert.equal(first.localized,undefined);assert.equal(first.localizationDeferred,1,'no time for the extra unit: deferred, not attempted');
 assert.equal(sources(file).length,0);
 const later=await admitWolf(file,[],{localizationLimit:5});
 assert.equal(later.localized,1,'the deferred obligation is settled by a later call');assert.equal(later.applied,0);
}
// P1.2b: the REAL writer path. `upsertAdmissions` stores the committed row (new generation), the Worker hook admits the film and publishes the proven title through the projection unit; a second call with the same content (a lost response, a re-run) is a settled no-op,
// never a second publication; the real writer sets no observation key for a Discovery entry without one, so the witness binds null and the fence still holds.
{
 const Authority=await import(pathToFileURL(path.join(SRC,'discovery-authority.js')).href);
 const {MemoryBucket}=await import('./memory-bucket.mjs');
 const file=database('open');world(file);
 assert.equal(sqlite(file,"UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1").status,0);
 const env={...envOf(file),BUCKET:new MemoryBucket(),discoveryLease:null};
 const taken=await Authority.acquireLease(env,{programmeRunId:null,role:'epg'});env.discoveryLease=taken.lease;
 await Authority.ingestLedger(env,{programmeRunId:'run-title',handoff:true,lease:taken.lease,items:(async function*(){yield {key:'obs-w',title:'W',normalizedTitle:'w',year:2025,durations:[100],shows:[],seenInLatestSnapshot:true,lastAiring:Date.now()+3600000};})()});
 const previous=globalThis.CanonicalDiscoveryAdmission;
 globalThis.CanonicalDiscoveryAdmission={...M,admitDiscoveryFilms:(e,o)=>M.admitDiscoveryFilms(e,{...o,routeSkipMs:0,now:SOON})};
 try{
  const first=await Authority.upsertAdmissions(env,{tmdb_710295:wolfEntry()},{lease:taken.lease,canonicalDeadline:Date.now()+60000});
  assert.deepEqual(first.written,['tmdb_710295']);
  const row=rows(file,"SELECT generation,observation_key,canonical_identity FROM discovery_admission WHERE tmdb_id='710295' AND state='current'")[0];
  assert.ok(row.generation>=1&&row.observation_key===null,'the real writer stores a generation and no observation key for this entry');
  assert.deepEqual(sources(file).map(item=>item.value),['Вульфмен'],'the proven title reaches the canonical source through the real writer');
  assert.equal((await titleOf(file)).value,'Вульфмен');
  const applied=()=>rows(file,"SELECT request_id FROM canonical_write_receipt WHERE operation='film_localization_projection' AND state='applied'").length;
  assert.equal(applied(),1);
  // a repeat of the same content in a LATER generation (lost response, re-run): settled, no second publication
  const again=await Authority.upsertAdmissions(env,{tmdb_710295:wolfEntry()},{lease:taken.lease,canonicalDeadline:Date.now()+60000});
  assert.deepEqual(again.written,['tmdb_710295']);
  assert.ok(rows(file,"SELECT generation FROM discovery_admission WHERE tmdb_id='710295' AND state='current'")[0].generation>row.generation,'the real writer moves the generation on every upsert');
  assert.equal(applied(),1,'the same observation is not published twice');assert.equal(sources(file).length,1);
 }finally{if(previous===undefined)delete globalThis.CanonicalDiscoveryAdmission;else globalThis.CanonicalDiscoveryAdmission=previous;}
}
// P1.5a: the PREPARED single-target repair (src/discovery-title-proof-repair.js), exercised through the real Discovery authority (lease, generation fence), the real admission writer and the real projection unit. Not wired anywhere; offline only.
{
 const Authority=await import(pathToFileURL(path.join(SRC,'discovery-authority.js')).href);
 const Repair=await import(pathToFileURL(path.join(SRC,'discovery-title-proof-repair.js')).href);
 const {MemoryBucket}=await import('./memory-bucket.mjs');
 const historical=()=>{const {titleSource,...rest}=wolfEntry();return rest;};
 const detail=(over={})=>({id:710295,title:'Вульфмен',original_title:'Wolf Man',translations:{translations:[{iso_639_1:'ru',data:{title:'Вульфмен'}}]},...over});
 const fresh=async()=>{
  const file=database('open');world(file);
  assert.equal(sqlite(file,"UPDATE discovery_authority SET mode='d1', cutover='open' WHERE id=1").status,0);
  const base=envOf(file),env={...base,BUCKET:new MemoryBucket(),discoveryLease:null};
  const taken=await Authority.acquireLease(env,{programmeRunId:null,role:'epg'});env.discoveryLease=taken.lease;
  await Authority.ingestLedger(env,{programmeRunId:'run-repair',handoff:true,lease:taken.lease,items:(async function*(){yield {key:'obs-r',title:'W',normalizedTitle:'w',year:2025,durations:[100],shows:[],seenInLatestSnapshot:true,lastAiring:Date.now()+3600000};})()});
  assert.deepEqual((await Authority.upsertAdmissions(env,{tmdb_710295:historical()},{lease:taken.lease})).written,['tmdb_710295']);
  return {file,env,lease:taken.lease};
 };
 const applied=file=>rows(file,"SELECT request_id FROM canonical_write_receipt WHERE operation='film_localization_projection' AND state='applied'").length;
 const snapshot=file=>JSON.stringify([rows(file,"SELECT film_id,generation,state,payload_json FROM discovery_admission ORDER BY film_id"),rows(file,'SELECT * FROM film_localization_source'),rows(file,"SELECT count(*) AS n FROM canonical_write_receipt")]);
 const counted=detailValue=>{const calls={n:0};return {calls,fetchDetail:async id=>{calls.n++;assert.equal(String(id),'710295');return detailValue;}};};
 // parity of the proof rule with the acquisition's own `movieTitleSource` on the same fixtures
 {
  const context=vm.createContext({TextDecoder,Date,Map,Set,Number,String,JSON,Math,RegExp,Error,Promise,AbortSignal,fetch,console,URL,URLSearchParams});
  vm.runInContext(fs.readFileSync('src/domain/scored-resolution.js','utf8')+'\nglobalThis.showMatchBasis=showMatchBasis;',context);
  vm.runInContext(fs.readFileSync('src/sources.js','utf8')+';globalThis.mergeCatalogIdentity=mergeCatalogIdentity;',context);
  vm.runInContext(fs.readFileSync(path.join(SRC,'discovery.js'),'utf8')+';globalThis.movieTitleSource=movieTitleSource;',context);
  const same=(movie,title)=>{context.args=[movie,null,()=>'2026-12-09T10:00:00.000Z'];const a=JSON.parse(JSON.stringify(vm.runInContext('movieTitleSource(...args)',context)));const b=Repair.titleProofFromDetail(movie,title,()=>'2026-12-09T10:00:00.000Z');return [a,b];};
  for(const movie of [detail(),detail({translations:{translations:[{iso_639_1:'uk',data:{title:'Вульфмен'}}]}}),detail({translations:{translations:[{iso_639_1:'ru',data:{title:'Другое'}}]}}),detail({title:'Wolf Man',translations:{translations:[{iso_639_1:'ru',data:{title:'Wolf Man'}}]}}),detail({original_title:' '}),{id:1}]){
   const [a,b]=same(movie,typeof movie.title==='string'?movie.title.trim():'');
   // the acquisition does not require Cyrillic here (the admission producer does); the repair is stricter, never looser
   if(b)assert.deepEqual(b,a,'the repair proof equals the acquisition proof'); else assert.ok(a===null||!/[а-яё]/i.test(movie.title||''),'the repair refuses only what the producer would refuse anyway');
  }
 }
 // preflight is read only and reports the pins
 {
  const {file,env}=await fresh();
  const before=snapshot(file);
  const pre=await Repair.preflightTitleProofRepair(env,{tmdbId:'710295',now:()=>T});
  assert.equal(pre.state,'ready');assert.equal(pre.filmId,WOLF);assert.equal(pre.sourceRows,0);assert.equal(snapshot(file),before,'preflight writes nothing');
  assert.equal((await Repair.preflightTitleProofRepair(env,{tmdbId:'abc'})).reason,'invalid_tmdb_id');
  assert.equal((await Repair.preflightTitleProofRepair(env,{tmdbId:'999'})).reason,'no_current_admission');
 }
 // the happy path: ONE provider call, the admission commit, then the projection commit; the Events source now has the title
 {
  const {file,env,lease}=await fresh();
  const pre=await Repair.preflightTitleProofRepair(env,{tmdbId:'710295',now:()=>T});
  const {calls,fetchDetail}=counted(detail());
  const out=await Repair.applyTitleProofRepair(env,{tmdbId:'710295',pins:pre.pins,fetchDetail,lease,now:()=>T});
  assert.deepEqual([out.state,out.providerCalls,out.commits.admission,out.commits.projection],['done',1,'written','applied']);
  assert.equal(calls.n,1);
  const row=rows(file,"SELECT generation,payload_json FROM discovery_admission WHERE tmdb_id='710295' AND state='current'")[0];
  assert.ok(row.generation>pre.pins.generation,'the proof moved the admission to a new generation');
  assert.deepEqual(JSON.parse(row.payload_json).titleSource,{source:'tmdb',language:'ru',languageBasis:'explicit',languageValue:'Вульфмен',originalTitle:'Wolf Man',observedAt:T});
  assert.deepEqual(sources(file).map(item=>item.value),['Вульфмен']);assert.equal((await titleOf(file)).value,'Вульфмен');assert.equal(applied(file),1);
  // the same call again: the proof is stored, no provider call, the projection is settled
  const second=counted(detail());
  const again=await Repair.applyTitleProofRepair(env,{tmdbId:'710295',pins:pre.pins,fetchDetail:second.fetchDetail,lease,now:()=>T});
  assert.deepEqual([again.state,again.providerCalls,again.commits.admission,again.commits.projection],['done',0,'present','noop']);
  assert.equal(second.calls.n,0);assert.equal(applied(file),1,'no second publication');
  assert.equal((await Repair.preflightTitleProofRepair(env,{tmdbId:'710295',now:()=>T})).state,'proven');
 }
 // refusals write nothing and a moved row never reaches the provider
 {
  const {file,env,lease}=await fresh();
  const pre=await Repair.preflightTitleProofRepair(env,{tmdbId:'710295',now:()=>T});
  const before=snapshot(file);
  const cases=[['pins moved',{pins:{...pre.pins,generation:pre.pins.generation+1},detail:detail()},'pins_moved',0],['no pins',{pins:null,detail:detail()},'pins_required',0],['another title digest',{pins:{...pre.pins,payloadDigest:'0'.repeat(64)},detail:detail()},'pins_moved',0],['no ru translation',{pins:pre.pins,detail:detail({translations:{translations:[{iso_639_1:'en',data:{title:'Вульфмен'}}]}})},'no_proof',1],['another film id',{pins:pre.pins,detail:detail({id:1})},'provider_identity_mismatch',1],['the title differs from the stored one',{pins:pre.pins,detail:detail({title:'Волк',translations:{translations:[{iso_639_1:'ru',data:{title:'Волк'}}]}})},'no_proof',1]];
  for(const [label,item,reason,calls] of cases){
   const probe=counted(item.detail);
   const out=await Repair.applyTitleProofRepair(env,{tmdbId:'710295',pins:item.pins,fetchDetail:probe.fetchDetail,lease,now:()=>T});
   assert.deepEqual([out.state,out.reason,probe.calls.n],['refused',reason,calls],label);
   assert.equal(snapshot(file),before,label+': nothing written');
  }
  const failing=await Repair.applyTitleProofRepair(env,{tmdbId:'710295',pins:pre.pins,fetchDetail:async()=>{throw new Error('upstream');},lease,now:()=>T});
  assert.deepEqual([failing.state,failing.reason,failing.providerCalls],['refused','provider_failed',1]);assert.equal(snapshot(file),before);
 }
 // lost reply on the admission commit: the write landed, the caller saw an error. The repeat finds the proof, calls no provider and finishes the projection.
 {
  const {file,env,lease}=await fresh();
  const pre=await Repair.preflightTitleProofRepair(env,{tmdbId:'710295',now:()=>T});
  let armed=true;
  const lossy={...env,DB:{...env.DB,batch:async(...args)=>{const result=await env.DB.batch(...args);if(armed&&JSON.stringify(args).includes('$.titleSource')){armed=false;throw Object.assign(new Error('lost reply'),{code:'discovery_unavailable'});}return result;}}};
  const first=counted(detail());
  const out=await Repair.applyTitleProofRepair(lossy,{tmdbId:'710295',pins:pre.pins,fetchDetail:first.fetchDetail,lease,now:()=>T});
  assert.equal(out.state,'unknown');assert.equal(first.calls.n,1);assert.equal(sources(file).length,0,'the projection did not run');
  const second=counted(detail());
  const fin=await Repair.applyTitleProofRepair(env,{tmdbId:'710295',pins:pre.pins,fetchDetail:second.fetchDetail,lease,now:()=>T});
  assert.deepEqual([fin.state,fin.providerCalls,fin.commits.admission,fin.commits.projection],['done',0,'present','applied']);assert.equal(applied(file),1);
 }
 // partial completion: the projection commit fails after the admission commit; the repeat (or the ordinary catch-up) completes it without a second proof write
 {
  const {file,env,lease}=await fresh();
  const pre=await Repair.preflightTitleProofRepair(env,{tmdbId:'710295',now:()=>T});
  let armed=true;
  const broken={...env,DB:{...env.DB,batch:async(...args)=>{if(armed&&JSON.stringify(args).includes('film_localization_source')){armed=false;throw Object.assign(new Error('boom'),{code:'discovery_unavailable'});}return env.DB.batch(...args);}}};
  const out=await Repair.applyTitleProofRepair(broken,{tmdbId:'710295',pins:pre.pins,fetchDetail:counted(detail()).fetchDetail,lease,now:()=>T});
  assert.equal(out.commits.admission,'written');assert.ok(['partial'].includes(out.state)||out.commits.projection!=='applied','the projection is not done');assert.equal(sources(file).length,0);
  const generation=rows(file,"SELECT generation FROM discovery_admission WHERE tmdb_id='710295' AND state='current'")[0].generation;
  // a repeat of the repair never calls the provider again and never writes the proof twice; the unfinished projection receipt is retryable and belongs to the origin's own reconcile (which no per-target repair can narrow), so the repeat reports it as partial
  const repeat=await Repair.applyTitleProofRepair(env,{tmdbId:'710295',pins:pre.pins,fetchDetail:counted(detail()).fetchDetail,lease,now:()=>T});
  assert.deepEqual([repeat.providerCalls,repeat.commits.admission],[0,'present']);
  assert.equal(rows(file,"SELECT generation FROM discovery_admission WHERE tmdb_id='710295' AND state='current'")[0].generation,generation,'the proof is not written twice');
  // the ordinary Discovery call finishes it (reconcile of its own origin, later clock past the retry delay), once
  const fin=await admitDiscoveryFilms(envOf(file),{films:{},written:[],now:()=>'2026-11-13T23:00:00.000Z',sweepLimit:0,localizationLimit:5});
  assert.ok((fin.reconciled||0)+(fin.localized||0)+(fin.localizationSettled||0)>=1,'the ordinary call settles the projection');
  assert.equal(applied(file),1);
  assert.equal(sources(file).length,1);
 }
 // P1.5b: pins are always required and bind holders, content and the authorized observation; nothing is built on an unrelated stored proof
 {
  const {file,env,lease}=await fresh();
  const pre=await Repair.preflightTitleProofRepair(env,{tmdbId:'710295',now:()=>T});
  const before=snapshot(file);
  for(const [label,pins,reason] of [['missing base digest',{...pre.pins,baseDigest:undefined},'pins_required'],['no planned observation',{...pre.pins,plannedObservedAt:null},'pins_required'],['another holder film',{...pre.pins,admissionFilmId:'tmdb_1'},'pins_moved'],['another canonical identity',{...pre.pins,canonicalIdentity:'tmdb:1'},'pins_moved'],['another Film',{...pre.pins,filmId:'film:tmdb:1'},'pins_moved'],['another content digest',{...pre.pins,baseDigest:'0'.repeat(64)},'pins_moved'],['an observation from the future',{...pre.pins,plannedObservedAt:'2099-01-01T00:00:00.000Z'},'pins_moved']]){
   const probe=counted(detail());
   const out=await Repair.applyTitleProofRepair(env,{tmdbId:'710295',pins,fetchDetail:probe.fetchDetail,lease,now:()=>T});
   assert.deepEqual([out.state,out.reason,probe.calls.n],['refused',reason,0],label);assert.equal(snapshot(file),before,label);
  }
  // an unrelated proof (another observation time) is stored: no provider call, no projection, no claim that the repair is done
  const other={source:'tmdb',language:'ru',languageBasis:'explicit',languageValue:'Вульфмен',observedAt:'2026-01-01T00:00:00.000Z'};
  assert.equal((await Authority.applyTitleProof(env,{filmId:'tmdb_710295',tmdbId:'710295',title:'Вульфмен',expectedGeneration:pre.pins.generation,titleSource:other},{lease})).status,'written');
  const probe=counted(detail());
  const out=await Repair.applyTitleProofRepair(env,{tmdbId:'710295',pins:pre.pins,fetchDetail:probe.fetchDetail,lease,now:()=>T});
  assert.deepEqual([out.state,out.reason,out.providerCalls,probe.calls.n,out.commits.projection],['refused','stored_proof_not_authorized',0,0,null]);
  assert.equal(sources(file).length,0);assert.equal(applied(file),0);
 }
 // the gate and the lease are checked BEFORE the provider request
 {
  const {file,env,lease}=await fresh();
  const pre=await Repair.preflightTitleProofRepair(env,{tmdbId:'710295',now:()=>T});
  const before=snapshot(file);
  for(const [label,held] of [['no lease',null],['a lease nobody holds',{id:'not-the-holder'}]]){
   const probe=counted(detail());
   const out=await Repair.applyTitleProofRepair(env,{tmdbId:'710295',pins:pre.pins,fetchDetail:probe.fetchDetail,lease:held,now:()=>T});
   assert.deepEqual([out.state,out.reason,probe.calls.n],['refused','discovery_lease',0],label);assert.equal(snapshot(file),before,label);
  }
  await Authority.releaseLease(env,lease);
  const probe=counted(detail());
  const out=await Repair.applyTitleProofRepair(env,{tmdbId:'710295',pins:pre.pins,fetchDetail:probe.fetchDetail,lease,now:()=>T});
  assert.deepEqual([out.state,out.reason,probe.calls.n],['refused','discovery_lease',0],'a released lease');assert.equal(snapshot(file),before);
 }
 // the admission moves between the two commits: the projection unit is bound to the exact generation and proof, writes nothing and the repair says `moved`
 {
  const {file,env,lease}=await fresh();
  const pre=await Repair.preflightTitleProofRepair(env,{tmdbId:'710295',now:()=>T});
  let landed=false;const racing={...env,DB:{...env.DB,batch:async(...args)=>{const result=await env.DB.batch(...args);if(JSON.stringify(args).includes('$.titleSource'))landed=true;return result;},prepare:(sql,...rest)=>{if(landed&&String(sql).includes('observation_key,canonical_identity FROM discovery_admission')){landed=false;assert.equal(sqlite(file,"UPDATE discovery_admission SET generation=generation+1 WHERE tmdb_id='710295' AND state='current'").status,0);}return env.DB.prepare(sql,...rest);}}};
  const out=await Repair.applyTitleProofRepair(racing,{tmdbId:'710295',pins:pre.pins,fetchDetail:counted(detail()).fetchDetail,lease,now:()=>T});
  assert.deepEqual([out.state,out.commits.admission,out.commits.projection],['moved','written','moved']);
  assert.equal(sources(file).length,0);assert.equal(applied(file),0);
  // the same binding of the unit itself
  const Producer=await load('canonical-discovery-admission-producer.js');assert.equal((await Producer.applyDiscoveryLocalization(env,{tmdbId:'710295',now:()=>T,expect:{generation:1,observedAt:T,languageValue:'Вульфмен'}})).state,'moved');
 }
 // `done` is claimed only from the readback: a projection that reports `noop` while the Film has no discovery source is `partial`
 {
  const {file,env,lease}=await fresh();
  const pre=await Repair.preflightTitleProofRepair(env,{tmdbId:'710295',now:()=>T});
  const lying={...env,DB:{...env.DB,batch:async(...args)=>{if(JSON.stringify(args).includes('INSERT INTO film_localization_source')||JSON.stringify(args).includes('film_localization_source')&&JSON.stringify(args).includes('observation_key')){return {results:[],success:true};}return env.DB.batch(...args);}}};
  const out=await Repair.applyTitleProofRepair(lying,{tmdbId:'710295',pins:pre.pins,fetchDetail:counted(detail()).fetchDetail,lease,now:()=>T});
  assert.notEqual(out.state,'done','no done without the source row');assert.equal(sources(file).length,0);
 }
 // P1.5c: the pinned canonical holder is fenced across the commits WITHOUT any change of the admission generation
 {
  const moveClaim=file=>{seedFilm(file,'film:other',{title:'Other'});assert.equal(sqlite(file,"UPDATE film_external_id SET film_id='film:other' WHERE scheme='tmdb' AND value='710295'").status,0);};
  // between the commits: the unit resolves another holder and writes nothing
  {
   const {file,env,lease}=await fresh();
   const pre=await Repair.preflightTitleProofRepair(env,{tmdbId:'710295',now:()=>T});
   let landed=false;
   const racing={...env,DB:{...env.DB,batch:async(...args)=>{const result=await env.DB.batch(...args);if(JSON.stringify(args).includes('$.titleSource'))landed=true;return result;},prepare:(sql,...rest)=>{if(landed&&String(sql).includes('observation_key,canonical_identity FROM discovery_admission')){landed=false;moveClaim(file);}return env.DB.prepare(sql,...rest);}}};
   const generation=()=>rows(file,"SELECT generation FROM discovery_admission WHERE tmdb_id='710295' AND state='current'")[0].generation;
   const out=await Repair.applyTitleProofRepair(racing,{tmdbId:'710295',pins:pre.pins,fetchDetail:counted(detail()).fetchDetail,lease,now:()=>T});
   assert.deepEqual([out.state,out.reason,out.commits.projection],['moved','holder_moved_before_projection','moved']);
   assert.equal(sources(file).length,0,'nothing is published to the other Film');assert.equal(applied(file),0);
   assert.equal(rows(file,"SELECT count(*) AS n FROM film_localization_source WHERE film_id='film:other'")[0].n,0);assert.ok(generation()>pre.pins.generation);
  }
  // after the projection, before the readback: the publication happened for the pinned Film, but the claim moved, so the operation is not reported done
  {
   const {file,env,lease}=await fresh();
   const pre=await Repair.preflightTitleProofRepair(env,{tmdbId:'710295',now:()=>T});
   let projected=false;
   const racing={...env,DB:{...env.DB,batch:async(...args)=>{const result=await env.DB.batch(...args);if(JSON.stringify(args).includes('film_localization_source')&&JSON.stringify(args).includes('observation_key'))projected=true;return result;},prepare:(sql,...rest)=>{if(projected&&String(sql).includes("FROM film_external_id WHERE scheme='tmdb' AND value=? AND trusted=1")){projected=false;moveClaim(file);}return env.DB.prepare(sql,...rest);}}};
   const out=await Repair.applyTitleProofRepair(racing,{tmdbId:'710295',pins:pre.pins,fetchDetail:counted(detail()).fetchDetail,lease,now:()=>T});
   assert.deepEqual([out.state,out.reason],['moved','holder_moved_before_readback']);
  }
  // an unrelated NEWER observation of the same value is not this operation's publication
  {
   const {file,env,lease}=await fresh();
   const pre=await Repair.preflightTitleProofRepair(env,{tmdbId:'710295',now:()=>T});
   assert.equal(sqlite(file,"INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ('"+WOLF+"','discovery','Вульфмен','v-other','{\"language\":\"ru\",\"languageBasis\":\"explicit\",\"languageValue\":\"Вульфмен\"}','seed','2999-01-01T00:00:00.000Z','"+U+"')").status,0);
   const out=await Repair.applyTitleProofRepair(env,{tmdbId:'710295',pins:pre.pins,fetchDetail:counted(detail()).fetchDetail,lease,now:()=>T});
   assert.deepEqual([out.state,out.reason],['superseded','newer_observation_present']);assert.notEqual(out.state,'done');
  }
 }
 // P1.5d: an uncertain or lost first commit never re-observes under the old pins
 {
  const {file,env,lease}=await fresh();
  const pre=await Repair.preflightTitleProofRepair(env,{tmdbId:'710295',now:()=>T});
  // provider timeout: the request may have been sent, the observation is spent; a re-run with that evidence stops without a request
  const first=counted(detail());
  const timedOut=await Repair.applyTitleProofRepair(env,{tmdbId:'710295',pins:pre.pins,fetchDetail:async()=>{first.calls.n++;throw new Error('timeout');},lease,now:()=>T});
  assert.deepEqual([timedOut.state,timedOut.reason,timedOut.spent,timedOut.providerCalls],['refused','provider_failed',true,1]);
  const second=counted(detail());
  const again=await Repair.applyTitleProofRepair(env,{tmdbId:'710295',pins:pre.pins,fetchDetail:second.fetchDetail,lease,resume:{spent:true},now:()=>T});
  assert.deepEqual([again.state,again.reason,again.providerCalls,second.calls.n],['refused','observation_spent',0,0]);
  // commit 1 did not land (the batch never reached the database): unknown, with the observation carried; the re-run writes it without a request
  const lost={...env,DB:{...env.DB,batch:async(...args)=>{if(JSON.stringify(args).includes('$.titleSource'))throw Object.assign(new Error('not landed'),{code:'discovery_unavailable'});return env.DB.batch(...args);}}};
  const third=counted(detail());
  const unknown=await Repair.applyTitleProofRepair(lost,{tmdbId:'710295',pins:pre.pins,fetchDetail:third.fetchDetail,lease,now:()=>T});
  assert.deepEqual([unknown.state,unknown.providerCalls,third.calls.n,!!unknown.resume?.proof],['unknown',1,1,true]);
  assert.equal(rows(file,"SELECT json_extract(payload_json,'$.titleSource') AS p FROM discovery_admission WHERE tmdb_id='710295' AND state='current'")[0].p,null,'no proof landed');
  const invalid=await Repair.applyTitleProofRepair(env,{tmdbId:'710295',pins:pre.pins,fetchDetail:counted(detail()).fetchDetail,lease,resume:{proof:{...unknown.resume.proof,languageValue:'Другое'}},now:()=>T});
  assert.equal(invalid.reason,'resume_evidence_invalid');
  const fourth=counted(detail());
  const fin=await Repair.applyTitleProofRepair(env,{tmdbId:'710295',pins:pre.pins,fetchDetail:fourth.fetchDetail,lease,resume:unknown.resume,now:()=>T});
  assert.deepEqual([fin.state,fin.providerCalls,fourth.calls.n,fin.commits.admission,fin.commits.projection],['done',0,0,'written','applied']);
  assert.equal(applied(file),1);
 }
 // the unit's own binding: holder Film, admission identity and canonical identity each refuse alone
 {
  const {env,lease}=await fresh();
  const pre=await Repair.preflightTitleProofRepair(env,{tmdbId:'710295',now:()=>T});
  const out=await Repair.applyTitleProofRepair(env,{tmdbId:'710295',pins:pre.pins,fetchDetail:counted(detail()).fetchDetail,lease,now:()=>T});
  assert.equal(out.state,'done');
  const Producer=await load('canonical-discovery-admission-producer.js');
  const good={generation:out.generation,observedAt:T,languageValue:'Вульфмен',filmId:pre.pins.filmId,admissionFilmId:pre.pins.admissionFilmId,canonicalIdentity:pre.pins.canonicalIdentity};
  assert.equal((await Producer.applyDiscoveryLocalization(env,{tmdbId:'710295',now:()=>T,expect:good})).state,'noop');
  for(const [label,change] of [['another Film',{filmId:'film:other'}],['another admission holder',{admissionFilmId:'tmdb_1'}],['another canonical identity',{canonicalIdentity:'tmdb:1'}]])assert.equal((await Producer.applyDiscoveryLocalization(env,{tmdbId:'710295',now:()=>T,expect:{...good,...change}})).state,'moved',label);
 }
 // the callable wrapper: lease taken and released, at most one TMDB request, nothing without the token
 {
  const {file,env,lease}=await fresh();
  const pre=await Repair.preflightTitleProofRepair(env,{tmdbId:'710295',now:()=>T});
  const before=snapshot(file);
  assert.deepEqual((({state,reason,providerCalls})=>({state,reason,providerCalls}))(await Repair.runTitleProofRepair(env,{tmdbId:'710295',pins:pre.pins,now:()=>T})),{state:'refused',reason:'tmdb_not_configured',providerCalls:0});
  const seen=[];
  const fetchImpl=async(url,init)=>{seen.push([url,init.headers.Authorization]);return {ok:true,json:async()=>detail()};};
  const withToken={...env,TMDB_API_READ_ACCESS_TOKEN:'token'};
  const held=await Repair.runTitleProofRepair(withToken,{tmdbId:'710295',pins:pre.pins,now:()=>T,fetchImpl});
  assert.deepEqual([held.state,held.reason,seen.length],['refused','lease_unavailable',0],'a live lease of another holder is not taken');assert.equal(snapshot(file),before);
  await Authority.releaseLease(env,lease);
  const busy=await Repair.runTitleProofRepair(withToken,{tmdbId:'710295',pins:pre.pins,now:()=>T,fetchImpl});
  assert.deepEqual([busy.state,busy.reason,busy.busy,seen.length],['refused','lease_unavailable','epg_priority',0],'the EPG priority pause of Discovery is honoured, no request');
  /* priority table absent (migration 0022 not applied): the pause is inert */assert.equal(sqlite(file,"DROP TABLE discovery_epg_priority").status,0);
  const out=await Repair.runTitleProofRepair(withToken,{tmdbId:'710295',pins:pre.pins,now:()=>T,fetchImpl});
  assert.deepEqual([out.state,out.reason,out.requests,out.providerCalls,out.lease?.released,seen.length],['done',undefined,1,1,true,1],JSON.stringify(out));
  assert.equal(seen[0][0],'https://api.themoviedb.org/3/movie/710295?language=ru-RU&append_to_response=credits,translations,alternative_titles');assert.equal(seen[0][1],'Bearer token');
  assert.equal((await Authority.readLease(env)).lease===null||(await Authority.readLease(env)).lease.expiresAt<=Date.now(),true,'the lease is released');
  const again=await Repair.runTitleProofRepair(withToken,{tmdbId:'710295',pins:pre.pins,now:()=>T,fetchImpl});
  assert.deepEqual([again.state,again.requests,seen.length],['done',0,1],'a repeat of the same pins makes no request');
  assert.equal(applied(file),1);
 }
 // the writer never overwrites another proof and never touches another row
 {
  const {file,env,lease}=await fresh();
  const pre=await Repair.preflightTitleProofRepair(env,{tmdbId:'710295',now:()=>T});
  const other={source:'tmdb',language:'ru',languageBasis:'explicit',languageValue:'Вульфмен',observedAt:'2026-01-01T00:00:00.000Z'};
  const mine={...other,observedAt:T};
  assert.equal((await Authority.applyTitleProof(env,{filmId:'tmdb_710295',tmdbId:'710295',title:'Вульфмен',expectedGeneration:pre.pins.generation,titleSource:other},{lease})).status,'written');
  assert.equal((await Authority.applyTitleProof(env,{filmId:'tmdb_710295',tmdbId:'710295',title:'Вульфмен',expectedGeneration:pre.pins.generation,titleSource:mine},{lease})).status,'changed','a stored proof is never replaced');
  assert.equal((await Authority.applyTitleProof(env,{filmId:'tmdb_710295',tmdbId:'710295',title:'Вульфмен',expectedGeneration:pre.pins.generation,titleSource:other},{lease})).status,'present','the same proof again is a repeat, not a second write');
  assert.equal((await Authority.applyTitleProof(env,{filmId:'tmdb_710295',tmdbId:'710295',title:'Вульфмен',expectedGeneration:pre.pins.generation,titleSource:other},{lease})).batches,0,'a repeat writes no batch');
  { // another proof lands between the read and the write at the SAME generation: the statement itself refuses to replace it
   const raced=await fresh();let armed=true;
   const racing={...raced.env,DB:{...raced.env.DB,batch:async(...args)=>{if(armed&&JSON.stringify(args).includes('$.titleSource')){armed=false;assert.equal(sqlite(raced.file,"UPDATE discovery_admission SET payload_json=json_set(payload_json,'$.titleSource',json('{\"source\":\"tmdb\",\"language\":\"ru\",\"languageBasis\":\"explicit\",\"languageValue\":\"Вульфмен\",\"observedAt\":\"2026-01-01T00:00:00.000Z\"}')) WHERE tmdb_id='710295'").status,0);}return raced.env.DB.batch(...args);}}};
   const lost=await Authority.applyTitleProof(racing,{filmId:'tmdb_710295',tmdbId:'710295',title:'Вульфмен',expectedGeneration:pre.pins.generation,titleSource:mine},{lease:raced.lease});
   assert.equal(lost.status,'changed');assert.equal(JSON.parse(rows(raced.file,"SELECT payload_json FROM discovery_admission WHERE tmdb_id='710295'")[0].payload_json).titleSource.observedAt,'2026-01-01T00:00:00.000Z','the earlier proof is kept');
  }
  { const second=await fresh();const stale=await Authority.applyTitleProof(second.env,{filmId:'tmdb_710295',tmdbId:'710295',title:'Вульфмен',expectedGeneration:1,titleSource:other},{lease:second.lease});assert.equal(stale.status,'changed','a row that moved since the read is refused');assert.equal(JSON.parse(rows(second.file,"SELECT payload_json FROM discovery_admission WHERE tmdb_id='710295'")[0].payload_json).titleSource,undefined); }
  await assert.rejects(Authority.applyTitleProof(env,{filmId:'tmdb_710295',tmdbId:'710295',title:'Вульфмен',expectedGeneration:1,titleSource:{...other,languageValue:'Другое'}},{lease}),code('discovery_conflict'));
 }
}
console.log('discovery-title-source: ok');
