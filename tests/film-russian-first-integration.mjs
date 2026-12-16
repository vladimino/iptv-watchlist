// AIR-935 stage 2 (ADR 0243 decision 2, AIR-781): the INERT Film-only `film_russian_first` integration, on real SQLite (the sqlite3-CLI D1 stand-in) over the real migration chain.
// One policy/version is exercised end to end OFFLINE: value-bound source provenance -> resolver -> projection / receipt identity -> index terms and sort -> read (displayTitles) and
// bounded reconcile, for the ACTIVE `fixed_order/v1` and the CANDIDATE `film_russian_first/v1`. Nothing selects the candidate in a deployment (ACTIVE_FILM_TITLE_POLICY stays fixed_order);
// these fixtures prove the mechanics only and are NOT production parity. No Worker, R2, D1, model, TMDB or production access.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {d1Standin} from './d1-standin.mjs';
import {sqliteSync} from './sqlite-session.mjs';

const load=name=>import(pathToFileURL(path.resolve('src',name)).href);
const R=await load('film-localization-reconciler.js');
const P=await load('film-title-policy.js');
const L=await load('localization-sources.js');
const CRM=await load('canonical-read-model.js');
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
const ACTIVE=P.ACTIVE_FILM_TITLE_POLICY,CAND=P.FILM_TITLE_POLICY_RUSSIAN_FIRST;
const ruSource=(file,id,source,value,observedAt,{language='ru',basis='explicit',languageValue=value}={})=>exec(file,"INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ("+q(id)+","+q(source)+","+q(value)+",'v1',"+q(JSON.stringify({language,languageBasis:basis,languageValue}))+",'hist-ru',"+q(observedAt)+","+q(observedAt)+")");
const titles=async(file,policy)=>{const r=await CRM.displayTitles(envOf(file),[FID],null,policy?{policy}:{});return {version:r.resolverVersion,title:r.titles.get(FID)};};
const effective=async(file,policy)=>(await R.readReconcilePlan(envOf(file),FID,{at:T3,policy})).plan.effective;
const seedPair=(file,ru)=>{seedFilm(file);sourceRow(file,FID,'tmdb','Heat',T1);ruSource(file,FID,'wikidata','Жара',T2,ru);};

// ---- 1. identity: the ACTIVE descriptor is byte-identical to the pre-AIR-935 resolver identity; the candidate is a different version id ----
{
 assert.equal(ACTIVE,P.FILM_TITLE_POLICY,'the dark delivery keeps fixed_order active');
 assert.equal(JSON.stringify(ACTIVE),'{"version":1,"order":["letterboxd","tmdb","wikidata","epg","discovery"]}','the active resolver identity (bound into every existing digest) is unchanged');
 assert.deepEqual([P.filmTitlePolicyId(ACTIVE),P.filmTitlePolicyId(CAND)],['fixed_order/v1','film_russian_first/v1']);
 assert.equal(P.filmTitleResolverIdentity(ACTIVE),ACTIVE);
 assert.equal(P.filmTitlePolicyOfIdentity(JSON.parse(JSON.stringify(ACTIVE))),ACTIVE,'a stored identity round-trips to its policy');
 assert.equal(P.filmTitlePolicyOfIdentity(JSON.parse(JSON.stringify(CAND))),CAND);
 assert.equal(P.filmTitlePolicyOfIdentity({version:1,order:['tmdb']}),null,'a foreign identity is unknown, never coerced');
 assert.throws(()=>L.resolveFilmTitle({sources:[]},{version:1,order:[]}),code('localization_invalid'),'an unknown policy object is refused, not defaulted');
 const base={id:FID,inputs:{resolver:ACTIVE},preImage:null,postImage:null,at:T,plannedRevision:0};
 const a=await R.reconcileDigest(base),c=await R.reconcileDigest({...base,inputs:{resolver:CAND}});
 assert.notEqual(a,c,'a candidate-bound receipt is never a replay of a fixed-order receipt');
 assert.equal(await R.reconcileDigest({...base,inputs:{}}),await R.reconcileDigest({...base,inputs:{}}),'a legacy shape without resolver still digests (active)');
 assert.throws(()=>R.reconcileContent({...base,policy:CAND}),code('localization_invalid'),'content and inputs can never name two policies');
}

// ---- 2. resolver: verified Russian vs unknown / mismatched evidence, fixed-order fallback; owner above automatic; Person unchanged ----
{
 const file=database();seedPair(file);
 assert.equal((await effective(file)).value,'Heat','default / active: fixed order (tmdb before wikidata)');
 assert.equal((await effective(file,ACTIVE)).value,'Heat');
 const ru=await effective(file,CAND);
 assert.deepEqual([ru.value,ru.source,ru.tier],['Жара','wikidata','automatic'],'a value-bound explicit ru candidate wins under the candidate policy');
 // unknown language: Cyrillic text WITHOUT explicit evidence is not Russian; inferred basis, a foreign language and a mismatched bound value are not Russian either
 for(const bad of [{basis:'inferred'},{language:'uk'},{languageValue:'Другое'}]){
  const f=database();seedPair(f,bad);
  assert.equal((await effective(f,CAND)).value,'Heat','unverified evidence falls back to the fixed order: '+JSON.stringify(bad));
 }
 const noEvidence=database();seedFilm(noEvidence);sourceRow(noEvidence,FID,'tmdb','Heat',T1);sourceRow(noEvidence,FID,'wikidata','Жара',T2);
 assert.equal((await effective(noEvidence,CAND)).value,'Heat','legacy evidence (provenance null) never guesses a language');
 // no verified ru anywhere: identical to the active result (the fixed-order fallback)
 const none=database();seedFilm(none);sourceRow(none,FID,'tmdb','Heat',T1);sourceRow(none,FID,'epg','Heat EPG',T2);
 assert.deepEqual([await effective(none,CAND).then(e=>e.value),await effective(none,ACTIVE).then(e=>e.value)],['Heat','Heat']);
 // owner promote / revoke above the automatic tier under BOTH policies
 const owned=database();seedPair(owned);addOwner(owned,{value:'Схватка'});
 for(const policy of [ACTIVE,CAND]){const e=await effective(owned,policy);assert.deepEqual([e.value,e.tier],['Схватка','owner'],'owner beats ru and fixed order: '+P.filmTitlePolicyId(policy));}
 ownerCommit(owned,{value:null});
 assert.equal((await effective(owned,CAND)).value,'Жара','revoked owner: the automatic ru candidate returns under the candidate');
 assert.equal((await effective(owned,ACTIVE)).value,'Heat');
 // typed missing and conflict
 const empty=database();seedFilm(empty);
 for(const policy of [ACTIVE,CAND])assert.equal((await titles(empty,policy)).title.tier,'none','title_missing is typed under '+P.filmTitlePolicyId(policy));
 // Person is untouched: the shared default resolver ignores the film policy and stays fixed order
 const input={automatic:[{source:'tmdb',value:'Heat',observedAt:T1},{source:'wikidata',value:'Жара',observedAt:T2,provenance:{language:'ru',languageBasis:'explicit',languageValue:'Жара'}}]};
 assert.equal(L.resolveLocalization(input).value,'Heat','resolveLocalization without an opt-in (the Person path) is unchanged');
 assert.equal(L.resolveFilmTitle(input,CAND).value,'Жара');
}

// ---- 3. read: the wire version and the title follow the ONE policy ----
{
 const file=database();seedPair(file);
 const a=await titles(file),c=await titles(file,CAND);
 assert.deepEqual([a.version,a.title.value,c.version,c.title.value],['fixed_order/v1','Heat','film_russian_first/v1','Жара']);
}

// ---- 4. write + receipt + index + replay: a bounded reconcile under the candidate derives ONE consistent state, and the active policy reverses it ----
{
 const file=database();seedPair(file);healthyRow(file,'Heat');
 await seedIndex(file,FID,{displayTitle:'Heat',originalTitle:null,aliases:[]});
 const env=envOf(file);
 assert.equal((await R.dryRunLocalizationReconcile(env,{now:clock})).noop,1,'fixture starts exact under the active policy');
 const dry=await R.dryRunLocalizationReconcile(env,{now:clock,titlePolicy:CAND});
 assert.deepEqual([dry.examined,dry.stale.length,dry.noop,dry.wouldWrite],[1,1,0,1],'the same fixture is stale under the candidate: projection and index both diverge');
 assert.equal(revision(file),0,'a dry run writes nothing');
 const run=await R.applyLocalizationReconcile(env,{runId:'ru-1',checkpoint:memory(),now:clock,titlePolicy:CAND});
 assert.deepEqual([run.written.length,run.stopped],[1,null]);
 const intent=run.written[0];
 assert.equal(intent.version,2);
 assert.equal(JSON.stringify(intent.inputs.resolver),JSON.stringify(CAND),'the intent and receipt bind the candidate identity');
 assert.equal(dimRow(file).value,'Жара');
 assert.equal(storedSort(file).sort_key,'жара','the index sort is derived from the SAME canonical title');
 assert.ok(storedTerms(file).some(r=>r.term==='жара'),'the match terms are derived from the same canonical title');
 assert.equal((await filmSearchIndexReadback(env.DB,{filmId:FID,displayTitle:'Жара',originalTitle:null,aliases:[],policy:CAND})).policy,CAND,'the readback verdict binds the policy it was derived under');
 assert.equal((await filmSearchIndexReadback(env.DB,{filmId:FID,displayTitle:'Жара',originalTitle:null,aliases:[]})).policy,ACTIVE,'the default verdict still binds the active policy');
 assert.equal((await filmSearchIndexReadback(env.DB,{filmId:FID,displayTitle:'Жара',originalTitle:null,aliases:[]})).state,'exact');
 assert.equal((await titles(file,CAND)).title.value,dimRow(file).value,'read, stored projection and index agree under the candidate');
 const once=receipts(file).length;
 // idempotent under the candidate: nothing left to write, no new receipt
 const again=await R.applyLocalizationReconcile(env,{runId:'ru-1b',checkpoint:memory(),now:clock,titlePolicy:CAND});
 assert.deepEqual([again.written.length,again.noop,receipts(file).length],[0,1,once]);
 // no mixed policy: the persisted candidate state is DIVERGENT for the active policy (stale), never read as exact
 const cross=await R.dryRunLocalizationReconcile(env,{now:clock});
 assert.deepEqual([cross.stale.length+cross.indexStale.length,cross.noop],[1,0],'under the active policy the candidate-derived rows are divergent, never accepted as a match');
 // a retried / replayed candidate intent is a receipt replay: it writes nothing and bumps no revision
 const rev=revision(file);
 await R.resumeLocalizationReconcile(env,{intent,checkpoint:memory(),now:clock}).catch(error=>{assert.match(error.code||error.message,/revision_conflict|inputs_moved|precondition/);});
 assert.deepEqual([revision(file),receipts(file).length,dimRow(file).value],[rev,once,'Жара'],'replaying the committed intent writes nothing');
 // a tampered resolver identity inside an intent fails closed (digest / identity), never applied under another policy
 const forged={...intent,inputs:{...intent.inputs,resolver:{name:'film_russian_first',version:2,order:CAND.order}}};
 await assert.rejects(()=>R.checkIntent(forged),code('localization_invalid'));
 // safe rollback: the active policy re-derives the projection AND the index back to the fixed-order state through the same bounded writer, as NEW receipts
 const back=await R.applyLocalizationReconcile(env,{runId:'ru-back',checkpoint:memory(),now:clock});
 assert.equal(back.written.length,1);
 assert.deepEqual([dimRow(file).value,storedSort(file).sort_key],['Heat','heat'],'rollback restores the fixed-order projection and index');
 assert.ok(receipts(file).length>once,'rollback is new receipts (the candidate receipts remain as history), never a rewrite');
 assert.equal((await R.dryRunLocalizationReconcile(env,{now:clock})).noop,1,'exact parity under the active policy again');
}

// ---- 5. aliases, merge/redirect: the Russian title is the display title; the alias set and the redirect tombstone are unchanged ----
{
 const file=database();seedPair(file);
 const FID2='film:tmdb:9';seedFilm(file,FID2,'9');
 exec(file,"INSERT INTO film_alias (film_id,kind,value) VALUES ("+q(FID)+",'alternative','Heat 1995')");
 const unit=await (async()=>{const r=await R.readReconcileIntent(envOf(file),FID,{runId:'al',at:T3,titlePolicy:CAND});return r;})();
 assert.equal(unit.intent.indexPostImage.sort.sortKey,'жара');
 assert.ok(unit.intent.indexPostImage.terms.some(t=>t.term==='heat 1995'),'aliases stay searchable beside the Russian display title');
 exec(file,"INSERT INTO film_redirect (from_id,to_film_id,at) VALUES ("+q(FID2)+","+q(FID)+","+q(T)+")");
 const merged=await R.dryRunLocalizationReconcile(envOf(file),{now:clock,titlePolicy:CAND});
 assert.equal(merged.absent,1,'a redirected (merged) Film is absent for the reconciler under the candidate exactly as under the active policy');
}

// ---- 6. only the Film path carries the candidate: the Worker reads, writers and producers default to the active constant ----
{
 const fs2=await import('node:fs');
 assert.match(fs2.readFileSync('src/film-title-policy.js','utf8'),/export const ACTIVE_FILM_TITLE_POLICY=FILM_TITLE_POLICY;/,'the single activation line still selects fixed_order');
 for(const name of fs2.readdirSync('src')){if(!name.endsWith('.js')||name==='film-title-policy.js')continue;assert.doesNotMatch(fs2.readFileSync('src/'+name,'utf8'),/policy:\s*FILM_TITLE_POLICY_RUSSIAN_FIRST|ACTIVE_FILM_TITLE_POLICY=FILM_TITLE_POLICY_RUSSIAN_FIRST/,name+' never selects the candidate');}
}
console.log('film-russian-first-integration: ok');
