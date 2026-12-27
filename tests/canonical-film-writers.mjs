// AIR-374 P2a / ADR 0120: the fenced canonical Film writers (identity overwrite, film_metadata, film_sync_state, watchlist membership, lifecycle rows and the
// effective localization) on the sqlite3-CLI D1 stand-in. No Worker, R2, TMDB or production access; the module stays dormant. One template database per marker
// stage is built once and copied per scenario. FILM_WRITERS_SOURCE points the test at a mutant copy (tests/canonical-film-writers-mutation.mjs).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';
import {mutateFilm,mutatePerson} from '../src/canonical-mutations.js';
import {fenced,MUTATION_STATEMENT_CAP} from '../src/canonical-mutations.js';
import {planFilmWrite,writerRoute,dispatch,readback,readRevisions,GAPS} from '../src/canonical-producers.js';
import {filmFactsOf} from '../src/canonical-producer-workflow.js';

// AIR-374: FILM_WRITERS_SECTIONS=1,4,7b runs only those numbered sections (each builds its own scenario from the shared template); unset runs all. The mutation check runs a mutant against the section that kills it first and against the whole file before it calls it a survivor.
const ONLY=new Set((process.env.FILM_WRITERS_SECTIONS||'').split(',').filter(Boolean));
const section=name=>ONLY.size===0||ONLY.has(name);
const writers=await import(process.env.FILM_WRITERS_SOURCE?pathToFileURL(process.env.FILM_WRITERS_SOURCE).href:'../src/canonical-film-writers.js');
const {planFilmFacts,readFilmSnapshot,writeFilmFacts,FILM_FACTS_SOURCE_CAP,TITLE_SOURCE_ORDER,P6_DIFFERENTIAL_EXCEPTIONS}=writers;

const root=fs.mkdtempSync(path.join(os.tmpdir(),'iptv-film-writers-'));
const chain=fs.readdirSync('migrations').filter(name=>/^\d{4}_.*\.sql$/.test(name)).sort();
const sql=name=>fs.readFileSync('migrations/'+name,'utf8');
const sqlite=(file,text)=>sqliteSync(['-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text,encoding:'utf8',maxBuffer:1<<26});
const rows=(file,text)=>{const r=sqliteSync(['-json','-bail',file],{input:'PRAGMA foreign_keys=ON;\n'+text+';',encoding:'utf8'});if(r.status!==0)throw new Error(r.stderr);const o=r.stdout.trim();return o?JSON.parse(o):[];};
const VERIFY="UPDATE film_person_baseline SET state='loading',reference='t' WHERE id=1;UPDATE film_person_baseline SET state='verified' WHERE id=1;";
const templates={};
function template(stage){
 if(templates[stage])return templates[stage];
 const file=path.join(root,'tpl-'+stage+'.sqlite');
 const upTo=stage==='legacy'?chain.findIndex(name=>name.startsWith('0013_')):chain.length;
 assert.equal(sqlite(file,chain.slice(0,upTo).map(sql).join('\n')).status,0);
 if(upTo===chain.length)sqlite(file,"UPDATE owner_review_authority SET mode='d1',generation=1 WHERE id=1");
 if(['prepared','open','held'].includes(stage))assert.equal(sqlite(file,VERIFY+"UPDATE film_person_authority SET mode='prepared',generation=1 WHERE id=1").status,0);
 if(['open','held'].includes(stage))assert.equal(sqlite(file,"UPDATE film_person_authority SET mode='d1',generation=2 WHERE id=1").status,0);
 if(stage==='held')assert.equal(sqlite(file,"UPDATE film_person_authority SET cutover='held',generation=3 WHERE id=1").status,0);
 return templates[stage]=file;
}
let n=0;
function fresh(stage='open',options={}){
 const file=path.join(root,'w-'+(n++)+'.sqlite');
 fs.copyFileSync(template(stage),file);
 return {file,env:{DB:d1Standin(file,options)}};
}
const T='2026-11-11T10:00:00.000Z',T2='2026-11-11T11:00:00.000Z';
const code=expected=>error=>error.code===expected;
const dump=(file,tables,strip=false)=>JSON.stringify(tables.map(table=>[table,rows(file,'SELECT * FROM '+table+' ORDER BY 1,2').map(row=>{if(strip&&table==='film_dimension'&&row.provenance_json){const p=JSON.parse(row.provenance_json);delete p.titleSource;return {...row,provenance_json:Object.keys(p).length?JSON.stringify(p):null};}return row;})]));
const OWNED=['film','film_metadata','film_sync_state','watchlist_film','film_dimension','film_external_id'];
const dim=(dimension,extra={})=>({dimension,status:'resolved',source:'discovery',sourceVersion:'tmdb:603',provenance:{tmdbId:'603'},nextAction:'stop',attempts:0,updatedAt:T,...extra});
const META={schemaVersion:1,year:1999,runtime:136,synopsis:'A hacker learns the truth.',poster:'/p.jpg',url:'https://example.test/m',genres:['sci-fi','action'],peopleVersion:2,payload:{k:'v'},r2Key:'metadata/603.json',contentSha256:'a'.repeat(64),updatedAt:T};
const LOC=(extra={})=>({dimension:'localization',status:'provisional',source:'tmdb',sourceVersion:'tmdb:2026-11',provenance:{query:'title'},value:'Матрица',nextAction:'none',attempts:0,updatedAt:T,...extra});
const ID='film:tmdb:603';
async function seed(env,id=ID,extra={}){return mutateFilm(env,{id,expectedRevision:0,at:T,film:{contractVersion:1,originalTitle:extra.originalTitle,externalIds:[{scheme:'tmdb',value:id.split(':').pop(),trusted:true}],aliases:extra.aliases||[]},credits:extra.credits});}
const facts=(over={})=>({id:ID,expectedRevision:1,at:T,requestId:'req-1',film:{contractVersion:1,canonicalIdentity:'tmdb:603',originalTitle:'The Matrix',source:'tmdb'},dimensions:{identity:dim('identity'),metadata:dim('metadata',{status:'fresh',source:'tmdb',sourceVersion:null,provenance:null})},localization:{state:LOC()},metadata:META,sync:{metadataAt:T,synopsisFetchedAt:T,peopleNamesVersion:2,peopleLocalizedAt:T},watchlist:true,...over});

// 1. The marker gate: at r2, prepared, held and legacy the writer reaches the database only for the marker read, at open it writes.
if(section('1')){
 for(const [stage,expected] of [['r2','film_person_unavailable'],['prepared','film_person_unavailable'],['held','film_person_held'],['legacy','film_person_unavailable']]){
  const {file,env}=fresh(stage);
  await assert.rejects(writeFilmFacts(env,facts()),error=>error.code===expected,stage);
  assert.equal(env.DB.calls.batches,0,stage+': no batch');
  if(stage!=='legacy')assert.equal(rows(file,'SELECT COUNT(*) c FROM film')[0].c,0,stage+': no row');
 }
 const {env,file}=fresh('open');
 await seed(env);
 const done=await writeFilmFacts(env,facts());
 assert.deepEqual([done.written,done.revision],[true,2]);
 assert.equal(rows(file,"SELECT revision FROM canonical_revision WHERE kind='film' AND id=?".replace('?',"'"+ID+"'"))[0].revision,2);
}

// 2. One batch writes every film-side row, the effective localization in the same batch as the source write; a replay opens no batch.
if(section('2')){
 const {file,env}=fresh();
 await seed(env);
 const before=env.DB.calls.batches;
 const first=await writeFilmFacts(env,facts());
 assert.equal(env.DB.calls.batches,before+1,'one batch');
 assert.ok(first.changes.includes('film')||first.changes.includes('metadata'));
 const film=rows(file,'SELECT canonical_identity,original_title FROM film')[0];
 assert.deepEqual(film,{canonical_identity:'tmdb:603',original_title:'The Matrix'});
 assert.equal(rows(file,'SELECT COUNT(*) c FROM film_metadata')[0].c,1);
 assert.equal(rows(file,'SELECT COUNT(*) c FROM watchlist_film')[0].c,1);
 assert.equal(rows(file,'SELECT metadata_at FROM film_sync_state')[0].metadata_at,T);
 assert.deepEqual(rows(file,"SELECT dimension,status FROM film_dimension ORDER BY dimension"),[{dimension:'identity',status:'resolved'},{dimension:'localization',status:'provisional'},{dimension:'metadata',status:'fresh'}]);
 const replay=await writeFilmFacts(env,facts());
 assert.equal(replay.written,false);assert.equal(env.DB.calls.batches,before+1,'replay opens no batch');
 const stale=await writeFilmFacts(env,facts({expectedRevision:0}));
 assert.equal(stale.written,false,'a replay of an older caller is a content no-op too');
 assert.equal(rows(file,"SELECT revision FROM canonical_revision WHERE kind='film'")[0].revision,2);
 // a changed value with a stale revision is a conflict, not a blind write
 await assert.rejects(writeFilmFacts(env,facts({requestId:'req-2',metadata:{...META,runtime:140,updatedAt:T2},expectedRevision:1})),code('film_person_revision_conflict'));
 assert.equal(rows(file,'SELECT runtime FROM film_metadata')[0].runtime,136);
}

// 3. The generation fence: a marker that moves between the read and the batch rolls the whole write back.
if(section('3')){
 let file;
 const again=fresh('open');file=again.file;
 await seed(again.env);
 let armed=false;
 const env={DB:{...again.env.DB,batch:async list=>{if(armed)sqlite(file,"UPDATE film_person_authority SET cutover='held',generation=generation+1 WHERE id=1");return again.env.DB.batch(list);},prepare:again.env.DB.prepare}};
 armed=true;
 await assert.rejects(writeFilmFacts(env,facts()),code('film_person_fence'));
 assert.equal(rows(file,'SELECT COUNT(*) c FROM film_metadata')[0].c,0,'nothing written');
}

// 4. Unknown outcomes are settled by readback: applied-then-lost is content_present and the replay is a no-op; lost-before is not_applied and the replay applies.
if(section('4')){
 const {file,env}=fresh();
 await seed(env);
 const real=env.DB;
 const lost={DB:{prepare:real.prepare,calls:real.calls,batch:async list=>{await real.batch(list);throw new Error('network lost after commit');}}};
 const input=facts();
 await assert.rejects(writeFilmFacts(lost,input),code('film_person_unavailable'));
 const verdict=await readback(env,{fn:'writeFilmFacts',input});
 assert.equal(verdict.outcome,'content_present');assert.equal(verdict.moved,true);
 const batches=real.calls.batches;
 assert.equal((await writeFilmFacts(env,input)).written,false);assert.equal(real.calls.batches,batches);
 const second=fresh();await seed(second.env);
 const dropped={DB:{prepare:second.env.DB.prepare,batch:async()=>{throw new Error('network lost before send');}}};
 await assert.rejects(writeFilmFacts(dropped,input),code('film_person_unavailable'));
 const unsent=await readback(second.env,{fn:'writeFilmFacts',input});
 assert.equal(unsent.outcome,'not_applied');
 assert.equal((await writeFilmFacts(second.env,input)).written,true);
 assert.equal((await readback(second.env,{fn:'writeFilmFacts',input})).outcome,'content_present');
 void file;
}

// 5. The statement cap holds for the largest plan; the fenced commit refuses an oversized batch.
if(section('5')){
 const {env}=fresh();
 await seed(env);
 const sources=Array.from({length:FILM_FACTS_SOURCE_CAP},(_,i)=>({source:'s'+i,value:'v'+i,sourceVersion:'v1',provenance:{a:i},observedAt:T}));
 const snapshot=await readFilmSnapshot(env,ID);
 const plan=planFilmFacts(snapshot,facts({localization:{sources},dimensions:{identity:dim('identity'),metadata:dim('metadata')}}));
 assert.ok(plan.statements.length+4<=MUTATION_STATEMENT_CAP,'worst case '+(plan.statements.length+4));
 await assert.rejects(writeFilmFacts(env,facts({localization:{sources:[...sources,{source:'extra',value:'x',sourceVersion:'v',observedAt:T}]}})),code('film_person_invalid'));
 const gate={generation:2};
 await assert.rejects(fenced.commit(env,gate,Array.from({length:MUTATION_STATEMENT_CAP+1},()=>['SELECT 1',[]]),[]),code('film_person_bounded'));
}

// 6. Reviewed and owner values survive an automatic write; a blank never overwrites.
if(section('6')){
 const {file,env}=fresh();
 await seed(env);
 await writeFilmFacts(env,facts({localization:{state:LOC({status:'reviewed',source:'dictionary',value:'Матрица (словарь)',provenance:{authority:'dictionary'}})},dimensions:{identity:dim('identity',{status:'reviewed',source:'dictionary',provenance:{authority:'dictionary'}})}}));
 let revision=2;
 const autom=async(over)=>{const r=await writeFilmFacts(env,facts({requestId:'r'+revision,expectedRevision:revision,...over}));if(r.written)revision++;return r;};
 const r1=await autom({film:{contractVersion:1,originalTitle:'Matrix, The',source:'tmdb'},localization:{sources:[{source:'tmdb',value:'Матрица 2',sourceVersion:'v2',observedAt:T2}]},metadata:undefined,sync:undefined,watchlist:undefined,dimensions:undefined});
 assert.deepEqual(rows(file,'SELECT original_title FROM film')[0],{original_title:'The Matrix'},'a reviewed identity keeps its title');
 const r1b=await autom({dimensions:{identity:dim('identity')},film:{contractVersion:1},localization:undefined,metadata:undefined,sync:undefined,watchlist:undefined});
 assert.ok(r1b.skipped.some(item=>item.field==='dimension:identity'&&item.reason==='reviewed_kept'));
 assert.equal(rows(file,"SELECT status FROM film_dimension WHERE dimension='identity'")[0].status,'reviewed','an automatic lifecycle row does not replace a reviewed one');
 assert.ok(r1.skipped.some(item=>item.field==='originalTitle'&&item.reason==='reviewed_kept'));
 assert.ok(r1.skipped.some(item=>item.field==='localization'&&item.reason==='reviewed_kept'));
 assert.deepEqual(rows(file,"SELECT status,source,value FROM film_dimension WHERE dimension='localization'"),[{status:'reviewed',source:'dictionary',value:'Матрица (словарь)'}]);
 const r2=await autom({localization:{state:LOC({value:'Другое'})},metadata:undefined,sync:undefined,watchlist:undefined,dimensions:undefined});
 assert.equal(rows(file,"SELECT value FROM film_dimension WHERE dimension='localization'")[0].value,'Матрица (словарь)');
 assert.ok(r2.skipped.some(item=>item.field==='localization'));
 // an owner value is replaced only by the owner
 sqlite(file,"UPDATE film_dimension SET authority='owner',status='reviewed',value='Матрица (владелец)' WHERE dimension='localization'");
 await autom({localization:{state:LOC({status:'reviewed',source:'dictionary',value:'Словарь',provenance:{authority:'dictionary'}})},metadata:undefined,sync:undefined,watchlist:undefined,dimensions:undefined});
 assert.equal(rows(file,"SELECT value FROM film_dimension WHERE dimension='localization'")[0].value,'Матрица (владелец)');
 await autom({localization:{state:LOC({status:'reviewed',source:'owner',value:'Новое владельца',provenance:{authority:'owner'}})},metadata:undefined,sync:undefined,watchlist:undefined,dimensions:undefined});
 assert.equal(rows(file,"SELECT value FROM film_dimension WHERE dimension='localization'")[0].value,'Новое владельца');
 // blanks: title, localization, metadata fields and clocks never blank a stored value
 const before=dump(file,OWNED);
 const blanks=await autom({film:{contractVersion:1,canonicalIdentity:'  ',originalTitle:'',source:'tmdb'},localization:{state:LOC({status:'missing',value:null,source:null,provenance:null})},dimensions:undefined,metadata:{updatedAt:T2,year:null,runtime:'',synopsis:' ',poster:null,url:undefined,genres:[],payload:{}},sync:{metadataAt:null,synopsisFetchedAt:'',peopleNamesVersion:null},watchlist:undefined,updatedAt:T});
 assert.equal(blanks.written,false,'blanks change nothing');
 assert.equal(dump(file,OWNED),before);
 assert.ok(blanks.skipped.some(item=>item.field==='originalTitle'&&item.reason==='blank'));
 assert.ok(blanks.skipped.some(item=>item.field==='localization'&&item.reason==='blank'));
}

// 7. Identity overwrite rules: trusted-source precedence, a trusted tmdb id for canonical_identity, evidence for a change.
if(section('7')){
 const {file,env}=fresh();
 await seed(env,ID,{originalTitle:'Seed'});
 let revision=1;
 const write=async(film,over={})=>{const r=await writeFilmFacts(env,{id:ID,expectedRevision:revision,at:T,requestId:'q'+revision,film:{contractVersion:1,...film},dimensions:{identity:dim('identity')},...over});if(r.written)revision++;return r;};
 const title=()=>rows(file,'SELECT original_title t,canonical_identity c FROM film')[0];
 assert.equal((await write({originalTitle:'Seed',source:'discovery'})).written,true,'the identity row of the lowest source is written');
 assert.equal((await write({originalTitle:'From Epg',source:'epg'})).written,true,'a higher source overwrites');
 assert.equal(title().t,'From Epg');
 const lower=await write({originalTitle:'From Discovery',source:'discovery'});
 assert.equal(title().t,'From Epg');assert.ok(lower.skipped.some(item=>item.reason==='untrusted_source'||item.reason==='lower_precedence'));
 // the stored identity row says epg: a discovery write is lower, and it does not lower the recorded source either
 const lower2=await write({originalTitle:'Lower',source:'discovery'});
 assert.ok(lower2.skipped.some(item=>item.field==='originalTitle'&&item.reason==='lower_precedence'),JSON.stringify(lower2));
 const prov=()=>JSON.parse(rows(file,"SELECT provenance_json p FROM film_dimension WHERE dimension='identity'")[0].p);
 assert.equal(prov().titleSource.source,'epg','the recorded title source is not lowered');
 assert.equal(rows(file,"SELECT source FROM film_dimension WHERE dimension='identity'")[0].source,'discovery','identity.source is not overloaded');
 assert.equal(prov().tmdbId,'603','existing provenance keys survive');
 assert.equal((await write({originalTitle:'From Tmdb',source:'tmdb'})).written,true);
 assert.equal(title().t,'From Tmdb');
 const unknown=await write({originalTitle:'From Nowhere',source:'mystery'});
 assert.ok(unknown.skipped.some(item=>item.reason==='untrusted_source'));assert.equal(title().t,'From Tmdb');
 // canonical_identity: needs the trusted tmdb id, fills when empty, a change needs evidence
 const wrong=await write({canonicalIdentity:'tmdb:1',source:'tmdb'});
 assert.ok(wrong.skipped.some(item=>item.field==='canonicalIdentity'&&item.reason==='needs_trusted_tmdb_id'));assert.equal(title().c,null);
 assert.equal((await write({canonicalIdentity:'tmdb:603',source:'tmdb'})).written,true);assert.equal(title().c,'tmdb:603');
 sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('"+ID+"','tmdb','604',0,0);UPDATE film_external_id SET trusted=0 WHERE value='603';UPDATE film_external_id SET trusted=1 WHERE value='604'");
 await assert.rejects(write({canonicalIdentity:'tmdb:604',source:'tmdb'}),code('film_person_identity_conflict'));
 assert.equal(title().c,'tmdb:603');
 assert.equal((await write({canonicalIdentity:'tmdb:604',source:'tmdb'},{evidence:{verified:true}})).written,true);assert.equal(title().c,'tmdb:604');
 // a reviewed identity row blocks the title and the identity; only the owner replaces it
 sqlite(file,"UPDATE film_dimension SET status='reviewed',authority='owner' WHERE dimension='identity'");
 const kept=await write({originalTitle:'Auto',source:'tmdb'});
 assert.ok(kept.skipped.some(item=>item.reason==='owner_kept'));assert.equal(title().t,'From Tmdb');
 sqlite(file,"INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('"+ID+"','tmdb','605',1,0)");
 const keptId=await write({canonicalIdentity:'tmdb:605',source:'tmdb'},{evidence:{verified:true}});
 assert.ok(keptId.skipped.some(item=>item.field==='canonicalIdentity'&&item.reason==='owner_kept'));assert.equal(title().c,'tmdb:604');
 assert.equal((await write({originalTitle:'By Owner',source:'owner',authority:'owner'})).written,true);assert.equal(title().t,'By Owner');
 // a redirect is refused
 await seed(env,'film:tmdb:700');
 sqlite(file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ('film:tmdb:700','"+ID+"','t')");
 await assert.rejects(writeFilmFacts(env,{id:'film:tmdb:700',expectedRevision:1,at:T,requestId:'x',film:{contractVersion:1}}),code('film_person_redirect'));
}

// 7b. Title ranking: every adjacent pair, equal rank, the owner over everything, unknown sources, and the provenance shape.
if(section('7b')){
 assert.deepEqual([...TITLE_SOURCE_ORDER],['owner','dictionary','tmdb','letterboxd','watchlist','epg','discovery']);
 for(let i=0;i<TITLE_SOURCE_ORDER.length-1;i++){
  const hi=TITLE_SOURCE_ORDER[i],lo=TITLE_SOURCE_ORDER[i+1];
  const {file,env}=fresh();
  await seed(env);
  let revision=1;
  const w=async(source,value)=>{const r=await writeFilmFacts(env,{id:ID,expectedRevision:revision,at:T,requestId:'p'+revision,film:{contractVersion:1,originalTitle:value,source,authority:source==='owner'?'owner':undefined},dimensions:{identity:dim('identity',{provenance:{tmdbId:'603',keep:'me'}})}});if(r.written)revision++;return r;};
  const state=()=>({t:rows(file,'SELECT original_title t FROM film')[0].t,p:JSON.parse(rows(file,"SELECT provenance_json p FROM film_dimension WHERE dimension='identity'")[0].p)});
  await w(lo,'lo');assert.equal(state().p.titleSource.source,lo);
  assert.equal((await w(hi,'hi')).written,true,hi+' over '+lo);assert.equal(state().t,'hi');assert.equal(state().p.titleSource.source,hi);
  const refused=await w(lo,'lo2');assert.equal(state().t,'hi',lo+' under '+hi);assert.ok(refused.skipped.some(item=>item.reason==='lower_precedence'));
  assert.equal(state().p.titleSource.source,hi,'a refused title leaves its provenance');
  assert.equal((await w(hi,'hi2')).written,true,'equal rank overwrites');assert.equal(state().t,'hi2');
  assert.deepEqual([state().p.tmdbId,state().p.keep],['603','me'],'other provenance keys survive');
  const ts=state().p.titleSource;
  assert.equal(ts.source,hi);
  if(hi==='tmdb')assert.deepEqual(Object.keys(ts).sort(),['at','source'],'tmdb without titleProof stays legacy rank-only');
  else{assert.equal(ts.field,'original_title');assert.equal(ts.value,'hi2');}
 }
 // AIR-933: value-bound TMDB attestation (same-rank upgrade once; identical replay idempotent; title change drops obsolete proof)
 {
  const {file,env}=fresh();
  await seed(env);
  let revision=1;
  const write=async(film)=>{const r=await writeFilmFacts(env,{id:ID,expectedRevision:revision,at:T,requestId:'vb'+revision,film:{contractVersion:1,...film}});if(r.written)revision++;return r;};
  const carrier=()=>JSON.parse(rows(file,"SELECT provenance_json p FROM film_dimension WHERE dimension='identity'")[0].p).titleSource;
  await write({originalTitle:'The Matrix',source:'tmdb'});
  assert.deepEqual(Object.keys(carrier()).sort(),['at','source'],'legacy tmdb rank without titleProof');
  const proof={field:'original_title',value:'The Matrix',anchor:{scheme:'tmdb',value:'603'}};
  assert.equal((await write({originalTitle:'The Matrix',source:'tmdb',titleProof:proof})).written,true,'same-rank same-value attests once');
  assert.deepEqual(carrier(),{source:'tmdb',at:T,field:'original_title',value:'The Matrix',anchor:{scheme:'tmdb',value:'603'}});
  assert.equal((await write({originalTitle:'The Matrix',source:'tmdb',titleProof:proof})).written,false,'identical attestation is idempotent');
  assert.equal((await write({originalTitle:'The Matrix Reloaded',source:'tmdb',titleProof:{...proof,value:'The Matrix Reloaded'}})).written,true);
  assert.equal(carrier().value,'The Matrix Reloaded','a title change replaces the whole carrier');
  assert.equal((await write({originalTitle:'The Matrix Reloaded',source:'tmdb'})).written,false,'legacy tmdb does not downgrade an attested carrier');
  assert.equal(carrier().field,'original_title');
  assert.equal((await write({originalTitle:'Wrong',source:'tmdb',titleProof:{field:'original_title',value:'Wrong',anchor:{scheme:'tmdb',value:'999'}}})).written,true);
  assert.deepEqual(Object.keys(carrier()).sort(),['at','source'],'untrusted anchor falls back to legacy rank-only');
 }
 // AIR-933 P1.1a: same-value owner/dictionary refusals are named skips (never a silent no-op)
 {
  const {file,env}=fresh();
  await seed(env);
  let revision=1;
  const write=async(film,extra={})=>{const r=await writeFilmFacts(env,{id:ID,expectedRevision:revision,at:T,requestId:'eq'+revision,film:{contractVersion:1,...film},...extra});if(r.written)revision++;return r;};
  await write({originalTitle:'The Matrix',source:'owner',authority:'owner'},{dimensions:{identity:dim('identity',{status:'reviewed',source:'owner',provenance:{authority:'owner'}})}});
  const ownerSkip=await write({originalTitle:'The Matrix',source:'tmdb',titleProof:{field:'original_title',value:'The Matrix',anchor:{scheme:'tmdb',value:'603'}}});
  assert.equal(ownerSkip.written,false);
  assert.ok(ownerSkip.skipped.some(item=>item.field==='originalTitle'&&item.reason==='owner_kept'),'equal-value owner is owner_kept, not silent: '+JSON.stringify(ownerSkip.skipped));
  assert.equal(JSON.parse(rows(file,"SELECT provenance_json p FROM film_dimension WHERE dimension='identity'")[0].p).titleSource.source,'owner');
 }
 {
  const {file,env}=fresh();
  await seed(env);
  let revision=1;
  const write=async(film,extra={})=>{const r=await writeFilmFacts(env,{id:ID,expectedRevision:revision,at:T,requestId:'eqd'+revision,film:{contractVersion:1,...film},...extra});if(r.written)revision++;return r;};
  await write({originalTitle:'The Matrix',source:'dictionary'},{dimensions:{identity:dim('identity',{status:'reviewed',source:'dictionary',provenance:{authority:'dictionary'}})}});
  const dictSkip=await write({originalTitle:'The Matrix',source:'tmdb',titleProof:{field:'original_title',value:'The Matrix',anchor:{scheme:'tmdb',value:'603'}}});
  assert.equal(dictSkip.written,false);
  assert.ok(dictSkip.skipped.some(item=>item.field==='originalTitle'&&item.reason==='reviewed_kept'),'equal-value reviewed dictionary is reviewed_kept, not silent: '+JSON.stringify(dictSkip.skipped));
  assert.equal(JSON.parse(rows(file,"SELECT provenance_json p FROM film_dimension WHERE dimension='identity'")[0].p).titleSource.source,'dictionary');
 }
 // AIR-933 P1.1b: strong reviewed/owner identity with NO high-ranked carrier still refuses equal-value TMDB adoption/attest (blank-fill policy stays separate)
 {
  const {file,env}=fresh();
  await seed(env);
  let revision=1;
  const write=async(film,extra={})=>{const r=await writeFilmFacts(env,{id:ID,expectedRevision:revision,at:T,requestId:'eqs'+revision,film:{contractVersion:1,...film},...extra});if(r.written)revision++;return r;};
  // discovery fills the title, then identity is promoted to reviewed with carrier wiped — TMDB must not invent provenance
  await write({originalTitle:'The Matrix',source:'discovery'});
  assert.equal(sqlite(file,`UPDATE film_dimension SET status='reviewed',authority='dictionary',source='dictionary',provenance_json='${JSON.stringify({keep:'me'})}' WHERE film_id='${ID}' AND dimension='identity'`).status,0);
  assert.equal(JSON.parse(rows(file,"SELECT provenance_json p FROM film_dimension WHERE dimension='identity'")[0].p).titleSource,undefined);
  const noCarrier=await write({originalTitle:'The Matrix',source:'tmdb',titleProof:{field:'original_title',value:'The Matrix',anchor:{scheme:'tmdb',value:'603'}}});
  assert.equal(noCarrier.written,false);
  assert.ok(noCarrier.skipped.some(item=>item.field==='originalTitle'&&item.reason==='reviewed_kept'),'strong without high carrier refuses same-value attest: '+JSON.stringify(noCarrier.skipped));
  assert.equal(JSON.parse(rows(file,"SELECT provenance_json p FROM film_dimension WHERE dimension='identity'")[0].p).titleSource,undefined,'carrier stays absent');
 }
 {
  const {file,env}=fresh();
  await seed(env);
  let revision=1;
  const write=async(film,extra={})=>{const r=await writeFilmFacts(env,{id:ID,expectedRevision:revision,at:T,requestId:'eqo'+revision,film:{contractVersion:1,...film},...extra});if(r.written)revision++;return r;};
  // owner identity with only a lower-ranked discovery carrier — same-value TMDB must not upgrade provenance
  await write({originalTitle:'The Matrix',source:'discovery'});
  assert.equal(JSON.parse(rows(file,"SELECT provenance_json p FROM film_dimension WHERE dimension='identity'")[0].p).titleSource.source,'discovery');
  assert.equal(sqlite(file,`UPDATE film_dimension SET status='reviewed',authority='owner',source='owner' WHERE film_id='${ID}' AND dimension='identity'`).status,0);
  const lowCarrier=await write({originalTitle:'The Matrix',source:'tmdb',titleProof:{field:'original_title',value:'The Matrix',anchor:{scheme:'tmdb',value:'603'}}});
  assert.equal(lowCarrier.written,false);
  assert.ok(lowCarrier.skipped.some(item=>item.field==='originalTitle'&&item.reason==='owner_kept'),'owner with low carrier refuses same-value TMDB upgrade: '+JSON.stringify(lowCarrier.skipped));
  assert.equal(JSON.parse(rows(file,"SELECT provenance_json p FROM film_dimension WHERE dimension='identity'")[0].p).titleSource.source,'discovery');
 }
 // higher-ranked titleSource without strong identity is still a named lower_precedence skip on equal value
 {
  const {file,env}=fresh();
  await seed(env);
  let revision=1;
  const write=async(film)=>{const r=await writeFilmFacts(env,{id:ID,expectedRevision:revision,at:T,requestId:'eql'+revision,film:{contractVersion:1,...film}});if(r.written)revision++;return r;};
  await write({originalTitle:'The Matrix',source:'dictionary'});
  const lower=await write({originalTitle:'The Matrix',source:'tmdb',titleProof:{field:'original_title',value:'The Matrix',anchor:{scheme:'tmdb',value:'603'}}});
  assert.equal(lower.written,false);
  assert.ok(lower.skipped.some(item=>item.field==='originalTitle'&&item.reason==='lower_precedence'),'equal-value lower rank is lower_precedence, not silent');
  assert.equal(JSON.parse(rows(file,"SELECT provenance_json p FROM film_dimension WHERE dimension='identity'")[0].p).titleSource.source,'dictionary');
 }
 const {file,env}=fresh();
 await seed(env);
 let revision=1;
 const w=async(film,extra={})=>{const r=await writeFilmFacts(env,{id:ID,expectedRevision:revision,at:T,requestId:'u'+revision,film:{contractVersion:1,...film},...extra});if(r.written)revision++;return r;};
 const t=()=>rows(file,'SELECT original_title t FROM film')[0].t;
 await w({originalTitle:'Fill',source:'mystery'},{dimensions:{identity:dim('identity')}});
 assert.equal(t(),'Fill','an unknown source may fill an empty field');
 assert.equal(JSON.parse(rows(file,"SELECT provenance_json p FROM film_dimension WHERE dimension='identity'")[0].p).titleSource,undefined,'but records no ranked source');
 assert.equal((await w({originalTitle:'Ranked',source:'discovery'})).written,true,'any trusted source replaces an unranked title');
 assert.ok((await w({originalTitle:'Nope',source:'mystery'})).skipped.some(item=>item.reason==='untrusted_source'));
 assert.ok((await w({originalTitle:'Nope',source:null})).skipped.some(item=>item.reason==='untrusted_source'));
 await w({originalTitle:'Owner',source:'owner',authority:'owner'});
 assert.equal(t(),'Owner','the owner wins over every source');
 assert.ok((await w({originalTitle:'Impostor',source:'owner'})).skipped.some(item=>item.reason==='untrusted_source'),'a bare owner name without owner authority is not the owner');
 for(const source of TITLE_SOURCE_ORDER.slice(1))await w({originalTitle:'X'+source,source});
 assert.equal(t(),'Owner','nothing below the owner replaces it');
 // the same title from a higher source upgrades only the provenance; a blank title changes nothing
 const other=fresh();await seed(other.env);
 let rev2=1;
 const w2=async(film,extra={})=>{const r=await writeFilmFacts(other.env,{id:ID,expectedRevision:rev2,at:T,requestId:'v'+rev2,film:{contractVersion:1,...film},dimensions:{identity:dim('identity')},...extra});if(r.written)rev2++;return r;};
 await w2({originalTitle:'Same',source:'discovery'});
 const up=await w2({originalTitle:'Same',source:'tmdb'});
 assert.equal(up.written,true);assert.equal(JSON.parse(rows(other.file,"SELECT provenance_json p FROM film_dimension WHERE dimension='identity'")[0].p).titleSource.source,'tmdb');
 assert.equal((await w2({originalTitle:'Same',source:'epg'})).written,false,'a lower source on the same title changes nothing');
 assert.equal((await w({originalTitle:'  ',source:'owner',authority:'owner'})).written,false);
}

// 8. Effective localization: the sources and the effective row move in one batch, the best source wins, catalog-d1's title SQL stays valid.
if(section('8')){
 const {file,env}=fresh();
 await seed(env,ID,{originalTitle:'The Matrix'});
 const batches=env.DB.calls.batches;
 const r=await writeFilmFacts(env,{id:ID,expectedRevision:1,at:T,requestId:'loc-1',film:{contractVersion:1},localization:{sources:[{source:'wikidata',value:'Матрица (WD)',sourceVersion:'wd:1',observedAt:T},{source:'tmdb',value:'Матрица (TMDB)',sourceVersion:'tmdb:1',observedAt:T}]}});
 assert.equal(env.DB.calls.batches,batches+1,'sources and effective row share one batch');
 assert.deepEqual(r.changes.filter(item=>item!=='film').sort(),['dimension:localization','source:tmdb','source:wikidata']);
 assert.equal(rows(file,"SELECT COUNT(*) c FROM film_localization_source")[0].c,2);
 assert.deepEqual(rows(file,"SELECT status,source,value FROM film_dimension WHERE dimension='localization'"),[{status:'provisional',source:'tmdb',value:'Матрица (TMDB)'}]);
 assert.equal(rows(file,"SELECT coalesce((select value from film_dimension d where d.film_id=f.id and d.dimension='localization' and d.status in ('reviewed','provisional')),f.original_title) t FROM film f")[0].t,'Матрица (TMDB)');
 // a replay and an older observation are no-ops
 assert.equal((await writeFilmFacts(env,{id:ID,expectedRevision:2,at:T,requestId:'loc-1',film:{contractVersion:1},localization:{sources:[{source:'tmdb',value:'Матрица (TMDB)',sourceVersion:'tmdb:1',observedAt:T}]}})).written,false);
 const old=await writeFilmFacts(env,{id:ID,expectedRevision:2,at:T2,requestId:'loc-2',film:{contractVersion:1},localization:{sources:[{source:'tmdb',value:'Старое',sourceVersion:'tmdb:0',observedAt:'2026-01-01T00:00:00.000Z'}]}});
 assert.equal(old.written,false);assert.ok(old.skipped.some(item=>item.reason==='stale'));
 // a reserved source and an inconsistent provenance never reach the table
 for(const bad of [{source:'owner'},{source:'dictionary'},{source:'tmdb',provenance:{authority:'owner'}},{source:'tmdb',value:' '}])await assert.rejects(writeFilmFacts(env,{id:ID,expectedRevision:2,at:T2,requestId:'bad',film:{contractVersion:1},localization:{sources:[{value:'x',sourceVersion:'v',observedAt:T2,...bad}]}}),code('film_person_invalid'));
 assert.equal(rows(file,"SELECT COUNT(*) c FROM film_localization_source")[0].c,2);
}

// 9. Metadata merge, clear, sync set and release, membership set and clear; identity, credits, aliases and ids are untouched.
if(section('9')){
 const {file,env}=fresh();
 await mutatePerson(env,{id:'person:director/1',expectedRevision:0,at:T,person:{roleId:'director/1',contractVersion:1}});
 await seed(env,ID,{aliases:[{kind:'title',value:'Matrix'}],credits:{upsert:[{personId:'person:director/1',role:'director'}]}});
 let revision=1;
 const w=async(over)=>{const r=await writeFilmFacts(env,{id:ID,expectedRevision:revision,at:T,requestId:'m'+revision,film:{contractVersion:1},...over});if(r.written)revision++;return r;};
 const untouched=()=>dump(file,['film_alias','film_person_credit','film_external_id','person','person_alias']);
 const base=untouched(),film0=rows(file,'SELECT canonical_identity,original_title FROM film')[0];
 await w({metadata:META,sync:{metadataAt:T,synopsisFetchedAt:T,peopleNamesVersion:2,peopleLocalizedAt:T},watchlist:true});
 assert.equal(untouched(),base,'a metadata write touches no id, alias or credit');
 assert.deepEqual(rows(file,'SELECT canonical_identity,original_title FROM film')[0],film0);
 await w({metadata:{updatedAt:T2,runtime:140,synopsis:null,genres:[]}});
 assert.deepEqual(rows(file,'SELECT runtime,synopsis,genres_json,year FROM film_metadata')[0],{runtime:140,synopsis:META.synopsis,genres_json:JSON.stringify(META.genres),year:1999},'a merge keeps what the call leaves blank');
 await w({sync:{metadataAt:T2}});
 assert.deepEqual(rows(file,'SELECT metadata_at,synopsis_fetched_at,people_names_version FROM film_sync_state')[0],{metadata_at:T2,synopsis_fetched_at:T,people_names_version:2});
 // null and missing leave the stored clock; clearing one is explicit
 await w({sync:{metadataAt:T2,synopsisFetchedAt:T,peopleNamesVersion:2,peopleLocalizedAt:T}});
 const idle=await w({sync:{metadataAt:null,synopsisFetchedAt:undefined,peopleNamesVersion:null,peopleLocalizedAt:''}});
 assert.equal(idle.written,false,'null, missing and blank clocks change nothing');
 assert.deepEqual(rows(file,'SELECT metadata_at,synopsis_fetched_at,people_names_version,people_localized_at FROM film_sync_state')[0],{metadata_at:T2,synopsis_fetched_at:T,people_names_version:2,people_localized_at:T});
 await w({sync:{clear:['synopsisFetchedAt','peopleNamesVersion']}});
 assert.deepEqual(rows(file,'SELECT metadata_at,synopsis_fetched_at,people_names_version,people_localized_at FROM film_sync_state')[0],{metadata_at:T2,synopsis_fetched_at:null,people_names_version:null,people_localized_at:T},'a named clock is cleared, the others stay');
 await assert.rejects(w({sync:{metadataAt:T,clear:['metadataAt']}}),code('film_person_invalid'));
 await assert.rejects(w({sync:{clear:['nope']}}),code('film_person_invalid'));
 await w({sync:null});assert.equal(rows(file,'SELECT COUNT(*) c FROM film_sync_state')[0].c,0);
 await w({metadata:null});assert.equal(rows(file,'SELECT COUNT(*) c FROM film_metadata')[0].c,0);
 assert.equal(rows(file,'SELECT COUNT(*) c FROM watchlist_film')[0].c,1);
 await w({watchlist:false});assert.equal(rows(file,'SELECT COUNT(*) c FROM watchlist_film')[0].c,0);
 assert.equal((await w({watchlist:false,metadata:null,sync:null})).written,false,'clearing what is absent is a no-op');
 assert.equal(untouched(),base);
 await assert.rejects(w({watchlist:'yes'}),code('film_person_invalid'));
 await assert.rejects(w({dimensions:{identity:{...dim('identity'),dimension:'fingerprint'}}}),code('film_person_invalid'));
}

// 10. The accepted stage-2 difference (ADR 0218/AIR-661, exception projector_import_stage2_dimensions): modulo that named exception and the identity
// provenance titleSource (stripped by the dump), the canonical writers produce exactly the rows the retired projector repository produced. The literal
// snapshots below are that projector oracle's rows, captured before its deletion; the clear path is pinned the same way.
if(section('10')){
 const discovery=['discovered_at_ms','discovery_source','discovery_generation','discovery_programme_run_id','discovery_proof_digest','personal_updated_at'];
 const stage2=text=>JSON.stringify(JSON.parse(text).map(([table,list])=>[table,table==='film'?list.map(item=>{const copy={...item};for(const name of discovery)delete copy[name];return copy;}):table==='film_dimension'?list.filter(item=>item.dimension!=='metadata').map(item=>item.dimension==='identity'?{...item,next_action:null,last_error:null,failure_reason:null,retry_at:null,attempts:0}:item):list]));
 const {env,file}=fresh('open');
 await seed(env);
 await writeFilmFacts(env,facts());
 assert.deepEqual(JSON.parse(stage2(dump(file,OWNED,true))),[["film", [{"id": "film:tmdb:603", "contract_version": 1, "canonical_identity": "tmdb:603", "original_title": "The Matrix", "updated_at": "2026-11-11T10:00:00.000Z"}]], ["film_metadata", [{"film_id": "film:tmdb:603", "schema_version": 1, "year": 1999, "runtime": 136, "synopsis": "A hacker learns the truth.", "poster": "/p.jpg", "url": "https://example.test/m", "genres_json": "[\"sci-fi\",\"action\"]", "people_version": 2, "payload_json": "{\"k\":\"v\"}", "r2_key": "metadata/603.json", "content_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "updated_at": "2026-11-11T10:00:00.000Z"}]], ["film_sync_state", [{"film_id": "film:tmdb:603", "metadata_at": "2026-11-11T10:00:00.000Z", "synopsis_fetched_at": "2026-11-11T10:00:00.000Z", "people_names_version": 2, "people_localized_at": "2026-11-11T10:00:00.000Z"}]], ["watchlist_film", [{"film_id": "film:tmdb:603", "updated_at": "2026-11-11T10:00:00.000Z"}]], ["film_dimension", [{"film_id": "film:tmdb:603", "dimension": "identity", "status": "resolved", "source": "discovery", "source_version": "tmdb:603", "provenance_json": "{\"tmdbId\":\"603\"}", "value": null, "authority": null, "last_error": null, "failure_reason": null, "retry_at": null, "attempts": 0, "next_action": null, "updated_at": "2026-11-11T10:00:00.000Z"}, {"film_id": "film:tmdb:603", "dimension": "localization", "status": "provisional", "source": "tmdb", "source_version": "tmdb:2026-11", "provenance_json": "{\"query\":\"title\"}", "value": "Матрица", "authority": null, "last_error": null, "failure_reason": null, "retry_at": null, "attempts": 0, "next_action": "none", "updated_at": "2026-11-11T10:00:00.000Z"}]], ["film_external_id", [{"film_id": "film:tmdb:603", "scheme": "tmdb", "value": "603", "trusted": 1, "conflicting": 0, "provenance_json": null}]]],'identical rows for identical inputs, apart from the named exceptions identity_provenance_title_source and projector_import_stage2_dimensions');
 assert.deepEqual(rows(file,'SELECT discovered_at_ms,discovery_source,discovery_generation,discovery_programme_run_id,discovery_proof_digest FROM film')[0],{discovered_at_ms:null,discovery_source:null,discovery_generation:null,discovery_programme_run_id:null,discovery_proof_digest:null},'the film-facts writer leaves the discovery-order columns null');
 assert.ok(JSON.parse(rows(file,"SELECT provenance_json p FROM film_dimension WHERE dimension='identity'")[0].p).titleSource,'the named exception is visible: the canonical identity provenance carries titleSource');
 assert.deepEqual(P6_DIFFERENTIAL_EXCEPTIONS.filter(item=>item.status==='accepted').map(item=>item.id).sort(),['blank_never_overwrites','identity_provenance_title_source','redirected_film_refused','reviewed_owner_rows_protected','sync_null_clock_keeps_stored']);
 await writeFilmFacts(env,{...facts({requestId:'clear',expectedRevision:2}),metadata:null,sync:null,watchlist:false});
 assert.deepEqual(JSON.parse(stage2(dump(file,OWNED,true))),[["film", [{"id": "film:tmdb:603", "contract_version": 1, "canonical_identity": "tmdb:603", "original_title": "The Matrix", "updated_at": "2026-11-11T10:00:00.000Z"}]], ["film_metadata", []], ["film_sync_state", []], ["watchlist_film", []], ["film_dimension", [{"film_id": "film:tmdb:603", "dimension": "identity", "status": "resolved", "source": "discovery", "source_version": "tmdb:603", "provenance_json": "{\"tmdbId\":\"603\"}", "value": null, "authority": null, "last_error": null, "failure_reason": null, "retry_at": null, "attempts": 0, "next_action": null, "updated_at": "2026-11-11T10:00:00.000Z"}, {"film_id": "film:tmdb:603", "dimension": "localization", "status": "provisional", "source": "tmdb", "source_version": "tmdb:2026-11", "provenance_json": "{\"query\":\"title\"}", "value": "Матрица", "authority": null, "last_error": null, "failure_reason": null, "retry_at": null, "attempts": 0, "next_action": "none", "updated_at": "2026-11-11T10:00:00.000Z"}]], ["film_external_id", [{"film_id": "film:tmdb:603", "scheme": "tmdb", "value": "603", "trusted": 1, "conflicting": 0, "provenance_json": null}]]],'identical rows after the clear (stage-2 exception as above)');
}

// 11. Producers: the planner, dispatch and readback registration; the route stays dormant below open; the module is imported only by the producers module.
if(section('11')){
 const plan=planFilmWrite({...facts(),revisions:{[ID]:1},epgGeneration:'g1'});
 assert.equal(plan.producer,'film_facts');assert.equal(plan.calls[0].fn,'writeFilmFacts');assert.equal(plan.calls[0].input.expectedRevision,1);assert.equal(plan.epgGeneration,'g1');
 assert.equal(planFilmWrite({id:'x'}).skipped[0].reason,'invalid_input');
 assert.equal(planFilmWrite({...facts(),requestId:''}).skipped[0].reason,'invalid_input');
 for(const stage of ['r2','prepared']){
  const {env,file}=fresh(stage);
  await assert.rejects(()=>dispatch(env,plan),error=>error.code==='film_person_unavailable',stage);
  assert.equal(env.DB.calls.batches,0);assert.equal(rows(file,'SELECT COUNT(*) c FROM film')[0].c,0);
  await assert.rejects(()=>writerRoute(env),error=>error.code==='film_person_unavailable',stage);
 }
 const {env,file}=fresh('open');
 await seed(env);
 const revisions=await readRevisions(env,[ID]);
 const out=await dispatch(env,planFilmWrite({...facts(),revisions}));
 assert.equal(out.executed,true);assert.equal(out.complete,true);assert.equal(out.results[0].status,'applied');
 assert.equal((await readback(env,{fn:'writeFilmFacts',input:plan.calls[0].input})).outcome,'content_present');
 const lost=await dispatch(env,planFilmWrite({...facts({requestId:'r9',metadata:{...META,runtime:99,updatedAt:T2}}),revisions}));
 assert.equal(lost.results[0].status,'conflict');
 assert.ok(GAPS.some(item=>/film_metadata/.test(item)),'GAPS are not removed by this change');
}

// 12. filmFactsOf must not invent lifecycle rows: a stored resolved non-owner dimension survives a replay from clocks-only facts (updatedAt without metadataAt).
if(section('12')){
 const {file,env}=fresh();
 await seed(env);
 const first=await writeFilmFacts(env,facts({dimensions:{identity:dim('identity',{status:'resolved',source:'tmdb',sourceVersion:'tmdb:603',provenance:{authority:'automatic',tmdbId:'603'}}),metadata:dim('metadata',{status:'resolved',source:'letterboxd',sourceVersion:'lb:1',provenance:{authority:'automatic'}})}}));
 assert.equal(first.written,true);
 const stored=()=>rows(file,"SELECT dimension,status,source,source_version,value,attempts FROM film_dimension WHERE dimension IN ('identity','metadata') ORDER BY dimension");
 const before=stored();
 assert.equal(before.find(row=>row.dimension==='identity').status,'resolved');
 const planned=filmFactsOf({id:'tmdb:603',canonicalIdentity:'tmdb:603',original:'The Matrix',updatedAt:T2,title:'The Matrix'},true);
 assert.equal(planned.dimensions,undefined);
 assert.equal(planned.metadata,undefined);
 const replay=await writeFilmFacts(env,{id:ID,expectedRevision:2,at:T2,requestId:'clock-only',film:planned.film,watchlist:planned.watchlist,...(planned.metadata?{metadata:planned.metadata}:{}),...(planned.dimensions?{dimensions:planned.dimensions}:{}),...(planned.sync?{sync:planned.sync}:{})});
 assert.equal(replay.written,false,'clocks-only facts open no lifecycle write');
 assert.deepEqual(stored(),before);
 const sealed={
  identity:{dimension:'identity',status:'resolved',source:'tmdb',sourceVersion:'tmdb:603',provenance:{authority:'automatic',tmdbId:'603'},value:null,updatedAt:T,attempts:1,nextAction:'none',lastError:null,failureReason:null,retryAt:null},
  metadata:{dimension:'metadata',status:'failed',source:'letterboxd',sourceVersion:'lb:1',provenance:{authority:'automatic'},value:null,updatedAt:T,attempts:3,nextAction:'retry',lastError:'timeout',failureReason:'letterboxd_unavailable',retryAt:T2},
 };
 const {file:file2,env:env2}=fresh();
 await seed(env2);
 const failed=await writeFilmFacts(env2,facts({requestId:'failed-dim',dimensions:sealed}));
 assert.equal(failed.written,true);
 const errorRow=()=>rows(file2,"SELECT status,last_error,failure_reason,retry_at,attempts,next_action FROM film_dimension WHERE dimension='metadata'")[0];
 const beforeError=errorRow();
 assert.deepEqual(beforeError,{status:'failed',last_error:'timeout',failure_reason:'letterboxd_unavailable',retry_at:T2,attempts:3,next_action:'retry'});
 const replayFailed=filmFactsOf({id:'tmdb:603',canonicalIdentity:'tmdb:603',original:'The Matrix',metadataAt:T,dimensions:sealed},true);
 assert.equal(replayFailed.dimensions.metadata.lastError,'timeout');
 assert.equal(replayFailed.dimensions.metadata.retryAt,T2);
 const again=await writeFilmFacts(env2,{id:ID,expectedRevision:2,at:T2,requestId:'replay-failed',film:replayFailed.film,watchlist:replayFailed.watchlist,metadata:replayFailed.metadata,dimensions:replayFailed.dimensions,sync:replayFailed.sync});
 assert.equal(errorRow().last_error,'timeout');
 assert.equal(errorRow().retry_at,T2);
 assert.deepEqual(errorRow(),beforeError);
 void again;
 const importers=[];
 const walk=dir=>{for(const entry of fs.readdirSync(dir,{withFileTypes:true})){const full=path.join(dir,entry.name);if(entry.isDirectory())walk(full);else if(/\.(js|mjs)$/.test(entry.name)&&fs.readFileSync(full,'utf8').includes('canonical-film-writers'))importers.push(full.replace(/\\/g,'/'));}};
 walk('src');
 assert.deepEqual(importers.sort(),['src/canonical-metadata-sync-producer.js','src/canonical-producer-adapters.js','src/canonical-producers.js','src/catalog-enrichment-units.js','src/film-localization-projection.js','src/film-localization-reconciler.js'],'only the producers module, the dormant Catalog Enrichment units (AIR-605), the dormant receipt adapter, metadata_sync, the ADR 0218 projection writer and the dormant stage 4 reconciler import the film writers');
 for(const f of ['package.json','wrangler.toml','wrangler.jsonc'])if(fs.existsSync(f))assert.ok(!fs.readFileSync(f,'utf8').includes('canonical-film-writers'),f+' does not bundle it');
 // AIR-374 P3c: the Discovery admission unit needs this module, so build.mjs carries it in ONE named scope (and nowhere else).
 { const build=fs.readFileSync('build.mjs','utf8'); assert.equal(build.split('src/canonical-film-writers.js').length-1,1,'one bundle scope'); assert.ok(build.includes("scopedImports('src/canonical-film-writers.js','CanonicalFilmWriters'"),'the scope is CanonicalFilmWriters'); }
 const text=fs.readFileSync('src/canonical-film-writers.js','utf8').replace(/\/\/.*$/gm,'');
 assert.ok(!/\bR2\b|fetch\(|BUCKET/.test(text),'no R2 and no network');
 assert.ok(!/INSERT INTO (film_external_id|film_alias|film_person_credit|person)\b|candidate|fingerprint_payload|prediction_/.test(text),'no identity id, alias, credit, person, fingerprint or prediction write');
 void file;
}

// 13. AIR-956 / ADR 0241 decision 10: the Film-creating branch is retired. The writer takes an EXPLICIT Film target, never resolves a movie reference, and never mints. A missing Film is refused before any
// batch (`film_person_precondition`); a Film deleted after the read fails the in-batch EXISTS the same way. Unified admission and mutateFilm remain the minting owners. The competing claim below is a labelled FIXTURE.
if(section('13')){
 const {applyFilmFacts}=await import('../src/canonical-producer-adapters.js');
 const LID='film:lbx1';
 const EMPTY='4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',BASELINE="INSERT INTO canonical_receipt_watermark (id,marker_generation,entries,film_count,film_max_revision,person_count,person_max_revision,taken_at) VALUES (1,2,0,0,0,0,0,'2026-11-11T09:00:00.000Z');INSERT INTO canonical_receipt_baseline_seal (id,film_digest,person_digest,sealed_at) VALUES (1,'"+EMPTY+"','"+EMPTY+"','2026-11-11T09:00:00.000Z');";
 const claimSql=(trusted=1,conflicting=0,film=LID)=>`INSERT OR IGNORE INTO film (id,contract_version,updated_at) VALUES ('${film}',1,'${T}');INSERT INTO film_external_id (film_id,scheme,value,trusted,conflicting) VALUES ('${film}','tmdb','603',${trusted},${conflicting});`;
 const filmIds=file=>rows(file,'SELECT id FROM film ORDER BY id').map(row=>row.id);
 const {id:_i,expectedRevision:_e,requestId:_r,...bare}=facts();
 // (a) A missing Film is refused before any batch, with or without a competing claim of the movie id. Nothing is minted.
 {
  const {file,env}=fresh();
  await assert.rejects(writeFilmFacts(env,facts({expectedRevision:0,requestId:'missing-1'})),code('film_person_precondition'));
  assert.equal(env.DB.calls.batches,0,'refused by the pre-check, before any batch');
  assert.deepEqual(filmIds(file),[]);
 }
 for(const [trusted,conflicting] of [[1,0],[0,0],[0,1]]){
  const {file,env}=fresh();
  const stale=facts({expectedRevision:0,requestId:'stale-1'});
  assert.equal(sqlite(file,claimSql(trusted,conflicting)).status,0);
  await assert.rejects(writeFilmFacts(env,stale),code('film_person_precondition'),'trusted='+trusted+' conflicting='+conflicting);
  assert.equal(env.DB.calls.batches,0);
  assert.deepEqual(filmIds(file),[LID],'no film:tmdb:603 was minted');
  for(const table of ['film_metadata','film_sync_state','watchlist_film','film_dimension'])assert.equal(rows(file,'SELECT COUNT(*) c FROM '+table)[0].c,0,table+' untouched');
  assert.equal(rows(file,"SELECT COUNT(*) c FROM canonical_revision WHERE id='film:tmdb:603'")[0].c,0,'no revision');
 }
 // (b) An existing Film deleted BETWEEN the writer's own read and its batch: the in-batch EXISTS rolls the whole write back. Nothing is recreated.
 {
  const state={file:null,fired:0};
  const {file,env}=fresh('open',{onBatch:async statements=>{if(statements.some(item=>/^INSERT INTO film \(id,contract_version/.test(item.text))&&!state.fired++){for(const t of ['film_dimension','film_external_id'])sqlite(state.file,'DELETE FROM '+t+" WHERE film_id='"+ID+"'");assert.equal(sqlite(state.file,"DELETE FROM film WHERE id='"+ID+"'").status,0);}}});
  state.file=file;
  assert.equal(sqlite(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('"+ID+"',1,'"+T+"')").status,0);
  await assert.rejects(writeFilmFacts(env,facts({expectedRevision:0,requestId:'vanish-1'})),code('film_person_precondition'));
  assert.equal(state.fired,1,'the Film vanished after the read, before the batch');
  assert.deepEqual(filmIds(file),[]);
  for(const table of ['film_metadata','film_sync_state','watchlist_film','film_dimension'])assert.equal(rows(file,'SELECT COUNT(*) c FROM '+table)[0].c,0,table+' rolled back');
 }
 // (c) applyFilmFacts of a missing Film refuses before any receipt exists (no bypass via the adapter).
 {
  const {file,env}=fresh('open');
  assert.equal(sqlite(file,BASELINE).status,0);
  await assert.rejects(applyFilmFacts(env,{origin:'epg',event:'run-1',input:{...bare,id:ID},now:()=>T}),code('film_person_precondition'));
  assert.equal(env.DB.calls.batches,0);
  assert.deepEqual(filmIds(file),[]);
  assert.equal(rows(file,"SELECT COUNT(*) c FROM canonical_write_receipt WHERE target_id='film:tmdb:603'")[0].c,0,'no receipt');
 }
 // (d) An existing explicit target is written; a competing claim elsewhere does not mint a second Film. A missing lid target is refused, not created.
 {
  const {file,env}=fresh();
  assert.equal(sqlite(file,"INSERT INTO film (id,contract_version,updated_at) VALUES ('"+ID+"',1,'"+T+"')").status,0);
  const first=await writeFilmFacts(env,facts({expectedRevision:0,requestId:'exist-1'}));
  assert.equal(first.written,true);assert.deepEqual(filmIds(file),[ID]);assert.equal(rows(file,'SELECT COUNT(*) c FROM film_external_id')[0].c,0);
  assert.equal(sqlite(file,claimSql()).status,0);
  const again=await writeFilmFacts(env,facts({expectedRevision:1,requestId:'again-1',film:{contractVersion:1,originalTitle:'The Matrix (2)',source:'tmdb'},metadata:{...META,runtime:99,updatedAt:T2}}));
  assert.equal(again.written,true,'an existing explicit target is written');
  assert.deepEqual(filmIds(file),[ID,LID].sort());
 }
 {
  const {file,env}=fresh();
  await assert.rejects(writeFilmFacts(env,facts({id:'film:abc',expectedRevision:0,film:{contractVersion:1}})),code('film_person_precondition'));
  assert.deepEqual(filmIds(file),[]);
 }
 // (e) Static: the writer resolves no movie reference, writes no external id, and holds no mint-uniqueness predicate.
 {
  const text=fs.readFileSync('src/canonical-film-writers.js','utf8').replace(/\/\/.*$/gm,'');
  assert.ok(!/resolveFilmFactsTarget|bindFilmFactsOwner/.test(text),'no movie reference is resolved inside the writer');
  assert.ok(!/SPELLED_TMDB/.test(text),'the mint uniqueness predicate is retired');
 }
}

// 14. AIR-818 / ADR 0244 D8c: the retirement form of filmFactsOf offers no `metadata` and no `sync`; title and identity facts stay. The shipped default is still the old form.
if(section('14')){
 const {EPG_FILM_METADATA_RETIRED}=await import('../src/canonical-producer-required-children.js');
 assert.equal(EPG_FILM_METADATA_RETIRED,false,'flipping this constant is the owner-gated retirement, not a merge');
 const published={id:'tmdb:603',canonicalIdentity:'tmdb:603',original:'The Matrix',year:2001,runtime:90,synopsis:'EPG text',poster:'/epg.jpg',url:'https://e.test/m',genres:['epg'],metadataAt:T2,synopsisFetchedAt:T2,peopleNamesVersion:3,peopleLocalizedAt:T2};
 assert.deepEqual(Object.keys(filmFactsOf(published,undefined)).sort(),['film','metadata','sync'],'shipped behaviour is unchanged');
 const retired=filmFactsOf(published,undefined,{metadataRetired:true});
 assert.deepEqual(retired,{film:{contractVersion:1,canonicalIdentity:'tmdb:603',originalTitle:'The Matrix'}});
 const {file,env}=fresh();
 await seed(env);
 await writeFilmFacts(env,facts());
 const stored=()=>dump(file,['film_metadata','film_sync_state']);
 const before=stored();
 const out=await writeFilmFacts(env,{id:ID,expectedRevision:2,at:T2,requestId:'retired',...retired});
 assert.equal(stored(),before,'a published document with other metadata and newer clocks changes neither table');
 assert.equal(out.changes?.includes('metadata')??false,false);
 // A Film that only the EPG saw keeps no metadata row: Catalog Enrichment fills it.
 const bare=fresh();
 await seed(bare.env);
 await writeFilmFacts(bare.env,{id:ID,expectedRevision:1,at:T,requestId:'retired-bare',...retired});
 assert.equal(rows(bare.file,'SELECT COUNT(*) c FROM film_metadata')[0].c,0);
 assert.equal(rows(bare.file,'SELECT COUNT(*) c FROM film_sync_state')[0].c,0);
}

console.log('canonical-film-writers: writes refuse below open and fence by generation and revision; one batch writes identity, metadata, clocks, membership, lifecycle and the effective localization; replays and settled unknown outcomes are no-ops; reviewed and owner values survive; blanks never overwrite; rows equal the projector\'s; the module is dormant');
