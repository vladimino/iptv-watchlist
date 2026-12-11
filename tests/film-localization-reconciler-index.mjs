// AIR-876 / ADR 0243 decision 3 (§8/§10, slice S3b): the index-only reconcile outcome and the full index parity report of the
// bounded localization reconciler, on real SQLite (the sqlite3-CLI D1 stand-in) over the real migration chain. Index maintenance is
// unconditional once the 0060 tables are present (AIR-877 stage 1 retired the static dark gate and its test slot). No Worker, R2
// or production access, no production invocation: the module remains dormant and these fixtures are its only caller.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const load=name=>import(pathToFileURL(path.resolve('src',name)).href);
const R=await load('film-localization-reconciler.js');
const {filmSearchIndexReadback}=await load('film-search-index-writer.js');
const {buildFilmSearchRows,planFilmSearchReplace}=await load('domain/film-search-index.js');

// A genuinely absent 0060 schema (a pre-0060 database) is the only state left in which the legacy reconciler path runs: the tests make it by renaming both tables away and back.
const hideIndex=file=>exec(file,'ALTER TABLE film_search_term RENAME TO hidden_film_search_term;ALTER TABLE film_search_sort RENAME TO hidden_film_search_sort');
const showIndex=file=>exec(file,'ALTER TABLE hidden_film_search_term RENAME TO film_search_term;ALTER TABLE hidden_film_search_sort RENAME TO film_search_sort');

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-film-reconciler-index-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const exec=(file,text)=>{const r=sqlite(file,text);assert.equal(r.status,0,r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const one=(file,text)=>Object.values(rows(file,text)[0]||{})[0];
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
function templateFile(name,upto){
 const file=path.join(root,name);
 const numbered=chain.map(n=>({n,number:Number(n.slice(0,4))})).filter(item=>upto===null||item.number<=upto);
 exec(file,numbered.map(item=>fs.readFileSync('migrations/'+item.n,'utf8')).join('\n'));
 return file;
}
const template=templateFile('template.sqlite',null);
const legacyTemplate=templateFile('template-v59.sqlite',59);
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');";
let n=0;
function database({owner='d1',from=null}={}){
 const file=path.join(root,'e-'+(n++)+'.sqlite');
 fs.copyFileSync(from||template,file);
 exec(file,"UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"+BASELINE);
 if(owner==='d1')exec(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
 return file;
}
const q=value=>value==null?'NULL':"'"+String(value).replace(/'/g,"''")+"'";
const code=expected=>error=>{assert.equal(error.code,expected,error.stack);return true;};
const T='2026-11-25T10:00:00.000Z',T1='2026-11-25T11:00:00.000Z',T2='2026-11-25T12:00:00.000Z',T3='2026-11-25T13:00:00.000Z';
const FID='film:tmdb:1656';
const seedFilm=(file,id=FID,tmdb='1656',originalTitle=null)=>exec(file,"INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ("+q(id)+",1,"+q('tmdb:'+tmdb)+","+q(originalTitle)+","+q(T)+");INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ("+q(id)+",'tmdb',"+q(tmdb)+",1,0,NULL);");
const sourceRow=(file,id,source,value,observedAt,requestId='hist-1')=>exec(file,"INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ("+q(id)+","+q(source)+","+q(value)+",'v1','null',"+q(requestId)+","+q(observedAt)+","+q(observedAt)+")");
const dimRow=(file,id=FID)=>rows(file,"SELECT status,source,value,authority,updated_at FROM film_dimension WHERE dimension='localization' AND film_id="+q(id))[0]||null;
const healthyRow=(file,value,id=FID)=>exec(file,"INSERT INTO film_dimension (film_id,dimension,status,source,source_version,provenance_json,value,authority,attempts,next_action,updated_at) VALUES ("+q(id)+",'localization','provisional','tmdb','v1',NULL,"+q(value)+",NULL,0,'none',"+q(T1)+")");
const revision=(file,id=FID)=>Number(one(file,"SELECT COALESCE((SELECT revision FROM canonical_revision WHERE kind='film' AND id="+q(id)+"),0)")??0);
const receipts=file=>rows(file,"SELECT request_id,operation,origin,target_id,state,applied_revision,planned_revision,content_digest FROM canonical_write_receipt ORDER BY request_id");
const ownerPayload=value=>JSON.stringify({localization:{status:'reviewed',value,provenance:{authority:'owner'},updatedAt:T}});
const addOwner=(file,{key='tmdb_1656',link=FID,value='Жара'}={})=>exec(file,"INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film',"+q(key)+","+q(ownerPayload(value))+","+q(link)+",'verified',1)");
const ownerCommit=(file,{key='tmdb_1656',value})=>exec(file,"UPDATE owner_review_authority SET generation=generation+1 WHERE id=1;UPDATE owner_review_entry SET generation=(SELECT generation FROM owner_review_authority WHERE id=1);"+(value===null?"DELETE FROM owner_review_entry WHERE source_key="+q(key)+";":"UPDATE owner_review_entry SET payload_json="+q(ownerPayload(value))+" WHERE source_key="+q(key)+";"));
const clock=()=>T3;
const memory=()=>{const log={records:[],settles:[]};return {log,record:async intent=>{log.records.push(intent);},settle:async(intent,result)=>{log.settles.push({requestId:intent.requestId,...result});}};};
const envOf=file=>({DB:d1Standin(file)});
// Seed the stored index unit of one Film from explicit builder inputs (the exact rows a healthy writer would have written).
async function seedIndex(file,id,input){
 const db=d1Standin(file),unit=buildFilmSearchRows({filmId:id,...input});
 await db.batch(planFilmSearchReplace(unit).map(item=>db.prepare(item.sql).bind(...item.params)));
 return unit;
}
const storedTerms=(file,id=FID)=>rows(file,"SELECT kind,term,name_id,src_mask FROM film_search_term WHERE film_id="+q(id)+" ORDER BY kind,term,name_id");
const storedSort=(file,id=FID)=>rows(file,"SELECT sort_key,unnamed FROM film_search_sort WHERE film_id="+q(id))[0]||null;
const healthyFilm=async(file,id=FID,value='Схватка TMDB',input={})=>{seedFilm(file,id,id.split(':').at(-1));sourceRow(file,id,'tmdb',value,T1);healthyRow(file,value,id);return seedIndex(file,id,{displayTitle:value,originalTitle:null,aliases:[],...input});};
// A D1 binding that COMMITS the batch containing an index write and then loses the reply (the caller never learns the outcome).
const lossy=file=>{const db=d1Standin(file),real=db.batch.bind(db);let armed=true;db.batch=async statements=>{const result=await real(statements);if(armed&&statements.some(item=>/(INSERT INTO|DELETE FROM) film_search_term/.test(item.text))){armed=false;throw new Error('D1_ERROR: network connection lost');}return result;};return {DB:db};};

// ---- 1. Healthy projection + MISSING index: the index-only outcome (version 2 intent, projection byte-identical) ----
{
 const file=database();seedFilm(file);sourceRow(file,FID,'tmdb','Схватка TMDB',T1);healthyRow(file,'Схватка TMDB');
 const env=envOf(file),before=dimRow(file);
 const dry=await R.dryRunLocalizationReconcile(env,{now:clock});
 assert.deepEqual([dry.examined,dry.stale.length,dry.indexStale.length,dry.noop,dry.wouldWrite],[1,0,1,0,1],'a healthy projection with no index is index-stale, never noop');
 assert.deepEqual([dry.indexStale[0].id,dry.indexStale[0].projectionState,dry.indexStale[0].indexTier,dry.indexStale[0].indexPreImage],[FID,'noop','automatic',{terms:[],sort:null}]);
 const run=await R.applyLocalizationReconcile(env,{runId:'idx-1',checkpoint:memory(),now:clock});
 assert.deepEqual([run.written.length,run.indexStale,run.noop,run.stopped],[1,1,0,null]);
 const intent=run.written[0];
 assert.equal(intent.version,2,'an index-assessed write is a version 2 intent');
 assert.deepEqual(intent.preImage,intent.postImage,'the projection images are equal: the index-only outcome writes no dimension row');
 assert.deepEqual(intent.indexPreImage,{terms:[],sort:null});
 assert.equal(intent.indexPostImage.sort.sortKey,'схватка tmdb');
 assert.ok(intent.indexPostImage.terms.length>3,'term, gram and token rows are bound in the post-image');
 assert.deepEqual(dimRow(file),before,'the healthy dimension row is byte-identical after the index-only repair');
 assert.equal(revision(file),1,'one revision bump for the index-only write');
 assert.equal(receipts(file).length,1);
 assert.equal((await filmSearchIndexReadback(env.DB,{filmId:FID,displayTitle:'Схватка TMDB',originalTitle:null,aliases:[]})).state,'exact','the stored unit is exactly the authority-derived unit');
 const again=await R.applyLocalizationReconcile(env,{runId:'idx-1b',checkpoint:memory(),now:clock});
 assert.deepEqual([again.written.length,again.noop,again.indexStale,receipts(file).length,revision(file)],[0,1,0,1,1],'noop only on full parity (projection and index)');
}

// ---- 2. Healthy projection + STALE / EXTRA term or sort: exact comparison catches every difference ----
{
 // stale title in the index (the projection already moved): the old rows are replaced wholesale
 const file=database();await healthyFilm(file,FID,'Схватка TMDB',{displayTitle:'Старое Название'});
 const dry=await R.dryRunLocalizationReconcile(envOf(file),{now:clock});
 assert.deepEqual([dry.stale.length,dry.indexStale.length,dry.noop],[0,1,0]);
 const run=await R.applyLocalizationReconcile(envOf(file),{runId:'idx-2',checkpoint:memory(),now:clock});
 assert.equal(run.written.length,1);
 assert.equal(Number(one(file,"SELECT COUNT(*) c FROM film_search_term WHERE film_id="+q(FID)+" AND term='старое название'")),0,'the stale name row is gone');
 assert.equal((await filmSearchIndexReadback(envOf(file).DB,{filmId:FID,displayTitle:'Схватка TMDB',originalTitle:null,aliases:[]})).state,'exact');
 // an EXTRA row on an otherwise exact unit
 const file2=database();await healthyFilm(file2);
 exec(file2,"INSERT INTO film_search_term (kind,term,film_id,name_id,src_mask) VALUES ('gram',"+q('zzz')+","+q(FID)+",0,1)");
 const dry2=await R.dryRunLocalizationReconcile(envOf(file2),{now:clock});
 assert.deepEqual([dry2.indexStale.length,dry2.noop],[1,0],'an extra term row is a difference, never silently tolerated');
 await R.applyLocalizationReconcile(envOf(file2),{runId:'idx-2b',checkpoint:memory(),now:clock});
 assert.equal(Number(one(file2,"SELECT COUNT(*) c FROM film_search_term WHERE film_id="+q(FID)+" AND term='zzz'")),0,'the extra row is removed');
 assert.equal((await R.dryRunLocalizationReconcile(envOf(file2),{now:clock})).noop,1);
 // a MISSING sort row with exact terms
 const file3=database();await healthyFilm(file3);
 exec(file3,"DELETE FROM film_search_sort WHERE film_id="+q(FID));
 const dry3=await R.dryRunLocalizationReconcile(envOf(file3),{now:clock});
 assert.deepEqual([dry3.indexStale.length,dry3.indexStale[0].indexPreImage.sort],[1,null]);
 await R.applyLocalizationReconcile(envOf(file3),{runId:'idx-2c',checkpoint:memory(),now:clock});
 assert.deepEqual(storedSort(file3),{sort_key:'схватка tmdb',unnamed:0});
 // a WRONG sort key with exact terms
 const file4=database();await healthyFilm(file4);
 exec(file4,"UPDATE film_search_sort SET sort_key='wrong' WHERE film_id="+q(FID));
 assert.equal((await R.dryRunLocalizationReconcile(envOf(file4),{now:clock})).indexStale.length,1,'a wrong sort row alone is a difference');
}

// ---- 3. Combined projection + index write in ONE fenced batch and receipt ----
{
 const file=database();seedFilm(file);sourceRow(file,FID,'tmdb','Схватка TMDB',T1);
 await seedIndex(file,FID,{displayTitle:'Схватка TMDB',originalTitle:null,aliases:[]});
 exec(file,"DELETE FROM film_search_term WHERE film_id="+q(FID)+" AND kind='gram' AND term='схв'");
 const dry=await R.dryRunLocalizationReconcile(envOf(file),{now:clock});
 assert.deepEqual([dry.stale.length,dry.indexStale[0]?.indexState??null,dry.stale[0].indexState],[1,null,'stale'],'a stale projection dominates the classification; its index is stale against the post-write unit');
 const runs=await R.applyLocalizationReconcile(envOf(file),{runId:'idx-3',checkpoint:memory(),now:clock});
 assert.deepEqual([runs.written.length,runs.written[0].version,revision(file)],[1,2,1],'one intent, one revision bump');
 assert.ok(runs.written[0].postImage&&runs.written[0].postImage.value==='Схватка TMDB','the projection post-image is bound');
 assert.ok(runs.written[0].indexPreImage.terms.length<runs.written[0].indexPostImage.terms.length,'the missing gram is in the index post-image');
 assert.equal(dimRow(file)?.value,'Схватка TMDB');
 assert.deepEqual([receipts(file).length,receipts(file)[0].state],[1,'applied']);
 assert.equal((await filmSearchIndexReadback(envOf(file).DB,{filmId:FID,displayTitle:'Схватка TMDB',originalTitle:null,aliases:[]})).state,'exact');
 const again=await R.applyLocalizationReconcile(envOf(file),{runId:'idx-3b',checkpoint:memory(),now:clock});
 assert.deepEqual([again.written.length,again.noop],[0,1]);
}

// ---- 4. Owner conflict: index-only repair with NO winner; missing title; original-only title ----
{
 const file=database();seedFilm(file,FID,'1656','Original Name');
 exec(file,"INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES ("+q(FID)+",'alternative','Alias One',NULL)");
 addOwner(file,{key:'a',value:'Conflict Alpha'});addOwner(file,{key:'b',value:'Conflict Beta'});
 const dry=await R.dryRunLocalizationReconcile(envOf(file),{now:clock});
 assert.deepEqual([dry.held.length,dry.indexStale.length],[0,1],'a held projection with a stale index is an index-only repair, classified honestly');
 assert.deepEqual([dry.indexStale[0].reason,dry.indexStale[0].indexTier,dry.indexStale[0].projectionState],['owner_conflict','owner_conflict','held']);
 const run=await R.applyLocalizationReconcile(envOf(file),{runId:'idx-4',checkpoint:memory(),now:clock});
 assert.equal(run.written.length,1);
 assert.equal(run.written[0].indexPostImage.sort.sortKey,'original name','the conflict film sorts by its fallback original title, never by a chosen owner value');
 const names=storedTerms(file).filter(row=>row.kind==='name').map(row=>row.term);
 assert.deepEqual(names.sort(),['alias one','original name'],'only the non-conflicting names are indexed');
 assert.equal(rows(file,"SELECT term FROM film_search_term WHERE film_id="+q(FID)+" AND term IN ('conflict alpha','conflict beta')").length,0,'no conflicting owner value is indexed as a title');
 assert.equal(dimRow(file),null,'the held projection row is never written by the index-only repair');
 // the same conflict with an exact index: held, nothing written, never noop
 const file2=database();seedFilm(file2,FID,'1656','Original Name');
 exec(file2,"INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES ("+q(FID)+",'alternative','Alias One',NULL)");
 addOwner(file2,{key:'a',value:'Conflict Alpha'});addOwner(file2,{key:'b',value:'Conflict Beta'});
 await seedIndex(file2,FID,{displayTitle:null,originalTitle:'Original Name',aliases:['Alias One']});
 const run2=await R.applyLocalizationReconcile(envOf(file2),{runId:'idx-4b',checkpoint:memory(),now:clock});
 assert.deepEqual([run2.written.length,run2.held,run2.noop],[0,[{id:FID,reason:'owner_conflict',indexState:'exact'}],0],'an exact index under a held projection is held, not noop, and writes nothing');
 assert.equal(receipts(file2).length,0);
 // title missing entirely: no source, no original, no alias — the unnamed sort row is the whole unit
 const file3=database();seedFilm(file3);
 const dry3=await R.dryRunLocalizationReconcile(envOf(file3),{now:clock});
 assert.deepEqual([dry3.indexStale.length,dry3.indexStale[0].indexTier],[1,'none']);
 const run3=await R.applyLocalizationReconcile(envOf(file3),{runId:'idx-4c',checkpoint:memory(),now:clock});
 assert.deepEqual([run3.written[0].version,run3.written[0].postImage,run3.written[0].indexPostImage],[2,null,{terms:[],sort:{sortKey:'',unnamed:1}}],'an index-only intent may carry a null projection image on both sides');
 assert.deepEqual(storedSort(file3),{sort_key:'',unnamed:1});
 assert.equal(dimRow(file3),null);
 assert.equal((await R.dryRunLocalizationReconcile(envOf(file3),{now:clock})).noop,1);
 // original title only (tier none): searchable by the original, sorts by it
 const file4=database();seedFilm(file4,FID,'1656','Only Original');
 const run4=await R.applyLocalizationReconcile(envOf(file4),{runId:'idx-4d',checkpoint:memory(),now:clock});
 assert.equal(run4.written[0].indexPostImage.sort.sortKey,'only original');
 assert.equal(dimRow(file4),null,'a title_missing film gains no projection row from an index repair');
}

// ---- 5. Original + alias + merge-alias provenance: the rebuild from authority is lossless and exact ----
{
 const file=database();const id=FID;
 seedFilm(file,id,'1656','Original Title');
 sourceRow(file,id,'tmdb','Схватка',T1);healthyRow(file,'Схватка',id);
 exec(file,"INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES ("+q(id)+",'alternative','Alt Name',"+q('[{"source":"merge","fromFilmId":"film:tmdb:9999","at":"'+T+'","names":["original_title"]}]')+"),("+q(id)+",'merged_title','Merged Old',"+q('[]')+"),("+q(id)+",'merged_owner_candidate','Merged Candidate',"+q('[]')+")");
 const unit=await seedIndex(file,id,{displayTitle:'Схватка',originalTitle:'Original Title',aliases:['Alt Name','Merged Old','Merged Candidate']});
 // lose exactly one alias term row (and its sort stays): the repair must restore the alias losslessly
 const victim=unit.terms.find(row=>row.kind==='name'&&row.term==='merged old');
 exec(file,"DELETE FROM film_search_term WHERE kind='name' AND term='merged old' AND film_id="+q(id));
 const dry=await R.dryRunLocalizationReconcile(envOf(file),{now:clock});
 assert.deepEqual([dry.indexStale.length,dry.noop],[1,0]);
 await R.applyLocalizationReconcile(envOf(file),{runId:'idx-5',checkpoint:memory(),now:clock});
 assert.equal((await filmSearchIndexReadback(envOf(file).DB,{filmId:id,displayTitle:'Схватка',originalTitle:'Original Title',aliases:['Alt Name','Merged Old','Merged Candidate']})).state,'exact','a rebuild from authority reproduces the repaired unit exactly');
 const readback=await R.readReconcileIntent(envOf(file),id,{runId:'idx-5b',at:T3});
 assert.deepEqual([readback.intent,readback.outcome],[null,'noop']);
}

// ---- 6. Races and atomicity: revision, index pre-image, owner generation, redirect; a late rollback writes nothing ----
{
 const fresh=async()=>{const file=database();seedFilm(file);sourceRow(file,FID,'tmdb','Схватка TMDB',T1);healthyRow(file,'Схватка TMDB');return file;};
 const resume=(env,intent,port=memory())=>R.resumeLocalizationReconcile(env,{intent,checkpoint:port,now:clock});
 // revision moved
 const f1=await fresh();const i1=(await R.readReconcileIntent(envOf(f1),FID,{runId:'race',at:T3})).intent;
 exec(f1,"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',"+q(FID)+",1,'"+T+"') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1");
 const r1=await resume(envOf(f1),i1);
 assert.deepEqual([r1.state,r1.errorClass,receipts(f1).filter(x=>x.state==='applied').length],['not_applied','film_person_revision_conflict',0]);
 // index moved under the same revision (a writer that did not bump): the bound pre-image refuses
 const f2=await fresh();const i2=(await R.readReconcileIntent(envOf(f2),FID,{runId:'race',at:T3})).intent;
 await seedIndex(f2,FID,{displayTitle:'Другое',originalTitle:null,aliases:[]});
 const before2=storedTerms(f2);
 const r2=await resume(envOf(f2),i2);
 assert.deepEqual([r2.state,r2.errorClass],['not_applied','localization_inputs_moved'],'a moved stored unit is never overwritten under an old intent');
 assert.deepEqual(storedTerms(f2),before2);
 // owner evidence moved (generation + value): the inputs proof refuses
 const f3=await fresh();addOwner(f3);
 const i3=(await R.readReconcileIntent(envOf(f3),FID,{runId:'race',at:T3})).intent;
 assert.equal(i3.version,2);
 ownerCommit(f3,{value:'Жара 2'});
 const r3=await resume(envOf(f3),i3);
 assert.deepEqual([r3.state,r3.errorClass],['not_applied','localization_inputs_moved']);
 assert.equal(storedTerms(f3).length,0,'nothing was written under the moved owner evidence');
 // redirect appeared: the film is never writable through a redirect, nothing lands
 const f4=await fresh();const i4=(await R.readReconcileIntent(envOf(f4),FID,{runId:'race',at:T3})).intent;
 seedFilm(f4,'film:tmdb:7777','7777');
 exec(f4,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ("+q(FID)+",'film:tmdb:7777','"+T+"')");
 await resume(envOf(f4),i4).catch(()=>null);
 assert.deepEqual([storedTerms(f4).length,receipts(f4).filter(x=>x.state==='applied').length],[0,0]);
 // late rollback inside the commit batch: the whole batch (projection + index + receipt tail) is atomic
 const f5=database();seedFilm(f5);sourceRow(f5,FID,'tmdb','Схватка TMDB',T1);
 await seedIndex(f5,FID,{displayTitle:'Схватка TMDB',originalTitle:null,aliases:[]});
 exec(f5,"DELETE FROM film_search_term WHERE film_id="+q(FID)+" AND kind='name'");
 const termsBefore=storedTerms(f5);
 let fired=false;
 const db5=d1Standin(f5,{onBatch:async statements=>{if(!fired&&statements.some(item=>/INSERT INTO film_dimension/.test(item.text))){fired=true;exec(f5,"INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film',"+q(FID)+",1,'"+T+"') ON CONFLICT(kind,id) DO UPDATE SET revision=revision+1");}}});
 const r5=await R.resumeLocalizationReconcile({DB:db5},{intent:(await R.readReconcileIntent(envOf(f5),FID,{runId:'race',at:T3})).intent,checkpoint:memory(),now:clock});
 assert.deepEqual([r5.state,r5.errorClass],[ 'not_applied','film_person_revision_conflict']);
 assert.deepEqual([dimRow(f5),storedTerms(f5)],[null,termsBefore],'the late fence loss rolls back the projection AND the index together');
}

// ---- 7. Lost reply, recovery, replay, restore: the index images are proved at every step ----
{
 const file=database();seedFilm(file);sourceRow(file,FID,'tmdb','Схватка TMDB',T1);healthyRow(file,'Схватка TMDB');
 const port=memory();
 const run=await R.applyLocalizationReconcile(lossy(file),{runId:'lost',checkpoint:port,now:clock});
 assert.deepEqual([run.written.length,run.uncertain.length,run.failedId,run.cursor],[0,1,FID,''],'the pass returns the uncertain index intent, never loses it');
 assert.equal(port.log.records[0].version,2);
 assert.equal((await filmSearchIndexReadback(envOf(file).DB,{filmId:FID,displayTitle:'Схватка TMDB',originalTitle:null,aliases:[]})).state,'exact','the commit really happened despite the lost reply');
 const recovered=await R.recoverLocalizationReconcile(envOf(file),{intent:port.log.records[0]});
 assert.deepEqual([recovered.state,recovered.rowIsPostImage,recovered.indexIsPostImage,recovered.indexIsPreImage],['applied',true,true,false]);
 const resumed=await R.resumeLocalizationReconcile(envOf(file),{intent:port.log.records[0],checkpoint:memory(),now:clock});
 assert.deepEqual([resumed.state,receipts(file).length,revision(file)],['applied',1,1],'a resume of an applied intent never double-writes');
 // restore puts the exact (empty) index pre-image back and leaves the dimension row alone
 const back=await R.restoreLocalizationReconcile(envOf(file),{runId:'lost-undo',token:port.log.records[0],now:clock});
 assert.equal(back.state,'applied');
 assert.deepEqual([storedTerms(file),storedSort(file),dimRow(file)?.value,revision(file)],[[],null,'Схватка TMDB',2]);
 const restoreRecovery=await R.recoverRestoreLocalization(envOf(file),{intent:port.log.records[0],runId:'lost-undo'});
 assert.deepEqual([restoreRecovery.state,restoreRecovery.indexIsPreImage],['applied',true]);
 await assert.rejects(()=>R.restoreLocalizationReconcile(envOf(file),{runId:'lost-undo-2',token:port.log.records[0],now:clock}),code(R.RESTORE_MOVED),'a second restore is refused');
 // intent integrity: a tampered index image or a missing field never validates, and nothing is written
 const file2=database();seedFilm(file2);sourceRow(file2,FID,'tmdb','Схватка TMDB',T1);healthyRow(file2,'Схватка TMDB');
 const {intent}=await R.readReconcileIntent(envOf(file2),FID,{runId:'tamper',at:T3});
 const forged={...intent,indexPostImage:{...intent.indexPostImage,terms:[...intent.indexPostImage.terms,{kind:'name',term:'подделка',nameId:9,srcMask:1}]}};
 await assert.rejects(()=>R.resumeLocalizationReconcile(envOf(file2),{intent:forged,checkpoint:memory(),now:clock}),code('film_person_invalid'));
 const noField={...intent};delete noField.indexPreImage;
 await assert.rejects(()=>R.checkIntent(noField),code('film_person_invalid'),'a missing index image is never read as an empty unit');
 assert.deepEqual([storedTerms(file2),receipts(file2).length],[[],0]);
}

// ---- 8. Version 1 with the index present: readable and recoverable, but superseded — never a bypass writer ----
{
 const buildV1=async(env,id,runId)=>{
  const {plan,inputs}=await R.readReconcilePlan(env,id,{at:T3});
  assert.equal(plan.state,'write');
  const base={id,inputs,preImage:plan.preImage,postImage:plan.postImage,at:T3,plannedRevision:0};
  const digest=await R.reconcileDigest(base);
  const requestId=await R.reconcileRequestId({runId,id,digest});
  return {version:1,id,runId,requestId,digest,at:T3,plannedRevision:0,postRevision:1,inputs,preImage:plan.preImage,postImage:plan.postImage};
 };
 const file=database();seedFilm(file);sourceRow(file,FID,'tmdb','Схватка TMDB',T1);
 await seedIndex(file,FID,{displayTitle:'Старое',originalTitle:null,aliases:[]});
 const env=envOf(file);
 const v1=await buildV1(env,FID,'compat-v1');
 assert.deepEqual(await R.checkIntent(v1),v1,'the version 1 shape and digest still recompute exactly as before AIR-876');
 const refused=await R.resumeLocalizationReconcile(env,{intent:v1,checkpoint:memory(),now:clock});
 assert.deepEqual([refused.state,refused.errorClass,dimRow(file),revision(file)],['not_applied',R.INTENT_V1_SUPERSEDED,null,0],'under active maintenance a v1 apply refuses typed and writes nothing');
 assert.equal(storedTerms(file).some(row=>row.term==='старое'),true,'the refusal left the stored index untouched');
 const replanned=(await R.readReconcileIntent(env,FID,{runId:'compat-v2',at:T3})).intent;
 assert.equal(replanned.version,2,'the forward replan is the version 2 contract');
 const done=await R.resumeLocalizationReconcile(env,{intent:replanned,checkpoint:memory(),now:clock});
 assert.deepEqual([done.state,dimRow(file)?.value,revision(file)],['applied','Схватка TMDB',1]);
 assert.equal((await filmSearchIndexReadback(env.DB,{filmId:FID,displayTitle:'Схватка TMDB',originalTitle:null,aliases:[]})).state,'exact','the v2 replan maintains the index the v1 intent could not prove');
 const again=await R.resumeLocalizationReconcile(env,{intent:replanned,checkpoint:memory(),now:clock});
 assert.deepEqual([again.state,receipts(file).filter(row=>row.state==='applied').length,revision(file)],['applied',1,1],'a historical applied receipt stays idempotent with the index present');
 // v1 restore: refused with the index present before any receipt; the legacy restore runs only while the schema is absent (a v1 applied before 0060 existed)
 const file2=database();seedFilm(file2);sourceRow(file2,FID,'tmdb','Схватка TMDB',T1);
 await seedIndex(file2,FID,{displayTitle:'Старое',originalTitle:null,aliases:[]});
 const env2=envOf(file2);const v1b=await buildV1(env2,FID,'compat-v1b');
 hideIndex(file2);
 {
  const applied=await R.resumeLocalizationReconcile(env2,{intent:v1b,checkpoint:memory(),now:clock});
  assert.equal(applied.state,'applied');
 }
 showIndex(file2);
 assert.equal(storedTerms(file2).some(row=>row.term==='старое'),true,'the legacy v1 write made while the schema was absent left the stale index alone');
 const receiptsBefore=receipts(file2).length;
 await assert.rejects(()=>R.restoreLocalizationReconcile(env2,{runId:'compat-undo',token:v1b,now:clock}),code(R.RESTORE_V1_INDEX_UNPROVEN));
 assert.deepEqual([dimRow(file2)?.value,revision(file2),receipts(file2).length],['Схватка TMDB',1,receiptsBefore],'the v1 restore refusal writes nothing and reserves nothing');
 hideIndex(file2);
 {
  const back=await R.restoreLocalizationReconcile(env2,{runId:'compat-undo',token:v1b,now:clock});
  assert.equal(back.state,'applied');
 }
 showIndex(file2);
 assert.deepEqual([dimRow(file2),revision(file2)],[null,2],'with the schema absent the legacy v1 restore still works');
 // partial schema: the v1 apply refuses with the typed schema code, nothing written
 const file3=database();seedFilm(file3);sourceRow(file3,FID,'tmdb','Схватка TMDB',T1);
 const env3=envOf(file3);const v1c=await buildV1(env3,FID,'compat-v1c');
 exec(file3,'DROP TABLE film_search_sort');
 const refused3=await R.resumeLocalizationReconcile(env3,{intent:v1c,checkpoint:memory(),now:clock});
 assert.deepEqual([refused3.state,refused3.errorClass,dimRow(file3)],['not_applied','film_search_index_schema_inconsistent',null]);
 // a version 2 digest never collides with the version 1 digest of the same projection content
 const v1base={id:FID,inputs:v1.inputs,preImage:v1.preImage,postImage:v1.postImage,at:T3,plannedRevision:0};
 const v2digest=await R.reconcileDigest({...v1base,indexPreImage:{terms:[],sort:null},indexPostImage:{terms:[],sort:{sortKey:'x',unnamed:0}}});
 assert.notEqual(v2digest,v1.digest);
}

// ---- 9. Full parity report: exhaustive coverage, resumable counted pages, zero only on an exact full pass ----
{
 const file=database();
 // film:tmdb:1 exact healthy; film:tmdb:2 index missing; film:tmdb:3 extra row; film:tmdb:4 owner conflict with exact index;
 // film:tmdb:5 redirect source carrying orphan index rows; film:tmdb:6 untitled with the unnamed sort row.
 await healthyFilm(file,'film:tmdb:1','Раз');
 seedFilm(file,'film:tmdb:2','2');sourceRow(file,'film:tmdb:2','tmdb','Два',T1);healthyRow(file,'Два','film:tmdb:2');
 await healthyFilm(file,'film:tmdb:3','Три');
 exec(file,"INSERT INTO film_search_term (kind,term,film_id,name_id,src_mask) VALUES ('gram','zzz','film:tmdb:3',0,1)");
 seedFilm(file,'film:tmdb:4','4','Four Original');
 addOwner(file,{key:'a4',link:'film:tmdb:4',value:'Alpha Four'});addOwner(file,{key:'b4',link:'film:tmdb:4',value:'Beta Four'});
 await seedIndex(file,'film:tmdb:4',{displayTitle:null,originalTitle:'Four Original',aliases:[]});
 seedFilm(file,'film:tmdb:5','5');
 exec(file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:5','film:tmdb:1','"+T+"')");
 await seedIndex(file,'film:tmdb:5',{displayTitle:'Пять',originalTitle:null,aliases:[]});
 seedFilm(file,'film:tmdb:6','6');
 await seedIndex(file,'film:tmdb:6',{displayTitle:null,originalTitle:null,aliases:[]});
 const env=envOf(file);
 // a counted walk forced into several invocations by a small query budget (all three dimensions resumable)
 const calls=[];let cursor='',sortCursor='',termCursor='';
 for(let guard=0;guard<50;guard++){
  const report=await R.diagnoseFilmSearchParity(env,{after:cursor,sortAfter:sortCursor,termAfter:termCursor,now:clock,queryBudget:48});
  assert.ok(report.d1Queries<=48&&report.d1Queries<=report.d1QueryLimit,'a call stays inside its counted budget: '+report.d1Queries);
  assert.equal(report.schemaState,'present');
  assert.equal(report.zeroDifferences,false,'no partial call claims zero');
  calls.push(report);
  if(report.reachedEnd&&report.sortReachedEnd&&report.termReachedEnd)break;
  assert.equal(report.stopped,'d1_query_budget','an unfinished call stopped on the counted budget');
  assert.ok((report.examined>0||report.sortExamined>0||report.termExamined>0)&&(report.cursor>cursor||report.sortCursor>sortCursor||report.termCursor>termCursor),'every call makes progress in some dimension');
  cursor=report.cursor;sortCursor=report.sortCursor;termCursor=report.termCursor;
  assert.ok(guard<49,'the counted walk converges');
 }
 assert.ok(calls.length>=2,'the catalog walk is resumable across invocations');
 const sum={examined:0,indexExact:0,indexStale:0,projectionHeld:0,absent:0,orphanIndex:0,sortExamined:0,termExamined:0,sortOrphans:0,termOrphans:0};
 for(const c of calls){sum.examined+=c.examined;sum.indexExact+=c.indexExact;sum.indexStale+=c.indexStale;sum.projectionHeld+=c.projectionHeld;sum.absent+=c.absent;sum.orphanIndex+=c.orphanIndex;sum.sortExamined+=c.sortExamined;sum.termExamined+=c.termExamined;sum.sortOrphans+=c.sortOrphans;sum.termOrphans+=c.termOrphans;}
 assert.deepEqual(sum,{examined:6,indexExact:3,indexStale:2,projectionHeld:1,absent:1,orphanIndex:1,sortExamined:5,termExamined:4,sortOrphans:0,termOrphans:0},'the contiguous ranges cover every film and every index key exactly once');
 assert.deepEqual(calls.at(-1).complete,false,'a resumed final call is never complete');
 console.log('film-search-parity: '+calls.length+' invocations, '+calls.map(c=>c.d1Queries).join('+')+' D1 queries, at most '+Math.max(...calls.map(c=>c.maxQueriesPerFilm))+' per Film');
 // a single full walk: complete, but not zero while differences remain
 const full=await R.diagnoseFilmSearchParity(env,{now:clock});
 assert.deepEqual([full.complete,full.orphansComplete,full.zeroDifferences,full.indexStale,full.unavailable,full.pinsStable],[true,true,false,2,0,true]);
 // a suffix is a clean range at best, never zero
 const suffix=await R.diagnoseFilmSearchParity(env,{after:'film:tmdb:6',now:clock});
 assert.deepEqual([suffix.examined,suffix.reachedEnd,suffix.complete,suffix.zeroDifferences],[0,true,false,false]);
 // repair through the reconciler itself, then zero on an exact full pass (the held conflict film included)
 for(let guard=0;guard<10;guard++){
  const run=await R.applyLocalizationReconcile(env,{runId:'parity-fix-'+guard,checkpoint:memory(),now:clock,limit:50,writeCap:25});
  if(!run.written.length&&!run.hasMore)break;
  assert.ok(guard<9,'the repair passes converge');
 }
 exec(file,"DELETE FROM film_search_term WHERE film_id='film:tmdb:5';DELETE FROM film_search_sort WHERE film_id='film:tmdb:5'");
 const zero=await R.diagnoseFilmSearchParity(env,{now:clock});
 assert.deepEqual([zero.complete,zero.orphansComplete,zero.zeroDifferences,zero.indexStale,zero.unavailable,zero.orphanIndex,zero.sortOrphans,zero.termOrphans,zero.projectionHeld],[true,true,true,0,0,0,0,0,1],'zero differences only on an exact, complete, pin-stable pass in every dimension; a held projection with an exact index does not block it');
 // an unavailable range never counts as zero
 const file2=database();seedFilm(file2);sourceRow(file2,FID,'tmdb','Схватка TMDB',T1);healthyRow(file2,'Схватка TMDB');
 const db2=d1Standin(file2);const realPrepare=db2.prepare.bind(db2);
 db2.prepare=sql=>/FROM owner_review_entry/.test(sql)?{bind:()=>({first:async()=>{throw new Error('D1_ERROR: no such table: owner_review_entry');},all:async()=>{throw new Error('D1_ERROR: no such table: owner_review_entry');}})}:realPrepare(sql);
 const unknown=await R.diagnoseFilmSearchParity({DB:db2},{now:clock});
 assert.deepEqual([unknown.complete,unknown.unavailable,unknown.rangeClean,unknown.zeroDifferences],[true,1,false,false],'an unprovable film is unavailable, never skipped and never zero');
 assert.equal(unknown.unavailableByCode.localization_owner_unavailable,1);
}

// ---- 9b. Parity budget enforcement: never over the stated limit, typed refusal below progress, honest resume ----
{
 const file=database();
 await healthyFilm(file,'film:tmdb:1','Раз');
 seedFilm(file,'film:tmdb:2','2');sourceRow(file,'film:tmdb:2','tmdb','Два',T1);healthyRow(file,'Два','film:tmdb:2');
 await seedIndex(file,'film:tmdb:2',{displayTitle:'Два',originalTitle:null,aliases:[]});
 const env=envOf(file);
 for(const q of [1,5,12,20,25,28]){
  const r=await R.diagnoseFilmSearchParity(env,{now:clock,queryBudget:q});
  assert.ok(r.d1Queries<=q,'the enforced meter never exceeds the stated budget '+q+': '+r.d1Queries);
  assert.equal(r.zeroDifferences,false,'budget '+q+' cannot claim zero on this walk');
 }
 const tiny=await R.diagnoseFilmSearchParity(env,{now:clock,queryBudget:1});
 assert.deepEqual([tiny.failure,tiny.stopped,tiny.examined,tiny.sortExamined,tiny.termExamined,tiny.zeroDifferences],['d1_query_budget','d1_query_budget',0,0,0,false],'a budget too small to progress is a typed refusal, not an endless cursor loop');
 const whole=await R.diagnoseFilmSearchParity(env,{now:clock});
 assert.equal(whole.zeroDifferences,true);
 const cut=await R.diagnoseFilmSearchParity(env,{now:clock,queryBudget:whole.d1Queries-1});
 assert.deepEqual([cut.zeroDifferences,cut.d1Queries<=whole.d1Queries-1],[false,true],'one query short of a full walk is not zero and stays inside the limit');
 let cursor=cut.cursor,sortCursor=cut.sortCursor,termCursor=cut.termCursor;
 for(let guard=0;guard<20;guard++){
  const r=await R.diagnoseFilmSearchParity(env,{after:cursor,sortAfter:sortCursor,termAfter:termCursor,now:clock});
  assert.ok(r.d1Queries<=r.d1QueryLimit);
  if(r.reachedEnd&&r.sortReachedEnd&&r.termReachedEnd){assert.deepEqual([r.indexStale,r.unavailable,r.sortOrphans,r.termOrphans,r.orphanIndex],[0,0,0,0,0],'the resumed ranges finish clean');break;}
  assert.ok(guard<19,'the resumed walk converges');
  cursor=r.cursor;sortCursor=r.sortCursor;termCursor=r.termCursor;
 }
}

// ---- 9c. Missing-parent orphans: rows whose film_id has no Film row are unreachable from the Film walk and found by the orphan walks ----
{
 const file=database();
 await healthyFilm(file,'film:tmdb:1','Раз');
 exec(file,"PRAGMA foreign_keys=OFF;INSERT INTO film_search_sort (film_id,sort_key,unnamed) VALUES ('film:tmdb:4040','ghost',0),('film:tmdb:4042','ghost two',0);INSERT INTO film_search_term (kind,term,film_id,name_id,src_mask) VALUES ('name','ghost','film:tmdb:4041',0,1),('name','ghost two','film:tmdb:4042',0,1)");
 const env=envOf(file);
 const report=await R.diagnoseFilmSearchParity(env,{now:clock});
 assert.deepEqual([report.complete,report.orphansComplete,report.sortOrphans,report.termOrphans,report.zeroDifferences],[true,true,2,2,false],'missing-parent rows in both tables block zero');
 assert.deepEqual(report.sortOrphanIds.sort(),['film:tmdb:4040','film:tmdb:4042']);
 assert.deepEqual(report.termOrphanIds.sort(),['film:tmdb:4041','film:tmdb:4042']);
 exec(file,"PRAGMA foreign_keys=OFF;DELETE FROM film_search_term WHERE film_id LIKE 'film:tmdb:404%';DELETE FROM film_search_sort WHERE film_id LIKE 'film:tmdb:404%'");
 const clean=await R.diagnoseFilmSearchParity(env,{now:clock});
 assert.deepEqual([clean.zeroDifferences,clean.sortOrphans,clean.termOrphans,clean.orphansComplete],[true,0,0,true]);
}

// ---- 10. The AIR-664 narrow repair caller: version 2 intents are out of its approved scope, version 1 unchanged ----
{
 const repair=await load('film-localization-repair.js');
 const {MemoryBucket}=await import(pathToFileURL(path.resolve('tests/memory-bucket.mjs')).href);
 const COHORT_ID='film:tmdb:516486';
 const preflight=async file=>repair.handleFilmLocalizationRepairTool({DB:d1Standin(file),BUCKET:new MemoryBucket()},{},{now:clock});
 const itemOf=(body,id)=>body.items.find(item=>item.id===id);
 // an index-only candidate (healthy projection, missing index): the narrow repair must not derive, accept or broaden to it
 const f1=database();seedFilm(f1,COHORT_ID,'516486');sourceRow(f1,COHORT_ID,'tmdb','Схватка',T1);healthyRow(f1,'Схватка',COHORT_ID);
 const p1=await preflight(f1);
 assert.deepEqual([itemOf(p1.body,COHORT_ID).state,p1.body.decision,p1.body.unavailableByCode[repair.REPAIR_V2_OUT_OF_SCOPE],storedTerms(f1,COHORT_ID).length,revision(f1,COHORT_ID)],['unavailable','blocked',1,0,0],'an index-only v2 candidate is out of the repair scope and writes nothing');
 // a held projection with a stale index: unavailable, never eligible and never applied_moved
 const f2=database();seedFilm(f2,COHORT_ID,'516486','Original');addOwner(f2,{key:'a',link:COHORT_ID,value:'Alpha'});addOwner(f2,{key:'b',link:COHORT_ID,value:'Beta'});
 const p2=await preflight(f2);
 assert.deepEqual([itemOf(p2.body,COHORT_ID).state,p2.body.unavailableByCode[repair.REPAIR_V2_OUT_OF_SCOPE]],[ 'unavailable',1]);
 // a combined stale projection + missing index: also out of scope with the index present
 const f3=database();seedFilm(f3,COHORT_ID,'516486');sourceRow(f3,COHORT_ID,'tmdb','Схватка',T1);
 const p3=await preflight(f3);
 assert.equal(itemOf(p3.body,COHORT_ID).state,'unavailable');
 // with the schema absent the same stale projection is the narrow eligible version 1 repair, unchanged
 const f4=database();seedFilm(f4,COHORT_ID,'516486');sourceRow(f4,COHORT_ID,'tmdb','Схватка',T1);
 let p4;
 hideIndex(f4);p4=await preflight(f4);showIndex(f4);
 assert.equal(itemOf(p4.body,COHORT_ID).state,'eligible','the v1 derive with the schema absent is exactly as before');
}

// ---- 11. Absent and partial schemas: absent means the legacy reconciler, partial fails closed ----
{
 // schema absent (pre-0060 chain through v59): the index assessment is absent and intents stay version 1
 const file=database({from:legacyTemplate});
 assert.equal(rows(file,"SELECT COUNT(*) c FROM sqlite_master WHERE name IN ('film_search_term','film_search_sort')")[0].c,0,'the v59 fixture has no index tables');
 seedFilm(file);sourceRow(file,FID,'tmdb','Схватка TMDB',T1);
 const run=await R.applyLocalizationReconcile(envOf(file),{runId:'absent-1',checkpoint:memory(),now:clock});
 assert.deepEqual([run.written.length,run.written[0].version,dimRow(file)?.value],[1,1,'Схватка TMDB'],'absent tables keep the exact legacy projection-only path');
 const parity=await R.diagnoseFilmSearchParity(envOf(file),{now:clock});
 assert.deepEqual([parity.schemaState,parity.examined,parity.complete,parity.zeroDifferences],[ 'absent',0,false,false]);
 // partial schema (one table dropped): fail closed, typed, per film unavailable in a dry run
 const file2=database();exec(file2,'DROP TABLE film_search_sort');
 seedFilm(file2);sourceRow(file2,FID,'tmdb','Схватка TMDB',T1);healthyRow(file2,'Схватка TMDB');
 await assert.rejects(()=>R.diagnoseFilmSearchParity(envOf(file2),{now:clock}),code('film_search_index_schema_inconsistent'));
 const dry=await R.dryRunLocalizationReconcile(envOf(file2),{now:clock});
 assert.deepEqual([dry.stale.length,dry.indexStale.length,dry.unavailable],[0,0,[{id:FID,code:'film_search_index_schema_inconsistent'}]],'a partial schema is an honest unavailable, never a silent skip');
 const run2=await R.applyLocalizationReconcile(envOf(file2),{runId:'partial-1',checkpoint:memory(),now:clock});
 assert.deepEqual([run2.written.length,run2.stopped,run2.failedId],[0,'film_search_index_schema_inconsistent',FID],'the apply pass fails closed on a partial schema and writes nothing');
 // dormancy: the new entries are called by nothing under src/; the Worker still calls only the read-only diagnosis
 const workerCalls=[];
 for(const name of fs.readdirSync('src').filter(name=>name.endsWith('.js')&&name!=='film-localization-reconciler.js'))for(const match of fs.readFileSync('src/'+name,'utf8').matchAll(/FilmLocalizationReconciler\.([A-Za-z]+)/g))workerCalls.push(name+':'+match[1]);
 assert.deepEqual(workerCalls,['mcp.js:diagnoseLocalizationCohort'],'the parity report and the index-only path stay dormant behind the reconciler');
}
console.log('film-localization-reconciler-index: ok');
