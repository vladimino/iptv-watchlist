// AIR-808 S3.3 (ADR 0243 decision 3): mergeFilms maintains the derived search index in its OWN fenced merge batch, on the sqlite3-CLI D1
// stand-in over the real migration chain. No Worker, R2, TMDB or production access. The index is inert while its tables are absent; with the tables present the owner domain must be
// provably D1-authoritative, a partial schema fails closed, an owner conflict never indexes a lower tier, and an owner commit between plan and commit refuses the whole batch.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {mutateFilm,mutatePerson,mergeFilms,MUTATION_STATEMENT_CAP} from '../src/canonical-mutations.js';
import {receiptedWrite,requestIdOf,digestOf} from '../src/canonical-receipts.js';
import {recordLocalizationSources} from '../src/localization-sources.js';
import {writeFilmLocalizationProjection,readProjectionInputs} from '../src/film-localization-projection.js';
import {filmSearchIndexReadback} from '../src/film-search-index-writer.js';
import {displayTitleOf,planFilmSearchIndexUnit} from '../src/film-search-index-unit.js';
import {fenced} from '../src/canonical-mutations.js';
import {measureStatements} from '../src/film-search-index-writer.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-film-index-unit-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sqlite=(file,text)=>{const r=sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});if(r.status!==0)throw new Error(r.stderr);};
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';
const BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');";
const T='2026-12-06T10:00:00.000Z';
const ID='film:tmdb:603';
const code=expected=>error=>error.code===expected;

const templates={};
function template(kind){
 if(templates[kind])return templates[kind];
 const file=path.join(root,'tpl-'+kind+'.sqlite');
 sqlite(file,chain.map(name=>fs.readFileSync('migrations/'+name,'utf8')).join('\n'));
 sqlite(file,VERIFY+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1;UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1");
 if(kind!=='owner_r2')sqlite(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
 sqlite(file,BASELINE);
 if(kind==='absent')sqlite(file,'DROP TABLE film_search_term;DROP TABLE film_search_sort');
 if(kind==='partial')sqlite(file,'DROP TABLE film_search_sort');
 return templates[kind]=file;
}
let n=0;
function fresh(kind='present',options={}){
 const file=path.join(root,'w-'+(n++)+'.sqlite');
 fs.copyFileSync(template(kind),file);
 const batches=[];
 const env={DB:d1Standin(file,{...options,onBatch:async statements=>{batches.push(statements.map(item=>item.text??item.sql));if(options.onBatch)await options.onBatch(statements);}})};
 return {file,env,batches};
}
const ownerEntry=(file,key,value,{link=ID,generation=1}={})=>sqlite(file,`INSERT INTO owner_review_entry (kind,source_key,payload_json,identity_link,identity_state,generation) VALUES ('film','${key}','${JSON.stringify({localization:{status:'reviewed',value,provenance:{authority:'owner'},updatedAt:T}}).replace(/'/g,"''")}','${link}','verified',${generation})`);
const unitRows=(file,id=ID)=>({terms:rows(file,`SELECT kind,term,name_id,src_mask FROM film_search_term WHERE film_id='${id}' ORDER BY kind,term,name_id`),sort:rows(file,`SELECT sort_key,unnamed FROM film_search_sort WHERE film_id='${id}'`)});
const seed=(env,extra={})=>mutateFilm(env,{id:ID,expectedRevision:0,at:T,film:{contractVersion:1,originalTitle:extra.originalTitle,externalIds:[{scheme:'tmdb',value:'603',trusted:true}],aliases:extra.aliases||[]}});
const exact=async(env,input)=>(await filmSearchIndexReadback(env.DB,{filmId:ID,...input})).state;
const revision=file=>Number(rows(file,`SELECT revision FROM canonical_revision WHERE kind='film' AND id='${ID}'`)[0]?.revision??0);


const src=(source,value,extra={})=>({source,value,sourceVersion:'v1',provenance:{query:'label'},observedAt:'2026-12-06T09:00:00.000Z',...extra});
const termsOf=file=>unitRows(file).terms.map(row=>row.term);
const BASE={kind:'film',id:ID,at:T};

const ID2='film:tmdb:604';
const rows1=(file,text)=>rows(file,text);
const seedB=(env,id,tmdb,extra={})=>mutateFilm(env,{id,expectedRevision:0,at:T,film:{contractVersion:1,originalTitle:extra.originalTitle,externalIds:[{scheme:'tmdb',value:tmdb,trusted:true}],aliases:extra.aliases||[]}});
const revOf=(file,id)=>Number(rows(file,`SELECT revision FROM canonical_revision WHERE kind='film' AND id='${id}'`)[0]?.revision??0);
const merge=(env,file,{from=ID2,to=ID}={})=>mergeFilms(env,{from,to,expected:{from:revOf(file,from),to:revOf(file,to)},at:T,evidence:{verified:true}});
const aliasValues=(file,id=ID)=>rows(file,`SELECT kind,value FROM film_alias WHERE film_id='${id}' ORDER BY kind,value`);
const stateOf=file=>JSON.stringify({a:rows(file,'SELECT film_id,kind,value,LENGTH(CAST(provenance_json AS BLOB)) n,substr(provenance_json,1,60) h,substr(provenance_json,-60) e FROM film_alias ORDER BY 1,2,3'),r:rows(file,'SELECT * FROM film_redirect'),f:rows(file,'SELECT id FROM film ORDER BY id'),t:rows(file,'SELECT * FROM film_search_term ORDER BY 1,2,3'),s:rows(file,'SELECT * FROM film_search_sort ORDER BY 1'),v:rows(file,'SELECT * FROM canonical_revision ORDER BY 1,2')});
const POSITIONS=(texts,patterns)=>patterns.map(pattern=>texts.findIndex(text=>pattern.test(text)));

// 1. Tables absent: the merge keeps the old path (no index or preserved-name statement) and still succeeds.
{
 const {file,env,batches}=fresh('absent');
 await seed(env,{originalTitle:'The Matrix'});await seedB(env,ID2,'604',{originalTitle:'Reloaded'});
 const before=batches.length;
 await merge(env,file);
 const text=batches.slice(before).flat().join('\n');
 assert.equal(/film_search_|fromFilmId|owner_review_/.test(text),false,'no index statement while the tables are absent');
 assert.equal(rows(file,`SELECT to_film_id t FROM film_redirect WHERE from_id='${ID2}'`)[0].t,ID);
}

// 2. Present: one batch, ordered; retired names preserved and searchable; retired index rows gone; survivor unit exact; both revisions bumped.
{
 const {file,env,batches}=fresh();
 await seed(env,{originalTitle:'The Matrix',aliases:[{kind:'alternative',value:'Matrix One'}]});
 await seedB(env,ID2,'604',{originalTitle:'Reloaded',aliases:[{kind:'alternative',value:'Neo Returns'}]});
 await recordLocalizationSources(env,{kind:'film',id:ID2,at:T,expectedRevision:revOf(file,ID2),requestId:'s2',sources:[src('tmdb','Перезагрузка')]});
 sqlite(file,`INSERT INTO film_dimension (film_id,dimension,status,source,value,updated_at) VALUES ('${ID2}','localization','automatic','tmdb','Устаревшая проекция','2026-12-01T00:00:00.000Z')`);
 assert.ok(unitRows(file,ID2).terms.length>0,'the retired Film is indexed before the merge');
 const before=batches.length,revFrom=revOf(file,ID2),revTo=revOf(file,ID);
 await merge(env,file);
 const mergeBatch=batches.slice(before).find(texts=>texts.some(text=>/INSERT INTO film_redirect/.test(text)));
 assert.ok(mergeBatch,'the merge is one batch');
 const [proof,names,removal,del,unit,bump]=POSITIONS(mergeBatch,[/owner_review_/,/merged_title/,/DELETE FROM film_search_term WHERE film_id = 'film:tmdb:604'/,/^DELETE FROM film WHERE id=/,/^INSERT INTO film_search_sort/,/INSERT INTO canonical_revision/]);
 assert.ok(proof>=0&&proof<names&&names<del&&removal>=0&&removal<del,'owner proof first, names before the Film delete, source index removal before the Film delete');
 const firstMutation=mergeBatch.findIndex(text=>/^(INSERT INTO film_external_id|UPDATE film_external_id|DELETE FROM film_external_id)/.test(text));
 assert.ok(proof<firstMutation,'the owner proof precedes the first mutation');
 assert.ok(unit>del&&unit<bump,'the survivor unit follows the Film delete and precedes the revision bumps');
 assert.equal(unitRows(file,ID2).terms.length,0);assert.equal(unitRows(file,ID2).sort.length,0,'the retired Film leaves no index rows');
 const kinds=aliasValues(file).map(row=>row.kind+':'+row.value);
 assert.ok(kinds.includes('merged_title:Reloaded'),'retired original title kept');
 assert.ok(kinds.includes('merged_title:Перезагрузка'),'retired authoritative resolved display title kept');
 assert.equal(kinds.some(item=>item.includes('Устаревшая')),false,'the stale projected value is not what is kept');
 assert.ok(kinds.includes('alternative:Neo Returns')&&kinds.includes('alternative:Matrix One'),'aliases unioned');
 assert.ok(revOf(file,ID)>revTo,'survivor revision bumped');
 assert.ok(rows(file,`SELECT revision r FROM canonical_revision WHERE kind='film' AND id='${ID2}'`)[0].r>revFrom,'retired revision bumped');
 const aliases=aliasValues(file).map(row=>row.value);
 const dimension=rows(file,`SELECT value FROM film_dimension WHERE film_id='${ID}' AND dimension='localization'`)[0];
 assert.equal(await exact(env,{displayTitle:'Перезагрузка',originalTitle:'The Matrix',aliases}),'exact','survivor unit equals a rebuild from the stored rows (title from the moved localization source)');
 assert.equal(rows(file,`SELECT COUNT(*) c FROM film_localization_source WHERE film_id='${ID}' AND source='tmdb'`)[0].c,1,'the retired source row moved');
 void dimension;
 assert.ok(termsOf(file).some(term=>/reloaded/i.test(term)||/перезагрузка/i.test(term)),'the retired titles find the survivor');
}

// 3. Repeat merge is a no-op without a batch; an already redirected survivor is refused.
{
 const {file,env,batches}=fresh();
 await seed(env,{originalTitle:'The Matrix'});await seedB(env,ID2,'604',{originalTitle:'Reloaded'});
 await merge(env,file);
 const before=batches.length;
 const again=await mergeFilms(env,{from:ID2,to:ID,expected:{from:1,to:1},at:T,evidence:{verified:true}});
 assert.equal(again.already,true);assert.equal(batches.length,before,'no write on the repeat');
 await assert.rejects(()=>mergeFilms(env,{from:ID,to:ID2,expected:{from:1,to:1},at:T,evidence:{verified:true}}),code('film_person_redirect'));
}

// 4. Owner conflict on the retired Film: candidates are preserved separately (no winner), no display title is indexed from the conflict.
{
 const {file,env}=fresh();
 await seed(env,{originalTitle:'The Matrix'});await seedB(env,ID2,'604',{originalTitle:'Reloaded'});
 ownerEntry(file,'k1','Первый кандидат',{link:ID2});ownerEntry(file,'k2','Второй кандидат',{link:ID2});
 await merge(env,file);
 const kinds=aliasValues(file).map(row=>row.kind+':'+row.value);
 assert.ok(kinds.includes('merged_owner_candidate:Первый кандидат')&&kinds.includes('merged_owner_candidate:Второй кандидат'),'both candidates preserved');
 assert.equal(kinds.some(item=>item.startsWith('merged_title:Первый')||item.startsWith('merged_title:Второй')),false,'no candidate is promoted to a title');
 assert.equal(unitRows(file,ID2).terms.length,0);
 assert.equal(await exact(env,{displayTitle:null,originalTitle:'The Matrix',aliases:aliasValues(file).map(row=>row.value)}),'exact','survivor index: null display title, candidates and retired original as aliases');
}

// 5. Row-size overflow measured by the database on the composed row (valid contribution arrays, escaped JSON): over the limit refuses with the typed code and writes nothing; just under succeeds.
{
 const pad=size=>JSON.stringify([{source:'merge',fromFilmId:'film:tmdb:900',at:T,names:['original_title'],note:'"\\é'.repeat(Math.max(1,Math.floor(size/5)))}]);
 const seedRow=(file,provenance)=>sqlite(file,`INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES ('${ID}','merged_title','Reloaded','${provenance.replace(/'/g,"''")}')`);
 const base=Buffer.byteLength(ID)+Buffer.byteLength('merged_title')+Buffer.byteLength('Reloaded');
 const room=file=>2000000-base-Number(rows(file,`SELECT LENGTH(CAST(provenance_json AS BLOB)) n FROM film_alias WHERE film_id='${ID}' AND value='Reloaded'`)[0].n);
 {
  const {file,env}=fresh();
  await seed(env,{originalTitle:'The Matrix'});await seedB(env,ID2,'604',{originalTitle:'Reloaded'});
  seedRow(file,pad(1999000));
  assert.ok(room(file)<400,'the stored row is within a contribution of the limit');
  const before=stateOf(file);
  await assert.rejects(()=>merge(env,file),code('film_search_index_row_too_large'));
  assert.equal(stateOf(file),before,'nothing was written');
 }
 {
  const {file,env}=fresh();
  await seed(env,{originalTitle:'The Matrix'});await seedB(env,ID2,'604',{originalTitle:'Reloaded'});
  seedRow(file,pad(1000000));
  await merge(env,file);
  assert.ok(room(file)>=0,'a row well under the limit takes the contribution');
  assert.equal(rows(file,`SELECT COUNT(*) c FROM film_redirect`)[0].c,1);
 }
}

// 5b. Lossless history of generated aliases (P1.2): X merged into A and Y merged into B each preserve the same text with their own contribution; merging A into B keeps both.
{
 const X='film:tmdb:605',Y='film:tmdb:606';
 const contributions=(file,film,kind,value)=>JSON.parse(rows(file,`SELECT provenance_json p FROM film_alias WHERE film_id='${film}' AND kind='${kind}' AND value='${value}'`)[0].p);
 const {file,env}=fresh();
 await seed(env,{originalTitle:'The Matrix'});await seedB(env,ID2,'604',{originalTitle:'Reloaded'});
 await seedB(env,X,'605',{originalTitle:'Shared name'});await seedB(env,Y,'606',{originalTitle:'Shared name'});
 ownerEntry(file,'kx1','Общий кандидат',{link:X});ownerEntry(file,'kx2','Иной кандидат',{link:X});
 ownerEntry(file,'ky1','Общий кандидат',{link:Y});ownerEntry(file,'ky2','Другой кандидат',{link:Y});
 await merge(env,file,{from:X,to:ID});await merge(env,file,{from:Y,to:ID2});
 assert.deepEqual(contributions(file,ID,'merged_title','Shared name').map(item=>item.fromFilmId),[X]);
 assert.deepEqual(contributions(file,ID2,'merged_title','Shared name').map(item=>item.fromFilmId),[Y]);
 await merge(env,file,{from:ID,to:ID2});
 const title=contributions(file,ID2,'merged_title','Shared name');
 assert.deepEqual(title.map(item=>item.fromFilmId).sort(),[X,Y],'both stored contributions of the same alias survive; the merge adds none for it (A had a different original)');
 const candidate=contributions(file,ID2,'merged_owner_candidate','Общий кандидат');
 assert.ok(['film:tmdb:605','film:tmdb:606'].every(from=>candidate.some(item=>item.fromFilmId===from)),'the stored contributions of both earlier merges survive');
 assert.deepEqual([...new Set(candidate.map(item=>item.sourceKey))].sort(),['kx1','ky1'],'equal text from different owner source keys: both source keys kept');
 assert.equal(new Set(candidate.map(item=>JSON.stringify(item))).size,candidate.length,'no contribution is duplicated');
 assert.equal(rows(file,`SELECT COUNT(*) c FROM film_alias WHERE film_id='${ID2}' AND value='Shared name'`)[0].c,1,'one alias row');
 const aliases=aliasValues(file,ID2).map(row=>row.value);
 assert.equal((await filmSearchIndexReadback(env.DB,{filmId:ID2,displayTitle:null,originalTitle:'Reloaded',aliases})).state,'exact','survivor index rebuilds exactly from the stored aliases');
 // replay: the same merge again writes nothing; a repeated copy of the same contributions would add none either
 const before=stateOf(file);
 assert.equal((await mergeFilms(env,{from:ID,to:ID2,expected:{from:1,to:1},at:T,evidence:{verified:true}})).already,true);
 assert.equal(stateOf(file),before);
}
{
 // cumulative overflow through the COPY: the survivor already holds the alias near the limit, the retired Film's contribution would not fit
 const X='film:tmdb:605';
 const {file,env}=fresh();
 await seed(env,{originalTitle:'The Matrix'});await seedB(env,ID2,'604',{originalTitle:'Reloaded'});await seedB(env,X,'605',{originalTitle:'Shared name'});
 await merge(env,file,{from:X,to:ID});
 const filler=JSON.stringify([{f:'"\\é'.repeat(390000)},{source:'merge',fromFilmId:'film:tmdb:777',at:T,names:['original_title']}]);
 sqlite(file,`INSERT INTO film_alias (film_id,kind,value,provenance_json) VALUES ('${ID2}','merged_title','Shared name','${filler.replace(/'/g,"''")}')`);
 const before=stateOf(file);
 await assert.rejects(()=>merge(env,file,{from:ID,to:ID2}),code('film_search_index_row_too_large'));
 assert.equal(stateOf(file),before,'the copy overflow rolls the whole merge back');
}

// 6. Race: an owner commit between plan and commit refuses the whole batch and leaves state unchanged.
{
 const {file,env}=fresh();
 await seed(env,{originalTitle:'The Matrix'});await seedB(env,ID2,'604',{originalTitle:'Reloaded'});
 const real=env.DB.batch.bind(env.DB);
 let injected=false;
 env.DB.batch=async statements=>{if(!injected&&statements.some(item=>/INSERT INTO film_redirect/.test(item.text??item.sql??''))){injected=true;ownerEntry(file,'late','Поздний',{link:ID2});}return real(statements);};
 const before=stateOf(file);
 await assert.rejects(()=>merge(env,file),error=>error.code==='film_person_precondition'&&error.code!=='film_search_index_row_too_large');
 assert.equal(stateOf(file),before,'an owner commit between plan and commit refuses the whole batch with its real refusal, not a size diagnosis');
}

// 7. Partial schema and an unavailable owner domain fail closed: nothing is merged.
{
 const {file,env}=fresh();
 await seed(env,{originalTitle:'The Matrix'});await seedB(env,ID2,'604',{originalTitle:'Reloaded'});
 sqlite(file,'DROP TABLE film_search_sort');
 await assert.rejects(()=>merge(env,file),code('film_search_index_schema_inconsistent'));
 assert.equal(rows(file,'SELECT COUNT(*) c FROM film_redirect')[0].c,0);
}
{
 const {file,env}=fresh();
 await seed(env,{originalTitle:'The Matrix'});await seedB(env,ID2,'604',{originalTitle:'Reloaded'});
 sqlite(file,"UPDATE owner_review_authority SET mode='r2' WHERE id=1");
 await assert.rejects(()=>merge(env,file),code('localization_owner_unavailable'));
 assert.equal(rows(file,'SELECT COUNT(*) c FROM film_redirect')[0].c,0);
}
// 8. Localization sources: a strictly newer retired source replaces the survivor's, an older one does not; the survivor unit follows the post-merge sources.
{
 const {file,env}=fresh();
 await seed(env,{originalTitle:'The Matrix'});await seedB(env,ID2,'604',{originalTitle:'Reloaded'});
 await recordLocalizationSources(env,{kind:'film',id:ID,at:T,expectedRevision:revOf(file,ID),requestId:'l1',sources:[src('tmdb','Матрица',{observedAt:'2026-12-06T08:00:00.000Z'})]});
 await recordLocalizationSources(env,{kind:'film',id:ID2,at:T,expectedRevision:revOf(file,ID2),requestId:'l2',sources:[src('tmdb','Перезагрузка',{observedAt:'2026-12-06T09:30:00.000Z'})]});
 await merge(env,file);
 assert.equal(rows(file,`SELECT value v FROM film_localization_source WHERE film_id='${ID}' AND source='tmdb'`)[0].v,'Перезагрузка','the newer retired source won');
 const aliases=aliasValues(file).map(row=>row.value);
 assert.equal(await exact(env,{displayTitle:'Перезагрузка',originalTitle:'The Matrix',aliases}),'exact');
}
{
 const {file,env}=fresh();
 await seed(env,{originalTitle:'The Matrix'});await seedB(env,ID2,'604',{originalTitle:'Reloaded'});
 await recordLocalizationSources(env,{kind:'film',id:ID,at:T,expectedRevision:revOf(file,ID),requestId:'l3',sources:[src('tmdb','Матрица',{observedAt:'2026-12-06T09:30:00.000Z'})]});
 await recordLocalizationSources(env,{kind:'film',id:ID2,at:T,expectedRevision:revOf(file,ID2),requestId:'l4',sources:[src('tmdb','Перезагрузка',{observedAt:'2026-12-06T08:00:00.000Z'})]});
 await merge(env,file);
 assert.equal(rows(file,`SELECT value v FROM film_localization_source WHERE film_id='${ID}' AND source='tmdb'`)[0].v,'Матрица','the older retired source did not replace the survivor source');
 const aliases=aliasValues(file).map(row=>row.value);
 assert.equal(await exact(env,{displayTitle:'Матрица',originalTitle:'The Matrix',aliases}),'exact');
 assert.ok(aliases.includes('Перезагрузка'),'the retired display title is still searchable');
}

// 9. Owner evidence over the union: an owner title linked to the retired Film becomes the survivor display title, and the survivor unit is exact.
{
 const {file,env}=fresh();
 await seed(env,{originalTitle:'The Matrix'});await seedB(env,ID2,'604',{originalTitle:'Reloaded'});
 ownerEntry(file,'own1','Владелец',{link:ID2});
 await merge(env,file);
 const aliases=aliasValues(file).map(row=>row.value);
 assert.equal(await exact(env,{displayTitle:'Владелец',originalTitle:'The Matrix',aliases}),'exact','owner title of the retired Film titles the survivor');
 assert.equal(unitRows(file,ID2).terms.length,0);
}

// 10. Budget of the COMPLETE merge batch. Fixture (reported below): both Films carry 40 accumulated aliases of about 80 characters; each already absorbed 6 earlier merges (a redirect closure of
// 6 retired ids on each side, with their preserved names as accumulated merged aliases); the survivor has 5 owner entries, and the retired Film an owner CONFLICT of 3 candidates (preserved as
// merged_owner_candidate contributions) plus 3 owner entries on its own closure. One mergeFilms call; the whole captured batch is measured with measureStatements.
{
 let captured=null;
 const plain=fresh('present',{onBatch:async list=>{if(list.some(item=>/INSERT INTO film_redirect \(from_id,to_film_id,at\) VALUES \('film:tmdb:604'/.test(item.__sql||'')||/^INSERT INTO film_redirect/.test(item.__sql||'')&&item.__params?.[0]===ID2))captured=list.map(item=>({sql:item.__sql,params:item.__params}));}});
 const {file}=plain;
 const env={DB:{...plain.env.DB,prepare(sql){const prepared=plain.env.DB.prepare(sql);return {bind(...params){const statement=prepared.bind(...params);statement.__sql=sql;statement.__params=params;return statement;},first:()=>prepared.first(),all:()=>prepared.all(),run:()=>prepared.run()};}}};
 const heavy=prefix=>Array.from({length:40},(_,index)=>({kind:'alternative',value:prefix+' '+String(index).padStart(3,'0')+' '+'слово'.repeat(12)}));
 await seed(env,{originalTitle:'The Matrix',aliases:heavy('A')});await seedB(env,ID2,'604',{originalTitle:'Reloaded',aliases:heavy('B')});
 const earlier=[];
 for(let i=0;i<6;i++){
  for(const [target,base] of [[ID,700],[ID2,800]]){
   const id='film:tmdb:'+(base+i);
   await seedB(env,id,String(base+i),{originalTitle:'Earlier '+base+' '+i});
   ownerEntry(file,'own-'+base+'-'+i,'Владелец '+base+' '+i,{link:id});
   await merge(env,file,{from:id,to:target});earlier.push(id);
  }
 }
 // the survivor's own owner entries agree with each other; the retired Film's entries conflict (three distinct values)
 sqlite(file,"DELETE FROM owner_review_entry WHERE source_key LIKE 'own-700-%'");
 for(let i=0;i<5;i++)ownerEntry(file,'surv-'+i,'Владелец выживший',{link:ID});
 sqlite(file,"DELETE FROM owner_review_entry WHERE source_key LIKE 'own-800-%'");
 for(let i=0;i<3;i++)ownerEntry(file,'ret-'+i,'Кандидат '+i,{link:ID2});
 for(let i=0;i<3;i++)ownerEntry(file,'retc-'+i,'Кандидат 2'+i,{link:'film:tmdb:80'+i});
 const closureFrom=rows(file,`SELECT COUNT(*) c FROM film_redirect WHERE to_film_id='${ID2}'`)[0].c,closureTo=rows(file,`SELECT COUNT(*) c FROM film_redirect WHERE to_film_id='${ID}'`)[0].c;
 assert.equal(closureFrom,6);assert.equal(closureTo,6);
 await merge(env,file);
 assert.ok(captured&&captured.length>0,'the merge batch was captured');
 const total=measureStatements(captured);
 assert.ok(total.maxParams<=100,'at most 100 bound parameters per statement ('+total.maxParams+')');
 assert.ok(total.maxSqlBytes<=100000,'at most 100000 bytes of SQL per statement ('+total.maxSqlBytes+')');
 assert.ok(total.maxStringBytes<=2000000&&total.maxRowBytes<=2000000,'string and row limits');
 const candidates=rows(file,`SELECT COUNT(*) c FROM film_alias WHERE film_id='${ID}' AND kind='merged_owner_candidate'`)[0].c;
 assert.ok(candidates>=3,'the conflict candidates were preserved ('+candidates+')');
 console.log('film-search-index-merge-writer budget: closure '+closureFrom+'+'+closureTo+' redirects, aliases 40+40 accumulated, conflict candidates '+candidates+', statements='+captured.length+' sqlBytes='+total.sqlBytes+' boundBytes='+total.boundBytes+' maxStatement='+total.maxStatementBytes+' maxParams='+total.maxParams);
}

console.log('film-search-index-merge-writer: ok');
