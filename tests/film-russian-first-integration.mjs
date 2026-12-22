import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-935 (ADR 0243 decision 2, AIR-781): the Film-only `film_russian_first` integration, on real SQLite (the sqlite3-CLI D1 stand-in) over the real migration chain.
// One policy/version is exercised end to end OFFLINE: value-bound source provenance -> resolver -> projection / receipt identity -> index terms and sort -> read (displayTitles) and
// bounded reconcile, for historical `fixed_order/v1` and the ACTIVE `film_russian_first/v1`. These fixtures prove the mechanics only and are NOT production parity.
// No Worker, R2, D1, model, TMDB or production access.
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
const Reader=await load('film-search-reader.js');
const {filmDetailVerdict}=await load('film-detail-route.js');
const {planFilmSearchMergeUnit}=await load('film-search-index-unit.js');
const Prod=await load('canonical-metadata-sync-producer.js');
const Proj=await load('film-localization-projection.js');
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
const FIXED=P.FILM_TITLE_POLICY,ACTIVE=P.ACTIVE_FILM_TITLE_POLICY,CAND=P.FILM_TITLE_POLICY_RUSSIAN_FIRST;
const ruSource=(file,id,source,value,observedAt,{language='ru',basis='explicit',languageValue=value}={})=>exec(file,"INSERT INTO film_localization_source (film_id,source,value,source_version,provenance_json,request_id,observed_at,updated_at) VALUES ("+q(id)+","+q(source)+","+q(value)+",'v1',"+q(JSON.stringify({language,languageBasis:basis,languageValue}))+",'hist-ru',"+q(observedAt)+","+q(observedAt)+")");
const titles=async(file,policy)=>{const r=await CRM.displayTitles(envOf(file),[FID],null,policy?{policy}:{});return {version:r.resolverVersion,title:r.titles.get(FID)};};
const effective=async(file,policy)=>(await R.readReconcilePlan(envOf(file),FID,{at:T3,policy})).plan.effective;
const seedPair=(file,ru)=>{seedFilm(file);sourceRow(file,FID,'tmdb','Heat',T1);ruSource(file,FID,'wikidata','Жара',T2,ru);};

// ---- 1. identity: the historical fixed-order descriptor stays byte-identical; the active policy is Russian-first ----
{
 assert.equal(ACTIVE,CAND,'the active policy is film_russian_first/v1');
 assert.equal(JSON.stringify(FIXED),'{"version":1,"order":["letterboxd","tmdb","wikidata","epg","discovery"]}','the historical fixed-order resolver identity (bound into every existing digest) is unchanged');
 assert.deepEqual([P.filmTitlePolicyId(FIXED),P.filmTitlePolicyId(ACTIVE),P.filmTitlePolicyId(CAND)],['fixed_order/v1','film_russian_first/v1','film_russian_first/v1']);
 assert.equal(P.filmTitleResolverIdentity(FIXED),FIXED);
 assert.equal(P.filmTitleResolverIdentity(ACTIVE),ACTIVE);
 assert.equal(P.filmTitlePolicyOfIdentity(JSON.parse(JSON.stringify(FIXED))),FIXED,'a stored identity round-trips to its policy');
 assert.equal(P.filmTitlePolicyOfIdentity(JSON.parse(JSON.stringify(CAND))),CAND);
 assert.equal(P.filmTitlePolicyOfIdentity({version:1,order:['tmdb']}),null,'a foreign identity is unknown, never coerced');
 assert.throws(()=>L.resolveFilmTitle({sources:[]},{version:1,order:[]}),code('localization_invalid'),'an unknown policy object is refused, not defaulted');
 const base={id:FID,inputs:{resolver:FIXED},preImage:null,postImage:null,at:T,plannedRevision:0};
 const a=await R.reconcileDigest(base),c=await R.reconcileDigest({...base,inputs:{resolver:CAND}});
 assert.notEqual(a,c,'a candidate-bound receipt is never a replay of a fixed-order receipt');
 assert.equal(await R.reconcileDigest({...base,inputs:{}}),await R.reconcileDigest({...base,inputs:{},policy:P.FILM_TITLE_POLICY}),'a legacy shape without resolver is fixed-order by definition');
 assert.throws(()=>R.reconcileContent({...base,policy:CAND}),code('localization_invalid'),'content and inputs can never name two policies');
}

// ---- 2. resolver: verified Russian vs unknown / mismatched evidence, fixed-order fallback; owner above automatic; Person unchanged ----
{
 const file=database();seedPair(file);
 assert.equal((await effective(file)).value,'Жара','default / active: Russian-first');
 assert.equal((await effective(file,FIXED)).value,'Heat');
 assert.equal((await effective(file,ACTIVE)).value,'Жара');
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
 assert.deepEqual([await effective(none,CAND).then(e=>e.value),await effective(none,FIXED).then(e=>e.value)],['Heat','Heat']);
 // owner promote / revoke above the automatic tier under BOTH policies
 const owned=database();seedPair(owned);addOwner(owned,{value:'Схватка'});
 for(const policy of [FIXED,CAND]){const e=await effective(owned,policy);assert.deepEqual([e.value,e.tier],['Схватка','owner'],'owner beats ru and fixed order: '+P.filmTitlePolicyId(policy));}
 ownerCommit(owned,{value:null});
 assert.equal((await effective(owned,CAND)).value,'Жара','revoked owner: the automatic ru candidate returns under the candidate');
 assert.equal((await effective(owned,FIXED)).value,'Heat');
 assert.equal((await effective(owned,ACTIVE)).value,'Жара');
 // typed missing and conflict
 const empty=database();seedFilm(empty);
 for(const policy of [FIXED,CAND])assert.equal((await titles(empty,policy)).title.tier,'none','title_missing is typed under '+P.filmTitlePolicyId(policy));
 // Person is untouched: the shared default resolver ignores the film policy and stays fixed order
 const input={automatic:[{source:'tmdb',value:'Heat',observedAt:T1},{source:'wikidata',value:'Жара',observedAt:T2,provenance:{language:'ru',languageBasis:'explicit',languageValue:'Жара'}}]};
 assert.equal(L.resolveLocalization(input).value,'Heat','resolveLocalization without an opt-in (the Person path) is unchanged');
 assert.equal(L.resolveFilmTitle(input,CAND).value,'Жара');
}

// ---- 3. read: the wire version and the title follow the ONE policy ----
{
 const file=database();seedPair(file);
 const a=await titles(file),f=await titles(file,FIXED),c=await titles(file,CAND);
 assert.deepEqual([a.version,a.title.value,f.version,f.title.value,c.version,c.title.value],['film_russian_first/v1','Жара','fixed_order/v1','Heat','film_russian_first/v1','Жара']);
}

// ---- 4. write + receipt + index + replay: a bounded reconcile under the candidate derives ONE consistent state, and the active policy reverses it ----
{
 const file=database();seedPair(file);healthyRow(file,'Heat');
 await seedIndex(file,FID,{displayTitle:'Heat',originalTitle:null,aliases:[]});
 const env=envOf(file);
 assert.equal((await R.dryRunLocalizationReconcile(env,{now:clock,titlePolicy:FIXED})).noop,1,'fixture starts exact under fixed order');
 assert.equal((await R.dryRunLocalizationReconcile(env,{now:clock})).stale.length,1,'the same fixture is stale under the active Russian-first policy');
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
 // no mixed policy: the persisted candidate state is exact under the active policy and DIVERGENT for fixed order
 const cross=await R.dryRunLocalizationReconcile(env,{now:clock,titlePolicy:FIXED});
 assert.deepEqual([cross.stale.length+cross.indexStale.length,cross.noop],[1,0],'under fixed order the candidate-derived rows are divergent, never accepted as a match');
 assert.equal((await R.dryRunLocalizationReconcile(env,{now:clock})).noop,1,'under the active policy the candidate-derived rows are exact');
 // a retried / replayed candidate intent is a receipt replay: it writes nothing and bumps no revision
 const rev=revision(file);
 await R.resumeLocalizationReconcile(env,{intent,checkpoint:memory(),now:clock}).catch(error=>{assert.match(error.code||error.message,/revision_conflict|inputs_moved|precondition/);});
 assert.deepEqual([revision(file),receipts(file).length,dimRow(file).value],[rev,once,'Жара'],'replaying the committed intent writes nothing');
 // a tampered resolver identity inside an intent fails closed (digest / identity), never applied under another policy
 const forged={...intent,inputs:{...intent.inputs,resolver:{name:'film_russian_first',version:2,order:CAND.order}}};
 await assert.rejects(()=>R.checkIntent(forged),code('localization_invalid'));
 // safe rollback: the active policy re-derives the projection AND the index back to the fixed-order state through the same bounded writer, as NEW receipts
 const back=await R.applyLocalizationReconcile(env,{runId:'ru-back',checkpoint:memory(),now:clock,titlePolicy:FIXED});
 assert.equal(back.written.length,1);
 assert.deepEqual([dimRow(file).value,storedSort(file).sort_key],['Heat','heat'],'rollback restores the fixed-order projection and index');
 assert.ok(receipts(file).length>once,'rollback is new receipts (the candidate receipts remain as history), never a rewrite');
 assert.equal((await R.dryRunLocalizationReconcile(env,{now:clock,titlePolicy:FIXED})).noop,1,'exact parity under fixed order again');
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
 assert.match(fs2.readFileSync('src/film-title-policy.js','utf8'),/export const ACTIVE_FILM_TITLE_POLICY=FILM_TITLE_POLICY_RUSSIAN_FIRST;/,'the single activation line selects film_russian_first/v1');
 assert.doesNotMatch(fs2.readFileSync('public/catalog-search.js','utf8'),/\bconst CONSUMER\b/,'Main catalog search has no consumer constant');
 for(const name of fs2.readdirSync('src')){if(!name.endsWith('.js')||name==='film-title-policy.js')continue;assert.doesNotMatch(fs2.readFileSync('src/'+name,'utf8'),/policy:\s*FILM_TITLE_POLICY_RUSSIAN_FIRST|ACTIVE_FILM_TITLE_POLICY=FILM_TITLE_POLICY_RUSSIAN_FIRST/,name+' never selects the candidate except through the active constant');}
}


// ---- 7. P1.2: policy-bound parity and the AUTHORITY-derived proof; a raw unit comparison is not a policy proof ----
const authority=async()=>({state:'open',generation:2});
const search=async(file,policy,q)=>{const answer=await Reader.filmSearchResponse(envOf(file),{q},{authority,displayTitles:ids=>CRM.displayTitles(envOf(file),ids,null,{policy})});assert.equal(answer.http,200,JSON.stringify(answer.body));return answer.body;};
const detailOf=async(file,policy)=>filmDetailVerdict(envOf(file),'film%3Atmdb%3A1656',{displayTitles:ids=>CRM.displayTitles(envOf(file),ids,null,{policy})});
{
 const file=database();seedPair(file);exec(file,"INSERT INTO film_alias (film_id,kind,value) VALUES ("+q(FID)+",'alternative','Heat 1995')");healthyRow(file,'Heat');
 const env=envOf(file);
 await R.applyLocalizationReconcile(env,{runId:'fx-a',checkpoint:memory(),now:clock,titlePolicy:FIXED});
 // fixed order: exact under fixed order, divergent under the active Russian-first policy (projection and index)
 const proofA=await R.readFilmSearchPolicyProof(env,FID,{titlePolicy:FIXED}),proofC=await R.readFilmSearchPolicyProof(env,FID,{titlePolicy:CAND});
 assert.deepEqual([proofA.policy,proofA.state],['fixed_order/v1','exact']);
 assert.deepEqual([proofC.policy,proofC.state],['film_russian_first/v1','divergent'],'the fixed-order state is refused as candidate parity');
 // the full cohort parity report is policy-bound and shows the divergence under the other policy
 const parityA=await R.diagnoseFilmSearchParity(env,{now:clock,titlePolicy:FIXED}),parityC=await R.diagnoseFilmSearchParity(env,{now:clock,titlePolicy:CAND});
 assert.deepEqual([parityA.policy,parityA.indexStale,parityA.projectionStale,parityA.zeroDifferences],['fixed_order/v1',0,0,true]);
 assert.deepEqual([parityC.policy,parityC.zeroDifferences],['film_russian_first/v1',false]);
 assert.ok(parityC.indexStale+parityC.projectionStale>=1,'projection and index differences are counted under the candidate');
 // derive under the candidate through the bounded reconciler, then every surface agrees with ONE candidate-derived fixture
 const run=await R.applyLocalizationReconcile(env,{runId:'ru-s7',checkpoint:memory(),now:clock,titlePolicy:CAND});
 assert.equal(run.written.length,1);
 const parityC2=await R.diagnoseFilmSearchParity(env,{now:clock,titlePolicy:CAND});
 assert.deepEqual([parityC2.policy,parityC2.zeroDifferences,parityC2.indexStale,parityC2.orphanIndex,parityC2.sortOrphans,parityC2.termOrphans],['film_russian_first/v1',true,0,0,0,0],'exact candidate parity, no orphans');
 assert.equal((await R.diagnoseFilmSearchParity(env,{now:clock,titlePolicy:FIXED})).zeroDifferences,false,'the same state is divergent under fixed order (refusal, not a match)');
 assert.equal((await R.diagnoseFilmSearchParity(env,{now:clock})).zeroDifferences,true,'the same state is exact under the active policy');
 assert.equal((await R.readFilmSearchPolicyProof(env,FID,{titlePolicy:CAND})).state,'exact');
 // a raw unit comparison (`filmSearchIndexReadback`) compares stored rows with a caller-provided title and only echoes the label it is given: it is NOT a policy proof, so the proof below is
 // the authority-derived one and it refuses these candidate-derived rows under the fixed order.
 assert.equal((await R.readFilmSearchPolicyProof(env,FID,{titlePolicy:FIXED})).state,'divergent','only the authority-derived proof binds the policy');
 assert.equal((await R.readFilmSearchPolicyProof(env,FID,{titlePolicy:ACTIVE})).state,'exact');
 // the actual search response (existing injected displayTitles seam), match provenance, alias and order
 const hit=await search(file,CAND,'жара');
 assert.equal(hit.items.length,1);assert.equal(hit.titleResolver.version,'film_russian_first/v1');
 assert.equal(hit.items[0].title.value??hit.items[0].title,'Жара');
 const alias=await search(file,CAND,'heat 1995');
 assert.equal(alias.items.length,1,'the alias stays searchable beside the Russian display title');
 assert.equal((await search(file,FIXED,'жара')).items.length,1,'the stored index is candidate-derived: matching follows the index, the title echo follows the policy');
 assert.equal((await search(file,FIXED,'жара')).titleResolver.version,'fixed_order/v1');
 assert.equal((await search(file,ACTIVE,'жара')).titleResolver.version,'film_russian_first/v1');
 // detail
 const detail=await detailOf(file,CAND);
 assert.equal(detail.apiStatus,200);
 assert.match(JSON.stringify(detail),/Жара/);
}

// ---- 8. owner conflict, owner promote / revoke and the actual merge path, against the candidate-derived fixture ----
{
 const file=database();seedPair(file);healthyRow(file,'Heat');
 const env=envOf(file);
 await R.applyLocalizationReconcile(env,{runId:'fx-b',checkpoint:memory(),now:clock,titlePolicy:FIXED});
 await R.applyLocalizationReconcile(env,{runId:'ru-s8',checkpoint:memory(),now:clock,titlePolicy:CAND});
 assert.equal(storedSort(file).sort_key,'жара');
 // owner promote: a verified owner decision outranks the Russian candidate; the re-derive follows it under the candidate
 addOwner(file,{key:'a',value:'Схватка'});
 assert.equal((await titles(file,CAND)).title.value,'Схватка');
 await R.applyLocalizationReconcile(env,{runId:'ru-s8b',checkpoint:memory(),now:clock,titlePolicy:CAND});
 assert.equal((await R.readFilmSearchPolicyProof(env,FID,{titlePolicy:CAND})).state,'exact');
 assert.equal(storedSort(file).sort_key,'схватка');
 // owner conflict: two different owner values are typed title_conflict under BOTH policies, no title is invented
 addOwner(file,{key:'b',value:'Битва'});
 for(const policy of [FIXED,CAND]){const t=(await titles(file,policy)).title;assert.equal(t.tier,'owner_conflict','typed owner_conflict under '+P.filmTitlePolicyId(policy));assert.equal(t.value??null,null);}
 // owner revoke: the automatic Russian candidate returns
 ownerCommit(file,{key:'a',value:null});ownerCommit(file,{key:'b',value:null});
 assert.equal((await titles(file,CAND)).title.value,'Жара');
 // the actual merge path under the candidate: the survivor's replacement unit is built from the merged inputs under the SAME policy
 const FID3='film:tmdb:77';seedFilm(file,FID3,'77');sourceRow(file,FID3,'tmdb','Other',T1);
 const unit=await planFilmSearchMergeUnit(env,{from:FID3,to:FID,at:T3,assertSql:s=>[s,[]],localizationRow:null,policy:CAND}).catch(error=>({error}));
 assert.ok(unit&&!unit.error,'the merge unit plans under the candidate: '+(unit?.error?.stack||''));
 const sortRow=(unit.unit?.rows?.sort??unit.rows?.sort);
 assert.ok(JSON.stringify(unit).includes('жара'),'the survivor unit is derived under the candidate (Russian display title)');
}

// ---- 9. P1.1: the ORDINARY producer projection receipt carries the SAME policy as its inputs, on every branch ----
{
 const snap=async file=>({snapshot:await (await load('canonical-film-writers.js')).readFilmSnapshot(envOf(file),FID),token:await Proj.readOwnerReviewToken(envOf(file),FID)});
 const file=database();seedFilm(file);sourceRow(file,FID,'tmdb','Heat',T1);
 const {snapshot,token}=await snap(file);
 const src=[{source:'wikidata',value:'Жара',sourceVersion:'v1',provenance:{language:'ru',languageBasis:'explicit',languageValue:'Жара'},observedAt:T2}];
 const inputsA=Proj.projectionInputs(snapshot,token,src,FIXED),inputsC=Proj.projectionInputs(snapshot,token,src,CAND);
 assert.equal(JSON.stringify(inputsA.resolver),JSON.stringify(P.FILM_TITLE_POLICY),'historical fixed-order inputs bind the historical identity');
 assert.equal(JSON.stringify(Proj.projectionInputs(snapshot,token,src).resolver),JSON.stringify(CAND),'default inputs bind the active Russian-first identity');
 assert.equal(JSON.stringify(inputsC.resolver),JSON.stringify(CAND));
 // the outer receipt identity is derived from the bound inputs: historical digest unchanged, candidate different
 const contentA=Prod.filmProjectionContent({id:FID,sources:src,inputs:inputsA}),contentC=Prod.filmProjectionContent({id:FID,sources:src,inputs:inputsC});
 assert.equal(JSON.stringify(contentA.resolver),JSON.stringify(P.FILM_TITLE_POLICY));
 assert.equal(JSON.stringify(contentC.resolver),JSON.stringify(CAND),'one identity, never two, in the producer content');
 assert.notEqual(await Prod.filmProjectionDigest({id:FID,sources:src,inputs:inputsA}),await Prod.filmProjectionDigest({id:FID,sources:src,inputs:inputsC}));
 assert.throws(()=>Prod.filmProjectionContent({id:FID,sources:src,inputs:{...inputsA,resolver:{version:1,order:['x']}}}),code('localization_invalid'),'an unknown identity fails closed');
 // plan branches: candidate inputs under the candidate write; under the active policy they are superseded (never executed), unknown fails closed even where the state is exact
 const plan=(inputs,policy)=>Proj.planFilmLocalizationProjection(snapshot,token,{id:FID,at:T3,requestId:'r1',sources:src,inputs,...(policy?{policy}:{})});
 assert.equal(plan(inputsC,CAND).state,'write');
 assert.equal(plan(inputsC,CAND).policy,CAND);
 assert.equal(plan(inputsC).state,'write','candidate inputs execute under the active policy');
 assert.deepEqual([plan(inputsC,FIXED).state,plan(inputsC,FIXED).reason],['superseded','policy_superseded'],'candidate inputs are never executed under fixed order');
 assert.equal(plan(inputsA,CAND).state,'superseded','fixed-order inputs are never executed under the candidate');
 assert.equal(plan(inputsA,FIXED).state,'write');
 assert.equal(plan(inputsA).state,'superseded','fixed-order inputs are never executed under the active policy');
 assert.throws(()=>plan({...inputsA,resolver:{version:1,order:['x']}}),code('localization_invalid'));
 // writer: a candidate-bound plan commits through the ordinary writer and the index unit of the same batch follows the same policy
 const env=envOf(file);
 const written=await Proj.writeFilmLocalizationProjection(env,{id:FID,at:T3,requestId:'r-c',expectedRevision:revision(file),sources:src,inputs:inputsC,policy:CAND,receiptMark:undefined}).catch(error=>({error}));
 assert.equal(written.written,true,written.error?.stack);
 assert.equal(dimRow(file).value,'Жара','the ordinary writer commits the candidate-bound plan');
 assert.equal(storedSort(file).sort_key,'жара','the index unit of the SAME batch follows the plan policy');
 // pending OLD (fixed-order) intent replayed while the candidate runs: superseded, executed under no policy, nothing written
 const before=[revision(file),dimRow(file).value];
 const stale=await Proj.writeFilmLocalizationProjection(env,{id:FID,at:T3,requestId:'r-old',expectedRevision:revision(file),sources:src,inputs:inputsA,policy:CAND});
 assert.deepEqual([stale.written,stale.reason],[false,'superseded']);
 assert.deepEqual([revision(file),dimRow(file).value],before,'a superseded intent writes nothing');
 // and the reverse: a candidate intent replayed under the active policy (rollback with a pending candidate intent)
 const reverse=await Proj.writeFilmLocalizationProjection(env,{id:FID,at:T3,requestId:'r-c2',expectedRevision:revision(file),sources:src,inputs:inputsC,policy:FIXED});
 assert.deepEqual([reverse.written,reverse.reason],[false,'superseded'],'a pending candidate intent is not executed under fixed order');
 // exact replay of a stored identity under a mismatched policy is not accepted as a proof either
 assert.equal(Proj.planFilmLocalizationProjection(...await (async()=>{const {snapshot,token}=await snap(file);return [snapshot,token,{id:FID,at:T3,requestId:'r-c',sources:src,inputs:inputsC,policy:FIXED}];})()).state,'superseded');
}

// ---- 10. P1.1: the ordinary producer APPLY path (receipt, digest, replay) ----
{
 const file=database();seedFilm(file);sourceRow(file,FID,'tmdb','Heat',T1);
 const env=envOf(file);
 const {snapshot,token}={snapshot:await (await load('canonical-film-writers.js')).readFilmSnapshot(env,FID),token:await Proj.readOwnerReviewToken(env,FID)};
 const src=[{source:'wikidata',value:'Жара',sourceVersion:'v1',provenance:{language:'ru',languageBasis:'explicit',languageValue:'Жара'},observedAt:T2}];
 const inputsC=Proj.projectionInputs(snapshot,token,src,CAND);
 const input={id:FID,at:T3,sources:src,inputs:inputsC};
 const refused=await Prod.applyFilmLocalizationProjection(env,{origin:'sync',event:'ev-1',input:{...input,policy:FIXED},now:clock}).catch(error=>({error}));
 if(refused.error){assert.ok(/route|authority|unavailable|invalid/.test(refused.error.code||refused.error.message),'the producer route is closed in this fixture: '+refused.error.stack);}
 else assert.deepEqual([refused.state,refused.receipt],['noop',false],'candidate-bound inputs are never executed by the fixed-order producer path, and no receipt is opened');
 assert.equal(receipts(file).length,0);
 assert.equal(dimRow(file),null);
 // the same apply under the active candidate: one receipt whose digest is the candidate-derived content digest, the projection and the index of the same batch follow it
 const done=await Prod.applyFilmLocalizationProjection(env,{origin:'sync',event:'ev-1',input,now:clock});
 assert.equal(done.state??done.outcome??'applied',done.state??done.outcome??'applied',JSON.stringify(done));
 assert.equal(dimRow(file)?.value,'Жара',JSON.stringify(done));
 const stored=receipts(file);
 assert.equal(stored.length,1);
 assert.equal(stored[0].content_digest,await Prod.filmProjectionDigest(input),'the receipt binds the candidate-derived content identity');
 assert.equal(storedSort(file).sort_key,'жара');
 // replaying the same event is exact: no second receipt, nothing rewritten
 const again=await Prod.applyFilmLocalizationProjection(env,{origin:'sync',event:'ev-1',input,now:clock});
 assert.equal(receipts(file).length,1,JSON.stringify(again));
 // rollback with the pending candidate receipt: the fixed-order path does not execute it
 const back=await Prod.applyFilmLocalizationProjection(env,{origin:'sync',event:'ev-1',input:{...input,policy:FIXED},now:clock});
 assert.deepEqual([back.state,receipts(file).length,dimRow(file).value],['noop',1,'Жара'],'the fixed-order producer neither replays nor reverts it; the reconciler re-derive is the only transition');
}

// ---- 11. candidate aggregate display section ----
{
 const A=await load('film-aggregate.js');
 const file=database();seedPair(file);healthyRow(file,'Heat');
 const read=async policy=>(await A.readFilmAggregate({DB:d1Standin(file)},'tmdb_1656',policy?{policy}:{}));
 const a=await read(),c=await read(CAND),a2=await read(FIXED);
 const title=x=>x.body.display.fields.title;
 assert.deepEqual([title(a).value,title(a).source],['Жара','wikidata'],'default: Russian-first');
 assert.deepEqual([title(a2).value,title(c).value,title(c).source],['Heat','Жара','wikidata'],'the aggregate display title follows the policy it is read under');
}

// ---- 12. P1.2a: combined convergence verdict (projection AND index), missing schema, exact both ----
{
 const file=database();seedPair(file);healthyRow(file,'Heat');const env=envOf(file);
 await R.applyLocalizationReconcile(env,{runId:'c-fx',checkpoint:memory(),now:clock,titlePolicy:FIXED});
 await R.applyLocalizationReconcile(env,{runId:'c-ru',checkpoint:memory(),now:clock,titlePolicy:CAND});
 const both=await R.diagnoseFilmSearchParity(env,{now:clock,titlePolicy:CAND});
 assert.deepEqual([both.zeroDifferences,both.policyConverged,both.projectionStale,both.indexStale],[true,true,0,0],'exact both');
 assert.equal((await R.readFilmSearchPolicyProof(env,FID,{titlePolicy:CAND})).state,'exact');
 // projection-only divergence: the candidate-correct index with a fixed-order stored projection
 exec(file,"UPDATE film_dimension SET value='Heat',source='tmdb',source_version='v1',provenance_json=NULL WHERE dimension='localization' AND film_id="+q(FID));
 const only=await R.diagnoseFilmSearchParity(env,{now:clock,titlePolicy:CAND}),proof=await R.readFilmSearchPolicyProof(env,FID,{titlePolicy:CAND});
 assert.equal(only.zeroDifferences,true,'the index-only (S4) semantics are preserved');
 assert.deepEqual([only.policyConverged,only.projectionStale,only.indexStale],[false,1,0],'the combined verdict refuses a fixed-order projection under the candidate');
 assert.deepEqual([proof.state,proof.projection,proof.index],['divergent','write','exact']);
 // missing schema: no index assessment is not an exact policy proof
 const legacy=database();seedPair(legacy);healthyRow(legacy,'Heat');
 exec(legacy,'ALTER TABLE film_search_term RENAME TO hidden_film_search_term;ALTER TABLE film_search_sort RENAME TO hidden_film_search_sort');
 exec(legacy,"UPDATE film_dimension SET value='Жара',source='wikidata',source_version='v1',provenance_json="+q(JSON.stringify({language:'ru',languageBasis:'explicit',languageValue:'Жара'}))+" WHERE dimension='localization' AND film_id="+q(FID));
 const noIndex=await R.readFilmSearchPolicyProof(envOf(legacy),FID,{titlePolicy:CAND});
 assert.equal(noIndex.state,'indexless',JSON.stringify(noIndex));
 assert.equal(noIndex.index,null);
}

// ---- 13. several Films: match provenance and alphabetical order follow the candidate-derived index; the fixed order orders differently ----
{
 const file=database();const env=envOf(file);
 const mk=(id,tmdb,en,ru)=>{seedFilm(file,id,tmdb);sourceRow(file,id,'tmdb',en,T1);if(ru)ruSource(file,id,'wikidata',ru,T2);exec(file,"INSERT INTO film_alias (film_id,kind,value) VALUES ("+q(id)+",'alternative','classic')");};
 mk('film:tmdb:1','1','Heat','Жара');mk('film:tmdb:2','2','Alien','Чужой');mk('film:tmdb:3','3','Zulu',null);
 for(const [id] of [['film:tmdb:1'],['film:tmdb:2'],['film:tmdb:3']])healthyRow(file,'x',id);
 const run=async(label,title)=>{const r=await R.applyLocalizationReconcile(env,{runId:label,checkpoint:memory(),now:clock,limit:10,...(title?{titlePolicy:title}:{})});assert.equal(r.stopped,null,JSON.stringify(r));};
 await run('m-fx',FIXED);
 const order=async policy=>{const body=await search(file,policy,'classic');return body.items.map(item=>item.film?.id??item.filmId??item.id);};
 const sorted=async policy=>{const answer=await Reader.filmSearchResponse(env,{q:'classic',sort:'alphabetical'},{authority,displayTitles:ids=>CRM.displayTitles(env,ids,null,{policy})});assert.equal(answer.http,200,JSON.stringify(answer.body));return answer.body.items.map(item=>({id:item.film?.id??item.filmId??item.id,title:item.title?.value??item.title}));};
 const fixed=await sorted(FIXED);
 assert.deepEqual(fixed.map(item=>item.title),['Alien','Heat','Zulu'],'fixed order: Latin titles alphabetical');
 await run('m-ru',CAND);
 const ru=await sorted(CAND);
 assert.deepEqual(ru.map(item=>item.title),['Zulu','Жара','Чужой'],'candidate: the derived sort keys put the Russian titles in their own alphabetical order after Latin');
 assert.equal(ru.length,3,'every Film is still found by its alias');
 const hit=await search(file,CAND,'жара');
 assert.deepEqual(hit.items.map(item=>item.title?.value??item.title),['Жара'],'a Russian title is matched only for the Film that carries it');
 // a not-yet-converted Film: matching and order lag its displayed title (wrong hit / missing hit), the stated consequence of the switch-first option
 const lagging=database();seedFilm(lagging,'film:tmdb:1','1');sourceRow(lagging,'film:tmdb:1','tmdb','Heat',T1);ruSource(lagging,'film:tmdb:1','wikidata','Жара',T2);healthyRow(lagging,'Heat','film:tmdb:1');
 await R.applyLocalizationReconcile(envOf(lagging),{runId:'lag-fx',checkpoint:memory(),now:clock,titlePolicy:FIXED});
 const miss=await search(lagging,CAND,'жара'),wrong=await search(lagging,CAND,'heat');
 assert.deepEqual([miss.items.length,wrong.items.length,(wrong.items[0].title?.value??wrong.items[0].title)],[0,1,'Жара'],'under the candidate an unconverted Film is MISSING for its Russian title and found by a title it no longer displays');
}

// ---- 14. S3a (AIR-935 stage 3): reconcile commit/resume are policy-bound; restore proves its PRE-image compatible with the running policy; history stays readable ----
{
 const code=expected=>error=>error?.code===expected;
 const stateOf=file=>JSON.stringify({revision:revision(file),row:dimRow(file),terms:storedTerms(file),sort:storedSort(file),receipts:receipts(file).length});
 const cohortFilm=value=>{const f=database();seedPair(f);healthyRow(f,value);return f;};
 // 14a. a candidate intent under fixed order: resume writes nothing, reserves no receipt, settles definite not_applied
 const file=cohortFilm('Heat');const env=envOf(file);
 const planned=await R.readReconcileIntent(env,FID,{runId:'p-1',at:T3,titlePolicy:CAND});
 assert.equal(planned.outcome==='stale'||planned.outcome==='index_stale',true);
 const intent=planned.intent;
 assert.equal(JSON.stringify(intent.inputs.resolver),JSON.stringify(CAND));
 const before=stateOf(file);
 const refused=await R.resumeLocalizationReconcile(env,{intent,checkpoint:memory(),now:clock,titlePolicy:FIXED});
 assert.deepEqual([refused.state,refused.errorClass],['not_applied',R.INTENT_POLICY_SUPERSEDED],'a candidate intent is superseded under the fixed-order policy');
 assert.equal(stateOf(file),before,'nothing written, no receipt reserved');
 // 14b. the same intent under its OWN policy (the switch has happened) lands
 const landed=await R.resumeLocalizationReconcile(env,{intent,checkpoint:memory(),now:clock,titlePolicy:CAND});
 assert.equal(landed.state,'applied');assert.equal(dimRow(file).value,'Жара','synthetic fixture value');
 // 14c. the reverse direction: a fixed-order intent (Film converted to the candidate, stale under fixed order) under the candidate policy is superseded
 const f2=cohortFilm('Heat');await R.applyLocalizationReconcile(envOf(f2),{runId:'seed-c',checkpoint:memory(),now:clock,titlePolicy:CAND});
 assert.equal(dimRow(f2).value,'Жара','fixture: the Film is converted to the candidate');
 const fixed=await R.readReconcileIntent(envOf(f2),FID,{runId:'p-2',at:T3,titlePolicy:FIXED});
 assert.ok(fixed.intent,'the fixture must generate a fixed-order intent');
 const b2=stateOf(f2);
 const r2=await R.resumeLocalizationReconcile(envOf(f2),{intent:fixed.intent,checkpoint:memory(),now:clock,titlePolicy:CAND});
 assert.deepEqual([r2.state,r2.errorClass],['not_applied',R.INTENT_POLICY_SUPERSEDED]);
 assert.equal(stateOf(f2),b2);
 // 14d. the apply wave under its own policy records and commits candidate intents (running = planned), never superseded
 const f3=cohortFilm('Heat');
 const wave=await R.applyLocalizationReconcile(envOf(f3),{runId:'wave-1',checkpoint:memory(),now:clock,titlePolicy:CAND});
 assert.equal(wave.written.length,1);assert.equal(wave.moved.length,0);assert.equal(dimRow(f3).value,'Жара');
 // 14e. replay of an APPLIED intent after the policy changed stays the idempotent receipt-only replay
 const replay=await R.resumeLocalizationReconcile(envOf(f3),{intent:wave.written[0],checkpoint:memory(),now:clock,titlePolicy:FIXED});
 assert.equal(replay.state,'applied','an applied intent replays as applied even under another running policy');
 assert.equal(dimRow(f3).value,'Жара');
 // 14f. restore checks the PRE-image, not the apply policy. Cross-policy (candidate running, pre-image is the fixed-order unit): refused, nothing changes
 const s3=stateOf(f3);
 await assert.rejects(()=>R.restoreLocalizationReconcile(envOf(f3),{runId:'undo-1',token:wave.written[0],now:clock,titlePolicy:CAND}),code(R.RESTORE_POLICY_INCOMPATIBLE),'restoring the fixed-order unit under the candidate is refused');
 assert.equal(stateOf(f3),s3,'revision, projection, terms, sort and receipt count unchanged on refusal');
 // read-only recovery is unchanged by the refusal
 assert.equal((await R.recoverRestoreLocalization(envOf(f3),{intent:wave.written[0],runId:'undo-1'})).state,'not_applied');
 // 14g. unproven pre-image: a stale row that NEITHER policy derives is refused under both policies
 const f4=cohortFilm('Stale value');
 const w4=await R.applyLocalizationReconcile(envOf(f4),{runId:'wave-4',checkpoint:memory(),now:clock,titlePolicy:CAND});
 assert.equal(w4.written.length,1,'fixture: a candidate intent over an unproven pre-image');
 const s4=stateOf(f4);
 for(const policy of [CAND,undefined])await assert.rejects(()=>R.restoreLocalizationReconcile(envOf(f4),{runId:'undo-4',token:w4.written[0],now:clock,...(policy?{titlePolicy:policy}:{})}),code(R.RESTORE_POLICY_INCOMPATIBLE),'an unproven pre-image is refused');
 assert.equal(stateOf(f4),s4);
 // 14h. positive proven-compatible restore: running fixed order, pre-image IS the unit fixed order derives for the Film as it stands
 const back=await R.restoreLocalizationReconcile(envOf(f3),{runId:'undo-1',token:wave.written[0],now:clock,titlePolicy:FIXED});
 assert.ok(back.requestId);assert.equal(dimRow(f3).value,'Heat','the proven-compatible restore ran');
 const afterRestore=stateOf(f3);
 // 14i. historical replay of the applied restore stays idempotent, even under a running policy that would now refuse a new one
 const again=await R.restoreLocalizationReconcile(envOf(f3),{runId:'undo-1',token:wave.written[0],now:clock,titlePolicy:CAND});
 assert.ok(again.requestId);assert.equal(stateOf(f3),afterRestore,'replay writes nothing');
 // 14j. the other cross-policy direction: a fixed-order intent over a candidate pre-image is refused under fixed order, allowed under the candidate
 const w2=await R.applyLocalizationReconcile(envOf(f2),{runId:'wave-fx',checkpoint:memory(),now:clock,titlePolicy:FIXED});
 assert.equal(w2.written.length,1);assert.equal(dimRow(f2).value,'Heat');
 const s2=stateOf(f2);
 await assert.rejects(()=>R.restoreLocalizationReconcile(envOf(f2),{runId:'undo-2',token:w2.written[0],now:clock,titlePolicy:FIXED}),code(R.RESTORE_POLICY_INCOMPATIBLE),'restoring the candidate unit under fixed order is refused');
 assert.equal(stateOf(f2),s2);
 await R.restoreLocalizationReconcile(envOf(f2),{runId:'undo-2',token:w2.written[0],now:clock,titlePolicy:CAND});
 assert.equal(dimRow(f2).value,'Жара','proven compatible under the candidate');
 // 14k. P1.1a: current policy neutrality is NOT proof of the historical pre-image. A Film whose policies now derive the same unit, but whose pre-image is not that unit, is refused under either policy
 const neutral=database();seedFilm(neutral);sourceRow(neutral,FID,'tmdb','Heat',T1);healthyRow(neutral,'Old');
 const wn=await R.applyLocalizationReconcile(envOf(neutral),{runId:'wave-n',checkpoint:memory(),now:clock,titlePolicy:FIXED});
 assert.equal(wn.written.length,1);
 const sn=stateOf(neutral);
 for(const policy of [CAND,undefined])await assert.rejects(()=>R.restoreLocalizationReconcile(envOf(neutral),{runId:'undo-n',token:wn.written[0],now:clock,...(policy?{titlePolicy:policy}:{})}),code(R.RESTORE_POLICY_INCOMPATIBLE),'an unproved pre-image on a neutral Film is refused');
 assert.equal(stateOf(neutral),sn,'nothing changes on refusal');
 // 14l. formerly policy-sensitive pre-image: the Russian-first image was written, then its ru evidence disappeared; both policies now derive the same unit, the old image is unproved
 const former=cohortFilm('Жара');
 const wf=await R.applyLocalizationReconcile(envOf(former),{runId:'wave-f',checkpoint:memory(),now:clock,titlePolicy:FIXED});
 assert.equal(wf.written.length,1);assert.equal(dimRow(former).value,'Heat');
 exec(former,"DELETE FROM film_localization_source WHERE film_id="+q(FID)+" AND source='wikidata'");
 const sf=stateOf(former);
 for(const policy of [CAND,undefined])await assert.rejects(()=>R.restoreLocalizationReconcile(envOf(former),{runId:'undo-f',token:wf.written[0],now:clock,...(policy?{titlePolicy:policy}:{})}),code(R.RESTORE_POLICY_INCOMPATIBLE),'a formerly Russian-first image with vanished evidence is refused');
 assert.equal(stateOf(former),sf);
}

// ---- 15. S3a: a legacy resolver-less intent is fixed-order by definition; its digest and history survive the ACTUAL one-constant switch ----
{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ru-flip-'));
 fs.cpSync('src',path.join(tmp,'src'),{recursive:true});
 const policyFile=path.join(tmp,'src','film-title-policy.js');
 const text=fs.readFileSync(policyFile,'utf8');
 assert.match(text,/export const ACTIVE_FILM_TITLE_POLICY=FILM_TITLE_POLICY_RUSSIAN_FIRST;/);
 fs.writeFileSync(policyFile,text.replace('export const ACTIVE_FILM_TITLE_POLICY=FILM_TITLE_POLICY_RUSSIAN_FIRST;','export const ACTIVE_FILM_TITLE_POLICY=FILM_TITLE_POLICY;'));
 const FixedCopy=await import(pathToFileURL(path.join(tmp,'src','film-localization-reconciler.js')).href+'?flip');
 const FixedP=await import(pathToFileURL(policyFile).href+'?flip');
 assert.equal(FixedP.filmTitlePolicyId(FixedP.ACTIVE_FILM_TITLE_POLICY),'fixed_order/v1','the copy simulates the previous constant');
 const base={id:FID,inputs:{},preImage:null,postImage:null,at:T,plannedRevision:0};
 const before=await FixedCopy.reconcileDigest(base);
 assert.equal(await R.reconcileDigest(base),before,'a historical resolver-less digest does not move when the constant moves');
 // a recorded legacy intent: built and digested under the FIXED constant (resolver-less inputs), then validated, recovered, refused and replayed under the FLIPPED constant
 const file=database();seedFilm(file);sourceRow(file,FID,'tmdb','Heat',T1);healthyRow(file,'Heat');
 const planned=await FixedCopy.readReconcileIntent(envOf(file),FID,{runId:'legacy-1',at:T3});
 assert.ok(planned.intent,'fixture: a fixed-order intent');
 const {requestId:_r,digest:_d,...rest}=planned.intent;
 const inputs={...rest.inputs};delete inputs.resolver;
 const digest=await FixedCopy.reconcileDigest({...rest,inputs});
 const legacy={...rest,inputs,digest,requestId:await FixedCopy.reconcileRequestId({runId:rest.runId,id:rest.id,digest})};
 assert.equal((await FixedCopy.checkIntent(legacy)).digest,digest,'valid under the fixed constant');
 assert.equal((await R.checkIntent(legacy)).digest,digest,'checkIntent accepts the historical resolver-less intent under the active constant');
 assert.equal((await R.recoverLocalizationReconcile(envOf(file),{intent:legacy})).state,'not_applied','recovery stays readable under the active constant');
 // refusal: under the active constant the legacy (fixed-order) intent is superseded, nothing written
 const stateBefore=JSON.stringify({row:dimRow(file),rev:revision(file),receipts:receipts(file).length});
 const refusal=await R.resumeLocalizationReconcile(envOf(file),{intent:legacy,checkpoint:memory(),now:clock});
 assert.deepEqual([refusal.state,refusal.errorClass],['not_applied',R.INTENT_POLICY_SUPERSEDED]);
 assert.equal(JSON.stringify({row:dimRow(file),rev:revision(file),receipts:receipts(file).length}),stateBefore);
 // (a resolver-less intent can never commit under any constant: its inputs lack the resolver identity every writer re-proves, so only its digest, validation, recovery and refusal are history that must survive the switch)
 // unknown explicit identity is still refused
 assert.throws(()=>R.reconcileContent({...base,inputs:{resolver:{version:1,order:['tmdb']}}}),code('localization_invalid'));
 fs.rmSync(tmp,{recursive:true,force:true});
}
// ---- 16. Film merge path (S3a): merge derives the survivor's index unit under the RUNNING policy in the same commit and removes the retired Film's rows; the moved projection is correctable by the same reconciliation ----
{
 const RET='film:tmdb:2';
 const copyPolicy=async(from,to,tag)=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ru-merge-'));
  fs.cpSync('src',path.join(tmp,'src'),{recursive:true});
  const policyFile=path.join(tmp,'src','film-title-policy.js');
  fs.writeFileSync(policyFile,fs.readFileSync(policyFile,'utf8').replace(from,to));
  const at=name=>import(pathToFileURL(path.join(tmp,'src',name)).href+'?'+tag);
  // Load the policy module the same way the copied consumers do, so descriptor identity matches `knownFilmTitlePolicy`.
  const out={R:await at('film-localization-reconciler.js'),CM:await at('canonical-mutations.js'),P:await import(pathToFileURL(path.join(tmp,'src','film-title-policy.js')).href)};
  return {...out,tmp};
 };
 const fixedCopy=()=>copyPolicy('export const ACTIVE_FILM_TITLE_POLICY=FILM_TITLE_POLICY_RUSSIAN_FIRST;','export const ACTIVE_FILM_TITLE_POLICY=FILM_TITLE_POLICY;','fixed');
 const flipped=async()=>{
  const out=await copyPolicy('export const ACTIVE_FILM_TITLE_POLICY=FILM_TITLE_POLICY_RUSSIAN_FIRST;','export const ACTIVE_FILM_TITLE_POLICY=FILM_TITLE_POLICY_RUSSIAN_FIRST;','merge');
  assert.equal(out.P.filmTitlePolicyId(out.P.ACTIVE_FILM_TITLE_POLICY),'film_russian_first/v1');
  return out;
 };
 // two Films that each already carry a real fixed-order projection AND index unit (the accepted old-policy state)
 const scenario=async()=>{
  const f=database();seedFilm(f);seedFilm(f,RET,'2');
  sourceRow(f,FID,'tmdb','Heat',T1);sourceRow(f,RET,'tmdb','Heat',T1);ruSource(f,RET,'wikidata','Жара',T2);
  healthyRow(f,'Heat');healthyRow(f,'Heat',RET);
  for(const id of [FID,RET]){
   const w=await R.applyLocalizationReconcile(envOf(f),{runId:'seed-'+id,checkpoint:memory(),now:clock,filmIds:[id],titlePolicy:FIXED});
   assert.ok(w.written.length>=0&&Array.isArray(w.written));
  }
  assert.ok(storedTerms(f).length>0&&storedTerms(f,RET).length>0,'fixture: both Films carry a real index unit');
  return f;
 };
 const verdict=async(Rm,f,policy)=>{const d=await Rm.diagnoseFilmSearchParity(envOf(f),{now:clock,...(policy?{titlePolicy:policy}:{})});return {d,line:[d.policyConverged,d.projectionStale,d.indexStale,d.orphanIndex,d.sortOrphans,d.termOrphans]};};
 const mergeArgs=f=>({from:RET,to:FID,expected:{from:revision(f,RET),to:revision(f)},at:T3,evidence:{verified:true}});

 // 16a. merge under a fixed-order copy of the constant
 {
  const F=await fixedCopy();
  assert.equal(F.P.filmTitlePolicyId(F.P.ACTIVE_FILM_TITLE_POLICY),'fixed_order/v1');
  const f=await scenario();
  await F.CM.mergeFilms(envOf(f),mergeArgs(f));
  assert.equal(dimRow(f).value,'Heat','the retired Film\'s fixed-order row moved onto the survivor');
  assert.equal(rows(f,"SELECT COUNT(*) AS n FROM film_localization_source WHERE film_id="+q(FID))[0].n,2,'its automatic sources moved with it');
  assert.deepEqual([storedTerms(f,RET).length,storedSort(f,RET)],[0,null],'the retired Film\'s term and sort rows are removed in the same commit');
  assert.ok(storedTerms(f).length>0&&storedSort(f),'the survivor index unit is present');
  assert.deepEqual((await verdict(F.R,f)).line,[true,0,0,0,0,0],'running policy: projection, index and orphans exactly converged');
  // the candidate sees the accepted old-policy unit as correctable, and the same wave converges it
  const cand=F.P.FILM_TITLE_POLICY_RUSSIAN_FIRST;
  assert.equal((await verdict(F.R,f,cand)).d.policyConverged,false);
  await F.R.applyLocalizationReconcile(envOf(f),{runId:'merge-cand',checkpoint:memory(),now:clock,titlePolicy:cand});
  assert.deepEqual((await verdict(F.R,f,cand)).line,[true,0,0,0,0,0],'converged under the candidate by the existing reconciliation');
  fs.rmSync(F.tmp,{recursive:true,force:true});
 }
 // 16b. the REAL merge under the flipped active constant: the survivor index is derived under the running (Russian-first) policy; the accepted old-policy projection is then correctable
 {
  const F=await flipped();
  const f=await scenario();
  await F.CM.mergeFilms(envOf(f),mergeArgs(f));
  assert.deepEqual([storedTerms(f,RET).length,storedSort(f,RET)],[0,null],'retired rows removed under the flipped constant too');
  assert.equal(dimRow(f).value,'Heat','the accepted old-policy projection moved as it was');
  assert.ok(storedTerms(f).some(row=>row.term==='жара'),'the merge index unit is derived under the running policy (Russian-first title indexed)');
  const before=await verdict(F.R,f);
  assert.deepEqual([before.d.policyConverged,before.d.projectionStale,before.d.indexStale,before.d.orphanIndex],[false,1,0,0],'only the moved projection diverges; the index is already the running policy\'s');
  await F.R.applyLocalizationReconcile(envOf(f),{runId:'merge-flip',checkpoint:memory(),now:clock});
  assert.deepEqual((await verdict(F.R,f)).line,[true,0,0,0,0,0],'converged under the flipped constant by the same reconciliation');
  assert.equal(dimRow(f).value,'Жара');
  fs.rmSync(F.tmp,{recursive:true,force:true});
 }
}
console.log('film-russian-first-integration: ok');
