import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-808 S3.6 (ADR 0243 decision 3): the owner apply, revoke and conflict path (src/owner-review-d1.js commit) maintains the derived Film search index in its OWN atomic batch, on the sqlite3-CLI D1 stand-in
// over the real migration chain. No Worker, R2, TMDB or production access (the mirror bucket is the in-memory one). Index maintenance is unconditional once the 0060 tables are present (AIR-877 stage 1); the absent and partial schema
// states are proved in tests/film-search-index-schema-states.mjs.
// Covered: affected-Film detection (apply, revoke, conflict, removed, held to verified, relinked and redirected links; Person-only and unchanged Film evidence touch no Film), the title from the rows the
// batch writes (never the stale projection, never an owner conflict winner), exact readback of term and sort, the order (proofs before the first mutation, units after the rows), an actual late failure
// and the three races (owner, Film revision, redirect closure) that roll the whole commit back, the pinned canonical fence text and the budget of a large owner edit.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {MemoryBucket} from './memory-bucket.mjs';
import {mutateFilm,fenced} from '../src/canonical-mutations.js';
import {assertSql as ownerAssertSql,commit,ownerReviewRevision} from '../src/owner-review-d1.js';
import {filmSearchIndexReadback,measureStatements} from '../src/film-search-index-writer.js';

const root=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'iptv-index-owner-'));
process.on('exit',()=>{try{fs.rmSync(root,{recursive:true,force:true});}catch{/* best effort */}});
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8',maxBuffer:1<<28});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const OPEN="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1;"
 +"INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');"
 +"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1;";
const template=path.join(root,'template.sqlite');
sqlite(template,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
sqlite(template,OPEN);
const T='2026-12-06T10:00:00.000Z';
let copies=0;
function fresh(options={}){
 const file=path.join(root,'o-'+(copies++)+'.sqlite');
 fs.copyFileSync(template,file);
 const batches=[];
 const db=d1Standin(file,{...options,onBatch:async list=>{batches.push(list.map(item=>item.text??item.sql));if(options.onBatch)await options.onBatch(list,batches);}});
 return {file,db,env:{DB:db,BUCKET:new MemoryBucket()},batches};
}
const ID=(n=603)=>'film:tmdb:'+n;
const seed=(env,n,title,extra={})=>mutateFilm(env,{id:ID(n),expectedRevision:0,at:T,film:{contractVersion:1,originalTitle:title,externalIds:[{scheme:'tmdb',value:String(n),trusted:true}],aliases:extra.aliases||[]}});
const loc=value=>({localization:{status:'reviewed',value,provenance:{authority:'owner'},updatedAt:T}});
const person=value=>({localization:{status:'reviewed',value,provenance:{authority:'owner'},updatedAt:T},aliases:[],nameReviews:[],localizationConflicts:[],roleLinks:[]});
const generationOf=file=>Number(rows(file,'SELECT generation g FROM owner_review_authority WHERE id=1')[0].g);
const document=(films={},people={})=>({contractVersion:1,films,people});
const save=async(f,films,people)=>commit(f.env,{expectedRevision:ownerReviewRevision(generationOf(f.file)),document:document(films,people)});
const exact=async(f,id,input)=>(await filmSearchIndexReadback(f.env.DB,{filmId:id,...input})).state;
const terms=(file,id)=>rows(file,`SELECT kind,term,name_id,src_mask FROM film_search_term WHERE film_id='${id}' ORDER BY kind,term,name_id`);
const sort=(file,id)=>rows(file,`SELECT sort_key,unnamed FROM film_search_sort WHERE film_id='${id}'`);
const ownerBatch=f=>f.batches.filter(list=>list.some(text=>/^UPDATE owner_review_authority SET generation/.test(text))).at(-1);
const firstMutation=list=>list.findIndex(text=>/^(DELETE FROM owner_review_entry|INSERT INTO owner_review_entry|DELETE FROM film_search|INSERT INTO film_search)/.test(text));
const filmStatements=(list,id)=>list.filter(text=>text.includes("'"+id+"'")&&/film_search_(term|sort)/.test(text));
const ownerRows=file=>rows(file,'SELECT kind,source_key,identity_link,identity_state,generation FROM owner_review_entry ORDER BY kind,source_key');
const counts=file=>rows(file,"SELECT (SELECT COUNT(*) FROM owner_review_entry) owners,(SELECT COUNT(*) FROM film_search_term) term,(SELECT COUNT(*) FROM film_search_sort) sort,(SELECT generation FROM owner_review_authority WHERE id=1) generation")[0];

// ===== 0. the proof statements are ordinary canonical fence rows: the text is the one of the Film writers =====
assert.equal(ownerAssertSql('X=?'),fenced.assertSql('X=?'),'the owner module builds the canonical fence row text of src/canonical-mutations.js');

// ===== 1. apply: a verified owner title of one Film, in the owner batch; the other Film is untouched =====
{
 const f=fresh();
 await seed(f.env,603,'The Matrix');await seed(f.env,604,'Reloaded');
 const untouchedBefore=JSON.stringify({t:terms(f.file,ID(604)),s:sort(f.file,ID(604))});
 const out=await save(f,{tmdb_603:loc('Матрица')});
 assert.equal(out.ok,true,JSON.stringify(out));
 const batch=ownerBatch(f);
 assert.ok(batch,'the owner batch');
 const mutation=firstMutation(batch);
 const proofs=batch.map((text,at)=>/film_person_cas/.test(text)?at:-1).filter(at=>at>=0);
 assert.ok(proofs.length>0&&proofs.every(at=>at<mutation),'every Film proof stands BEFORE the first mutation');
 const units=batch.map((text,at)=>/film_search_(term|sort)/.test(text)?at:-1).filter(at=>at>=0);
 assert.ok(units.length>0&&units.every(at=>at>mutation),'the unit statements follow the owner rows');
 assert.equal(filmStatements(batch,ID(604)).length,0,'the unaffected Film has no statement');
 assert.equal(await exact(f,ID(603),{displayTitle:'Матрица',originalTitle:'The Matrix',aliases:[]}),'exact','the owner title is searchable when the owner write commits');
 assert.equal(JSON.stringify({t:terms(f.file,ID(604)),s:sort(f.file,ID(604))}),untouchedBefore,'the unaffected Film index is byte for byte the same');
 assert.deepEqual(ownerRows(f.file).map(row=>[row.source_key,row.identity_link,row.identity_state,row.generation]),[['tmdb_603',ID(603),'verified',generationOf(f.file)]],'the owner rows carry the new generation');
 // ===== 2. revoke: the title falls back to the original title in the same batch =====
 const revoked=await save(f,{});
 assert.equal(revoked.ok,true);
 assert.equal(await exact(f,ID(603),{displayTitle:null,originalTitle:'The Matrix',aliases:[]}),'exact','the revoked owner title is gone from the index');
 // ===== 2b. a change of the payload of an unchanged link is an affected Film; the same payload again is not =====
 await save(f,{tmdb_603:loc('Матрица')});
 const before=f.batches.length;
 const same=await save(f,{tmdb_603:loc('Матрица')});
 assert.equal(same.ok,true);
 const sameBatch=f.batches.slice(before).flat();
 assert.equal(sameBatch.some(text=>/film_search_(term|sort)/.test(text)||(/film_person_cas/.test(text)&&!/json_each/.test(text))),false,'unchanged Film evidence calls no index write and no Film proof; only the classification fence stands');
 assert.equal(sameBatch.filter(text=>/film_person_cas/.test(text)&&/json_each/.test(text)).length,1,'the classification of the kept Film keys is still certified');
 assert.equal(await exact(f,ID(603),{displayTitle:'Матрица',originalTitle:'The Matrix',aliases:[]}),'exact');
}

// ===== 3. conflict: two owner values of one Film index no title, no winner, no lower tier =====
{
 const f=fresh();
 await seed(f.env,603,'The Matrix');
 sqlite(f.file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('"+ID(603)+"','letterboxd','matrix','1','0','{}')");
 const out=await save(f,{tmdb_603:loc('Матрица'),matrix:loc('Нео')});
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.deepEqual(ownerRows(f.file).map(row=>row.identity_link),[ID(603),ID(603)],'both keys link to the Film');
 const text=terms(f.file,ID(603)).map(row=>row.term).join(' ');
 assert.equal(/матриц|нео/i.test(text),false,'neither conflicting owner value is indexed as a title');
 assert.equal(await exact(f,ID(603),{displayTitle:null,originalTitle:'The Matrix',aliases:[]}),'exact','the conflict leaves the Film findable by its other names');
}

// ===== 4. removed, held to verified and the reverse (a link that appears or disappears with the classification) =====
{
 const f=fresh();
 await seed(f.env,603,'The Matrix');
 // a verified row of a key that no longer classifies (held): the link is removed by the commit
 sqlite(f.file,"INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film','custom-key','"+JSON.stringify(loc('Старое имя')).replace(/'/g,"''")+"','"+ID(603)+"','verified',1)");
 const out=await save(f,{'custom-key':loc('Старое имя')});
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.deepEqual(ownerRows(f.file).map(row=>[row.source_key,row.identity_state,row.identity_link]),[['custom-key','held',null]]);
 assert.equal(await exact(f,ID(603),{displayTitle:null,originalTitle:'The Matrix',aliases:[]}),'exact','verified to held: the title is no longer owner evidence');
 // held to verified: the key now classifies
 const back=await save(f,{'custom-key':loc('Старое имя'),tmdb_603:loc('Матрица')});
 assert.equal(back.ok,true);
 assert.equal(await exact(f,ID(603),{displayTitle:'Матрица',originalTitle:'The Matrix',aliases:[]}),'exact','held to verified: the title is owner evidence');
}

// ===== 5. redirected: evidence linked to a RETIRED id of the Film is the Film's evidence; removing it affects the survivor =====
{
 const f=fresh();
 await seed(f.env,603,'The Matrix');
 sqlite(f.file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:604','"+ID(603)+"','"+T+"')");
 sqlite(f.file,"INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film','retired-key','"+JSON.stringify(loc('Прежний')).replace(/'/g,"''")+"','film:tmdb:604','verified',1)");
 const out=await save(f,{});
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.ok(filmStatements(ownerBatch(f),ID(603)).length>0,'the survivor of the retired link is affected');
 assert.equal(await exact(f,ID(603),{displayTitle:null,originalTitle:'The Matrix',aliases:[]}),'exact');
 // applying evidence through the retired id: the survivor shows it
 sqlite(f.file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:ghost','"+ID(603)+"','"+T+"')");
 const redirected=await save(f,{ghost:loc('Через редирект')});
 assert.equal(redirected.ok,true,JSON.stringify(redirected));
 assert.deepEqual(ownerRows(f.file).map(row=>row.identity_link),[ID(603)],'the redirect resolves the key to the survivor');
 assert.equal(await exact(f,ID(603),{displayTitle:'Через редирект',originalTitle:'The Matrix',aliases:[]}),'exact');
}

// ===== 6. Person-only changes and a stale projection =====
{
 const f=fresh();
 await seed(f.env,603,'The Matrix');
 sqlite(f.file,"INSERT INTO film_dimension (film_id,dimension,status,source,value,updated_at) VALUES ('"+ID(603)+"','localization','automatic','tmdb','Устаревшая проекция','2026-12-01T00:00:00.000Z')");
 const before=f.batches.length;
 const peopleOnly=await save(f,{},{'person:director/ada':person('Ада')});
 assert.equal(peopleOnly.ok,true,JSON.stringify(peopleOnly));
 assert.equal(f.batches.slice(before).flat().some(text=>/film_search_(term|sort)|film_person_cas/.test(text)),false,'a Person-only change calls no Film write');
 const applied=await save(f,{tmdb_603:loc('Владельческая')},{'person:director/ada':person('Ада')});
 assert.equal(applied.ok,true);
 assert.equal(await exact(f,ID(603),{displayTitle:'Владельческая',originalTitle:'The Matrix',aliases:[]}),'exact','the title is resolved from the rows the batch writes, not the stale projection');
 assert.equal(rows(f.file,"SELECT value FROM film_dimension WHERE film_id='"+ID(603)+"' AND dimension='localization'")[0].value,'Устаревшая проекция','the projection is not rewritten (ADR 0218)');
}

// ===== 7. an ACTUAL late failure rolls back the owner rows, the marker and the index together =====
{
 const f=fresh();
 await seed(f.env,603,'The Matrix');
 await save(f,{tmdb_603:loc('Матрица')});
 const before=JSON.stringify({counts:counts(f.file),owners:ownerRows(f.file),terms:terms(f.file,ID(603)),sort:sort(f.file,ID(603))});
 sqlite(f.file,"CREATE TRIGGER fail_late_unit BEFORE INSERT ON film_search_sort BEGIN SELECT RAISE(ABORT,'late unit failure'); END;");
 const out=await save(f,{tmdb_603:loc('Другое имя')});
 assert.equal(out.ok,false,JSON.stringify(out));
 const batch=ownerBatch(f);
 assert.ok(batch&&batch.some(text=>/INSERT INTO film_search_sort/.test(text))&&batch.some(text=>/^INSERT INTO owner_review_entry/.test(text)),'the failing batch carried both the owner rows and the unit');
 assert.equal(JSON.stringify({counts:counts(f.file),owners:ownerRows(f.file),terms:terms(f.file,ID(603)),sort:sort(f.file,ID(603))}),before,'owner rows, marker, term and sort rolled back together');
}

// ===== 8. races between the plan and the commit refuse the whole commit =====
for(const [label,race] of [
 ['an owner commit moved the marker',file=>sqlite(file,"UPDATE owner_review_authority SET generation=generation+1 WHERE id=1")],
 ['a Film write moved the Film revision',file=>sqlite(file,"UPDATE canonical_revision SET revision=revision+1 WHERE kind='film' AND id='"+ID(603)+"'")],
 ['a merge added a redirect into the closure',file=>sqlite(file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:777','"+ID(603)+"','"+T+"')")],
]){
 let fired=false;
 const f=fresh({onBatch:async list=>{if(!fired&&list.some(item=>/^UPDATE owner_review_authority SET generation/.test(item.text??item.sql??''))){fired=true;race(f.file);}}});
 await seed(f.env,603,'The Matrix');
 const before=JSON.stringify({owners:ownerRows(f.file),terms:terms(f.file,ID(603)),sort:sort(f.file,ID(603))});
 const out=await save(f,{tmdb_603:loc('Матрица')});
 assert.ok(fired,label+': the race was injected at the commit boundary');
 assert.equal(out.ok,false,label+': '+JSON.stringify(out));
 assert.equal(out.reason,'version_conflict',label);
 assert.equal(JSON.stringify({owners:ownerRows(f.file),terms:terms(f.file,ID(603)),sort:sort(f.file,ID(603))}),before,label+': nothing of the commit stays');
}

// ===== 8b. the CLASSIFICATION is fenced too: an identity fact moved between the classification and the revision sample refuses the whole commit, and the replan classifies correctly =====
// The race is injected DETERMINISTICALLY at a read of the planner (not at the batch boundary): after `classify` read the identity facts and before the planner samples the Film revisions (or, when no Film is
// affected, the stored verified rows). The identity fact is moved with raw SQL, as a writer that does not bump a Film revision would, so the revision and closure proofs alone could not see it.
{
 const hookRead=(f,pattern,race)=>{
  let fired=false;
  const prepare=f.env.DB.prepare.bind(f.env.DB);
  f.env.DB.prepare=sql=>{if(!fired&&pattern.test(sql)){fired=true;race();}return prepare(sql);};
  return ()=>fired;
 };
 const REVISION_SAMPLE=/FROM canonical_revision WHERE kind='film' AND id IN/;
 const STORED_ROWS=/FROM owner_review_entry WHERE kind='film' AND identity_state='verified'/;
 const snapshot=f=>JSON.stringify({counts:counts(f.file),owners:ownerRows(f.file),t603:terms(f.file,ID(603)),s603:sort(f.file,ID(603)),t700:terms(f.file,ID(700)),s700:sort(f.file,ID(700))});
 const conflicting=(file,n,value)=>sqlite(file,"UPDATE film_external_id SET conflicting="+value+" WHERE film_id='"+ID(n)+"' AND scheme='tmdb'");
 // (a) HELD key that becomes verifiable inside the window, while another Film IS affected (the revision sample runs)
 {
  const f=fresh();
  await seed(f.env,603,'The Matrix');await seed(f.env,700,'Seven Hundred');
  conflicting(f.file,700,1);
  const fired=hookRead(f,REVISION_SAMPLE,()=>conflicting(f.file,700,0));
  const before=snapshot(f);
  const out=await save(f,{tmdb_603:loc('Матрица'),tmdb_700:loc('Семьсот')});
  assert.ok(fired(),'(a) the race ran between the classification and the revision sample');
  assert.deepEqual(out,{ok:false,reason:'version_conflict'},'(a) a held key that became verifiable refuses the commit');
  assert.equal(snapshot(f),before,'(a) nothing of the commit stays');
  const again=await save(f,{tmdb_603:loc('Матрица'),tmdb_700:loc('Семьсот')});
  assert.equal(again.ok,true,'(a) the replan: '+JSON.stringify(again));
  assert.equal(ownerRows(f.file).find(row=>row.source_key==='tmdb_700').identity_state,'verified','(a) the replan classifies the key as verified');
  assert.equal(await exact(f,ID(700),{displayTitle:'Семьсот',originalTitle:'Seven Hundred',aliases:[]}),'exact','(a) the replan indexes the newly verified Film');
  assert.equal(await exact(f,ID(603),{displayTitle:'Матрица',originalTitle:'The Matrix',aliases:[]}),'exact');
 }
 // (b) VERIFIED link revoked inside the window
 {
  const f=fresh();
  await seed(f.env,603,'The Matrix');await seed(f.env,700,'Seven Hundred');
  await save(f,{tmdb_603:loc('Матрица')});
  const fired=hookRead(f,REVISION_SAMPLE,()=>conflicting(f.file,603,1));
  const before=snapshot(f);
  const out=await save(f,{tmdb_603:loc('Новое имя'),tmdb_700:loc('Семьсот')});
  assert.ok(fired(),'(b) the race ran between the classification and the revision sample');
  assert.deepEqual(out,{ok:false,reason:'version_conflict'},'(b) a verified link that stopped resolving refuses the commit');
  assert.equal(snapshot(f),before,'(b) nothing of the commit stays');
  const again=await save(f,{tmdb_603:loc('Новое имя'),tmdb_700:loc('Семьсот')});
  assert.equal(again.ok,true,'(b) the replan: '+JSON.stringify(again));
  assert.equal(ownerRows(f.file).find(row=>row.source_key==='tmdb_603').identity_state,'held','(b) the replan holds the key');
  assert.equal(await exact(f,ID(603),{displayTitle:null,originalTitle:'The Matrix',aliases:[]}),'exact','(b) the held key indexes no owner title');
  assert.equal(await exact(f,ID(700),{displayTitle:'Семьсот',originalTitle:'Seven Hundred',aliases:[]}),'exact');
 }
 // (c) NO Film affected by the stale classification (every key held): the early return is fenced as well
 {
  const f=fresh();
  await seed(f.env,700,'Seven Hundred');
  conflicting(f.file,700,1);
  const fired=hookRead(f,STORED_ROWS,()=>conflicting(f.file,700,0));
  const before=snapshot(f);
  const out=await save(f,{tmdb_700:loc('Семьсот')});
  assert.ok(fired(),'(c) the race ran before the stored rows were compared');
  assert.deepEqual(out,{ok:false,reason:'version_conflict'},'(c) the no-affected-Film early return is fenced');
  assert.equal(snapshot(f),before,'(c) nothing of the commit stays');
  const again=await save(f,{tmdb_700:loc('Семьсот')});
  assert.equal(again.ok,true,'(c) the replan: '+JSON.stringify(again));
  assert.equal(await exact(f,ID(700),{displayTitle:'Семьсот',originalTitle:'Seven Hundred',aliases:[]}),'exact','(c) the replan indexes the Film');
 }
 // (d) the fence does not refuse a stable classification, a TMDB TV key (never looked up) or a Letterboxd key
 {
  const f=fresh();
  await seed(f.env,603,'The Matrix');
  const out=await save(f,{tmdb_603:loc('Матрица'),tmdb_tv_1:loc('Сериал'),'some-slug':loc('Слаг'),'tmdb_x':loc('Икс')});
  assert.equal(out.ok,true,JSON.stringify(out));
  assert.deepEqual(ownerRows(f.file).filter(row=>row.kind==='film').map(row=>[row.source_key,row.identity_state]),[['some-slug','held'],['tmdb_603','verified'],['tmdb_tv_1','held'],['tmdb_x','held']]);
 }
}

// ===== 9. refusals before any write: an inconsistent index schema fails closed, an absent one keeps the legacy batch =====
{
 const partial=fresh();
 await seed(partial.env,603,'The Matrix');
 sqlite(partial.file,'DROP TABLE film_search_sort');
 const out=await save(partial,{tmdb_603:loc('Матрица')});
 assert.deepEqual(out,{ok:false,reason:'owner_review_unavailable'},'a partial schema fails closed');
 assert.equal(rows(partial.file,'SELECT COUNT(*) c FROM owner_review_entry')[0].c,0,'nothing was written');
 const absent=fresh();
 await seed(absent.env,603,'The Matrix');
 sqlite(absent.file,'DROP TABLE film_search_term;DROP TABLE film_search_sort');
 const before=absent.batches.length;
 const legacy=await save(absent,{tmdb_603:loc('Матрица')});
 assert.equal(legacy.ok,true,JSON.stringify(legacy));
 assert.equal(absent.batches.slice(before).flat().some(text=>/film_search_|film_person_cas/.test(text)),false,'absent tables: the legacy batch');
}

// ===== 10. several Films in ONE owner edit: the packed units equal the per-Film units =====
{
 const f=fresh();
 for(const n of [603,604,605])await seed(f.env,n,'Original '+n);
 const out=await save(f,{tmdb_603:loc('Первый'),tmdb_604:loc('Второй'),tmdb_605:loc('Третий')});
 assert.equal(out.ok,true,JSON.stringify(out));
 for(const [n,title] of [[603,'Первый'],[604,'Второй'],[605,'Третий']])assert.equal(await exact(f,ID(n),{displayTitle:title,originalTitle:'Original '+n,aliases:[]}),'exact','Film '+n);
 assert.ok(ownerBatch(f).filter(text=>/^DELETE FROM film_search_term WHERE film_id IN/.test(text)).length===1,'one packed delete for the three Films');
}

// ===== 11. budget: a large owner edit with the index units, on the 100-bind stand-in, measured with the bound tracer of the other budgets =====
{
 const ENTRIES=900,AFFECTED=300;
 let captured=null;
 const f=fresh({maxBinds:100,onBatch:async list=>{if(list.some(item=>/^UPDATE owner_review_authority SET generation/.test(item.__sql??item.text??item.sql??'')))captured=list.map(item=>({sql:item.__sql,params:item.__params}));}});
 // the bound tracer of the other budgets: the ACTUAL statements with their bound values, not the rendered text
 const traced={DB:{...f.db,prepare(sql){const prepared=f.db.prepare(sql);return {...prepared,bind(...params){const statement=prepared.bind(...params);statement.__sql=sql;statement.__params=params;return statement;}};}},BUCKET:f.env.BUCKET};
 const bulk=[];
 for(let n=1000;n<1000+ENTRIES;n++){
  bulk.push(`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${ID(n)}',1,'tmdb:${n}','Original ${n}','${T}');`);
  bulk.push(`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('${ID(n)}','tmdb','${n}',1,0,'{}');`);
  bulk.push(`INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','${ID(n)}',1,'${T}');`);
  bulk.push(`INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film','tmdb_${n}','${JSON.stringify(loc('Первое имя '+n)).replace(/'/g,"''")}','${ID(n)}','verified',1);`);
 }
 sqlite(f.file,bulk.join(''));
 // the existing owner rows are the starting point (an owner set loaded before the index existed): the edit below changes the evidence of AFFECTED Films and leaves the rest
 const second={};
 for(let n=1000;n<1000+ENTRIES;n++)second['tmdb_'+n]=loc((n<1000+AFFECTED?'Второе имя ':'Первое имя ')+n);
 const out=await commit(traced,{expectedRevision:ownerReviewRevision(generationOf(f.file)),document:document(second)});
 assert.equal(out.ok,true,JSON.stringify(out));
 assert.ok(captured,'the large owner batch was captured');
 const total=measureStatements(captured);
 assert.ok(total.statements<=950,'within the supported statement envelope ('+total.statements+')');
 assert.ok(total.bytes<=1000000,'within the supported batch bytes ('+total.bytes+')');
 assert.ok(total.maxParams<=100,'at most 100 bound parameters per statement');
 assert.ok(total.maxSqlBytes<=90000,'within the statement size ('+total.maxSqlBytes+')');
 assert.equal(await exact(f,ID(1000),{displayTitle:'Второе имя 1000',originalTitle:'Original 1000',aliases:[]}),'exact','an affected Film');
 assert.equal(rows(f.file,`SELECT COUNT(*) c FROM film_search_sort WHERE film_id='${ID(1000+ENTRIES-1)}'`)[0].c,0,'an unaffected Film is not indexed by this commit');
 console.log('film-search-index-owner-writer budget: owner edit of '+ENTRIES+' entries, '+AFFECTED+' Films affected, statements='+total.statements+' sqlBytes='+total.sqlBytes+' boundBytes='+total.boundBytes+' maxStatement='+total.maxStatementBytes+' maxParams='+total.maxParams+' (bound tracer; a measurement, not a cap)');
 // the realistic owner edit: ONE Film of the full set (the Admin routes edit one title)
 const one={...second,tmdb_1001:loc('Единственная правка')};
 captured=null;
 const single=await commit(traced,{expectedRevision:ownerReviewRevision(generationOf(f.file)),document:document(one)});
 assert.equal(single.ok,true,JSON.stringify(single));
 const small=measureStatements(captured);
 assert.ok(small.statements<150,'a one-Film edit of the 900-entry set needs a few dozen statements ('+small.statements+'), not one per row');
 console.log('film-search-index-owner-writer budget: one-Film edit of the same set, statements='+small.statements+' sqlBytes='+small.sqlBytes+' boundBytes='+small.boundBytes);
 // beyond the statement envelope the commit is refused before any row is deleted (owner_review_too_large), never deferred
 const all={};
 for(let n=1000;n<1000+ENTRIES;n++)all['tmdb_'+n]=loc('Третье имя '+n);
 const before=JSON.stringify(counts(f.file));
 const refused=await commit(traced,{expectedRevision:ownerReviewRevision(generationOf(f.file)),document:document(all)});
 assert.deepEqual(refused,{ok:false,reason:'owner_review_too_large'},'an edit that changes the evidence of every one of the '+ENTRIES+' Films exceeds the atomic envelope and is refused');
 assert.equal(JSON.stringify(counts(f.file)),before,'nothing was written by the refused commit');
}

// ===== 12. no previously supported owner edit is refused by the packing: rows pack by BYTES and binds, and the realistic large edit is measured =====
{
 const tracerOf=f=>({DB:{...f.db,prepare(sql){const prepared=f.db.prepare(sql);return {...prepared,bind(...params){const statement=prepared.bind(...params);statement.__sql=sql;statement.__params=params;return statement;}};}},BUCKET:f.env.BUCKET});
 // (a) sixteen individually valid records of about 6 KB (a Person edit, no Film delta): the legacy shape spent one statement per record, about 100 KB in all. The packed shape must not refuse them because
 // they share a statement: it starts a new INSERT whenever the next row would pass the statement size, and no statement passes the budget.
 {
  let captured=null;
  const f=fresh({maxBinds:100,onBatch:async list=>{if(list.some(item=>/^UPDATE owner_review_authority SET generation/.test(item.__sql??item.text??item.sql??'')))captured=list.map(item=>({sql:item.__sql,params:item.__params}));}});
  const big={};
  for(let n=0;n<16;n++)big['person:p'+n]={...person('Имя '+n),note:'x'.repeat(6000)};
  const out=await commit(tracerOf(f),{expectedRevision:ownerReviewRevision(generationOf(f.file)),document:document({},big)});
  assert.equal(out.ok,true,'sixteen valid 6 KB records are accepted: '+JSON.stringify(out));
  const total=measureStatements(captured);
  assert.ok(total.maxStatementBytes<=90000,'no statement passes the statement budget ('+total.maxStatementBytes+')');
  assert.ok(total.statements<=1+1+1+16,'never more statements than the legacy one-per-record shape ('+total.statements+')');
  assert.equal(rows(f.file,'SELECT COUNT(*) c FROM owner_review_entry')[0].c,16,'all sixteen rows were written');
  console.log('film-search-index-owner-writer budget: sixteen 6 KB records, statements='+total.statements+' boundBytes='+total.boundBytes+' maxStatement='+total.maxStatementBytes);
 }
 // (b) a record that alone passed the legacy statement budget keeps the legacy verdict (refused, nothing written), whatever it is packed with
 {
  const f=fresh({maxBinds:100});
  const out=await commit(f.env,{expectedRevision:ownerReviewRevision(generationOf(f.file)),document:document({},{'person:big':{...person('Имя'),note:'y'.repeat(95000)}})});
  assert.deepEqual(out,{ok:false,reason:'owner_review_too_large'},'one record over the statement size is refused exactly as before');
  assert.equal(rows(f.file,'SELECT COUNT(*) c FROM owner_review_entry')[0].c,0);
 }
 // (c) the realistic large edit: the full set of 900 entries, the rest verified and HELD of them held (Films admitted after the owner set was written), an ordinary one-title edit that ALSO reclassifies all
 // the held keys as verified (`classifiedRows` reclassifies the whole set), each Film carrying ALIASES accumulated aliases of about 70 characters. This is what a real Admin edit of a large set can cost.
 const realistic=async(HELD,ALIASES)=>{
  const TOTAL=900,VERIFIED=TOTAL-HELD;
  let captured=null;
  const f=fresh({maxBinds:100,onBatch:async list=>{if(list.some(item=>/^UPDATE owner_review_authority SET generation/.test(item.__sql??item.text??item.sql??'')))captured=list.map(item=>({sql:item.__sql,params:item.__params}));}});
  const bulk=[];
  for(let n=2000;n<2000+TOTAL;n++){
   bulk.push(`INSERT INTO film (id,contract_version,canonical_identity,original_title,updated_at) VALUES ('${ID(n)}',1,'tmdb:${n}','Original ${n}','${T}');`);
   bulk.push(`INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting,provenance_json) VALUES ('${ID(n)}','tmdb','${n}',1,0,'{}');`);
   bulk.push(`INSERT INTO canonical_revision (kind,id,revision,updated_at) VALUES ('film','${ID(n)}',1,'${T}');`);
   if(n>=2000+VERIFIED)for(let a=0;a<ALIASES;a++)bulk.push(`INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES ('${ID(n)}','alternative','Alternative title number ${String(a).padStart(2,'0')} of the representative film ${n}','{}');`);
   const verified=n<2000+VERIFIED;
   bulk.push(`INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film','tmdb_${n}','${JSON.stringify(loc('Первое имя '+n)).replace(/'/g,"''")}',${verified?`'${ID(n)}'`:'NULL'},'${verified?'verified':'held'}',1);`);
  }
  sqlite(f.file,bulk.join(''));
  const edit={};
  for(let n=2000;n<2000+TOTAL;n++)edit['tmdb_'+n]=loc((n===2001?'Единственная правка ':'Первое имя ')+n);
  const out=await commit(tracerOf(f),{expectedRevision:ownerReviewRevision(generationOf(f.file)),document:document(edit)});
  if(!out.ok){
   assert.deepEqual(out,{ok:false,reason:'owner_review_too_large'},'the only refusal of the edit is the typed size refusal');
   assert.equal(rows(f.file,"SELECT COUNT(*) c FROM owner_review_entry WHERE identity_state='verified'")[0].c,VERIFIED,'a refused edit writes nothing');
   return {ok:false};
  }
  const total=measureStatements(captured);
  assert.ok(total.statements<=950&&total.bytes<=1000000&&total.maxStatementBytes<=90000&&total.maxParams<=100,'an accepted edit is within the supported envelope');
  assert.equal(rows(f.file,"SELECT COUNT(*) c FROM owner_review_entry WHERE identity_state='verified'")[0].c,TOTAL,'the held keys were reclassified');
  assert.equal(await exact(f,ID(2001),{displayTitle:'Единственная правка 2001',originalTitle:'Original 2001',aliases:[]}),'exact','the edited Film');
  return {ok:true,total};
 };
 const describe=(held,aliases,result)=>'film-search-index-owner-writer budget: realistic edit of 900 entries, '+held+' held keys reclassified, '+aliases+' accumulated aliases per Film: '+(result.ok?'accepted, statements='+result.total.statements+' sqlBytes='+result.total.sqlBytes+' boundBytes='+result.total.boundBytes+' maxStatement='+result.total.maxStatementBytes:'refused owner_review_too_large, nothing written')+' (a measurement, not a cap)';
 for(const [held,aliases] of [[120,0],[20,5]]){
  const result=await realistic(held,aliases);
  assert.equal(result.ok,true,'an ordinary large edit that reclassifies '+held+' Films with '+aliases+' aliases each is accepted');
  console.log(describe(held,aliases,result));
 }
 // the residual limit, measured (never asserted as a cap): the index rows of the Films whose evidence changes ride in the same atomic batch, about 220 term rows (13 KB, 9 statements) per Film with 5
 // 70-character aliases and about 1 100 rows (about 100 KB) per Film with 40, so the supported 950 statements / 1 MB hold roughly 70 and 9 such Films. Reported to the Coordinator with this evidence.
 for(const [held,aliases] of [[40,5],[80,5],[5,40],[10,40]]){
  const result=await realistic(held,aliases);
  console.log(describe(held,aliases,result));
 }
}

console.log('film-search-index-owner-writer: ok');
