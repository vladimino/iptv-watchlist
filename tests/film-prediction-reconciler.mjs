// AIR-884 (ADR 0245 node P4): offline proof of the comparator and the dry-run reconciler (src/film-prediction-reconciler.js). No production, no R2, no network, no model, no clock.
// 1. The P0 comparator and identity cases run through an ADAPTER over the real code (never the oracle). 2. Properties (order invariance, strict partial order, maxima, no timestamp or stored-assessment
// influence). 3. Holder-level dry run: attribution, parity, same content / new generation, typed unavailable. 4. Control-state mapping. 5. Corpus: isolation, bounded memory, reproducible manifest.
// 6. The rows go through the REAL migration 0064 schema and the P2 repository inside a sqlite D1 stand-in (test-only write; the reconciler itself has no write path).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as Rec from '../src/film-prediction-reconciler.js';
import * as R from '../src/film-prediction-repository.js';
import {canonicalJson} from '../src/catalog-enrichment-plan.js';
import {sha256Hex} from '../src/sha256-sync.js';
import {BASIS_VERSION} from '../src/prediction-model-input.js';
import {d1Standin} from './d1-standin.mjs';
import {migrated,sql} from './prediction-d1-flow-lib.mjs';
import * as P0 from './prediction-p0/index.mjs';
import {assess,fingerprintFixture,legacyFingerprint} from './prediction-p0/assessor.mjs';
import {candidate,reconcile as oracleReconcile,randomCandidates} from './prediction-p0/comparator.mjs';
import {resolveKey,IDENTITY_INDEX,OUTBREAK,holder,version,generation} from './prediction-p0/identity.mjs';

const resolve=key=>resolveKey(key,IDENTITY_INDEX);
const cmp=candidates=>Rec.compareCandidates(candidates,{assess});
const idsOf=result=>result.records.map(r=>r.id+':'+r.reason).join(',');
const RICH=label=>fingerprintFixture({label,supported:10,unknown:1,notApplicable:2});

// ---- 1. the P0 cases through an adapter over the REAL code ---------------------------------------------------------------------------------------------------------------------------------------
{
 const adapter={
  name:'p4-real',
  resolveKey:key=>resolve(key),
  reconcile:candidates=>cmp(candidates),
  reconcileFilm:scenario=>Rec.reconcileHolders({film:scenario.film,holders:scenario.holders.map(h=>({...h,versions:h.versions.map(v=>({...v,compatible:true,integrity:'ok',predictionPromptVersion:1,tasteProfileHash:'profile-a'}))}))},{resolve,assess}),
 };
 const report=await P0.runCases(adapter,{only:c=>c.id.startsWith('comparator:')||c.id.startsWith('identity:')});
 assert.equal(report.summary.fail,0,JSON.stringify(report.results.filter(r=>r.status===P0.STATUS.FAIL),null,1));
 const ran=report.results.filter(r=>r.status===P0.STATUS.PASS).length;
 assert.ok(ran>=30,'comparator and identity cases ran and passed ('+ran+')');
 assert.equal(report.results.filter(r=>r.status===P0.STATUS.NOT_DELIVERED).length,0,'every selected case has its capability');
}

// ---- 2. properties --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
{
 const random=P0.rng(884);
 let sets=0,disagreements=0;
 for(let round=0;round<300;round++){
  const set=randomCandidates(random,1+random.int(7));
  const base=cmp(set);
  assert.equal(JSON.stringify(cmp(random.shuffle(set))),JSON.stringify(base),'order invariance, round '+round);
  const oracle=oracleReconcile(set);
  // the real comparator and the P0 oracle agree on the outcome, the chosen version and every lineage reason (the oracle only differs in how it names a tie rule)
  if(oracle.outcome!==base.outcome||oracle.chosen!==base.chosen||oracle.records.map(r=>r.id+':'+r.reason).join()!==idsOf(base))disagreements++;
  // every record exists exactly once, the maxima are not dominated by anything, the chosen binds its OWN generation
  assert.equal(base.records.length,set.length);
  assert.equal(new Set(base.records.map(r=>r.id)).size,set.length);
  if(base.chosen){const c=set.find(x=>x.id===base.chosen);assert.equal(base.pointer.predictionVersion,c.versionId);assert.equal(base.pointer.fingerprintGeneration,c.generationId);}
  else assert.equal(base.pointer,null);
  sets++;
 }
 assert.equal(disagreements,0,'the real comparator agrees with the P0 oracle on '+sets+' random sets');
}

// every permutation of the N-candidate scenarios gives the same answer (N up to 5)
{
 const mk=(id,s,u,n,outcome,extra={})=>candidate({id,outcome,text:id,fingerprint:fingerprintFixture({label:id,supported:s,unknown:u,notApplicable:n}),...extra});
 const high={predictedRating:4,probability4Plus:.7,confidence:'high'},low={predictedRating:2,probability4Plus:.2,confidence:'low'},mid={predictedRating:3,probability4Plus:.4,confidence:'medium'};
 const sets=[
  [mk('a',9,4,0,high),mk('b',5,0,8,low),mk('c',6,7,0,mid),mk('d',12,1,0,high),mk('e',2,11,0,low)],
  [mk('a',9,4,0,high),mk('b',5,0,8,high),mk('c',6,7,0,high),mk('d',1,12,0,high),mk('e',9,4,0,high,{cls:{predictionPromptVersion:2}})],
  [mk('a',9,4,0,high,{compatible:false}),mk('b',5,0,8,low,{compatible:false}),mk('c',6,7,0,mid,{integrity:'hash_mismatch'}),mk('d',1,12,0,high,{compatible:false})],
 ];
 const permute=list=>list.length<=1?[list]:list.flatMap((x,at)=>permute([...list.slice(0,at),...list.slice(at+1)]).map(rest=>[x,...rest]));
 for(const set of sets){
  const base=JSON.stringify(cmp(set));
  for(const order of permute(set))assert.equal(JSON.stringify(cmp(order)),base);
 }
}

// no timestamp, text length, rating, self-reported confidence or STORED assessment decides; a stored confidenceAssessment is never trusted as input
{
 const plain=[candidate({id:'a',text:'a',fingerprint:RICH('x')}),candidate({id:'b',text:'b',fingerprint:RICH('x')})];
 const noisy=plain.map((c,at)=>({...c,generatedAt:at?'2026-12-09T00:00:00.000Z':'2020-01-01T00:00:00.000Z',text:'x'.repeat(at?5000:1),confidenceAssessment:{status:'evidenced',level:at?'high':'low',coverage:{keyApplicable:13,keySupported:13,mechanicsSupported:9}},fingerprint:{...c.fingerprint,confidenceAssessment:{level:'high',status:'evidenced'}}}));
 assert.equal(JSON.stringify(cmp(noisy).records.map(r=>[r.id,r.reason])),JSON.stringify(cmp(plain).records.map(r=>[r.id,r.reason])));
 assert.equal(cmp(noisy).tieRule,'operational_tie');
 const stored=candidate({id:'s',fingerprint:legacyFingerprint('s')}),claim={...stored,confidenceAssessment:{status:'evidenced',level:'high'}};
 assert.deepEqual(Rec.qualityVectorOf(claim.fingerprint,assess),Rec.qualityVectorOf(stored.fingerprint,assess));
 assert.equal(Rec.qualityVectorOf(stored.fingerprint,assess).status,'legacy');
 assert.equal(Rec.qualityVectorOf(null,assess).status,'legacy','a missing evidence map is legacy');
 assert.equal(Rec.qualityVectorOf(RICH('r'),()=>{throw new Error('boom');}).status,'legacy','an unusable map never throws into a decision');
}

// invalid input is a typed error, never a guess
{
 assert.throws(()=>Rec.compareCandidates([candidate({id:'a'})],{}),e=>e.code==='assessor_unavailable');
 assert.throws(()=>cmp([{id:'a'}]),e=>e.code==='invalid_candidate');
 assert.throws(()=>cmp([candidate({id:'a'}),candidate({id:'a'})]),e=>e.code==='invalid_candidate');
 assert.throws(()=>cmp(null),e=>e.code==='invalid_candidate');
 assert.deepEqual(cmp([]).outcome,'unproven');
 // the declared evidence of an assessment is an enum and counts only; a model_knowledge item, metadata and a bare URL without access count as none
 assert.deepEqual(Rec.declaredEvidenceOf(null),{bestAccess:'none',distinctSources:0,assessment:'missing'});
 assert.deepEqual(Rec.declaredEvidenceOf({note:'old'}),{bestAccess:'none',distinctSources:0,assessment:'legacy'});
 assert.deepEqual(Rec.declaredEvidenceOf({sources:[{kind:'model_knowledge',ref:'model_knowledge'},{kind:'metadata',ref:'metadata:synopsis'},{kind:'web_research',ref:'https://a.example/x'}]}),{bestAccess:'none',distinctSources:0,assessment:'reported'});
 assert.deepEqual(Rec.declaredEvidenceOf({sources:[{kind:'web_research',ref:'https://a.example/x',access:'search_snippet'},{kind:'web_research',ref:'https://b.example/y',access:'full_text'},{kind:'web_research',ref:'https://b.example/y',access:'partial_text'}]}),{bestAccess:'full_text',distinctSources:2,assessment:'reported'});
}

// ---- 3. holder-level dry run --------------------------------------------------------------------------------------------------------------------------------------------------------------------
const ok=v=>({...v,compatible:true,integrity:'ok',predictionPromptVersion:1,tasteProfileHash:'profile-a'});
const holders=list=>list.map(h=>({...h,versions:h.versions.map(ok)}));
const GA=generation({eventId:'ev-a',content:'c1',generatedAt:'2026-10-01T10:00:00.000Z'});
const GB=generation({eventId:'ev-b',content:'c1',generatedAt:'2026-11-01T10:00:00.000Z'});
{
 // same content under a new generation: the identical body under two spellings, two generation occurrences of one content row; both occurrences are kept
 const body={predictedRating:3.5,probability4Plus:.45,confidence:'medium'};
 const v1=version({outcome:body,text:'same',boundGeneration:'ev-a',fingerprint:RICH('x')}),v2=version({outcome:body,text:'same',boundGeneration:'ev-b',fingerprint:RICH('x')});
 assert.equal(v1.versionId,v2.versionId);
 const out=Rec.reconcileHolders({film:OUTBREAK.filmId,holders:holders([holder('tmdb_6950',[v1],[GA]),holder('21io',[v2],[GB])])},{resolve,assess});
 assert.equal(out.result.outcome,'chosen');assert.equal(out.result.tieRule,'operational_tie');assert.equal(out.result.pointer.fingerprintGeneration,'ev-b','the lowest holder key (21io) breaks an exact tie, and its ORIGINAL generation is bound');
 assert.deepEqual(out.accounting,{predictionVersions:2,fingerprintGenerations:2,contentRows:1});
 assert.deepEqual(out.records.filter(r=>r.kind==='generation').map(r=>r.holder+':'+r.classification).sort(),['21io:bound','tmdb_6950:lineage'],'no generation is lost or merged');
 assert.equal(out.records.length,4);assert.equal(out.generated,0);assert.equal(out.adopted,1);
}
{
 // missing evidence is typed and never guessed: no compatibility verdict makes the Film `unavailable`; nothing is chosen, every version is still accounted for
 const v=version({text:'x',boundGeneration:'ev-a',fingerprint:RICH('x')});
 const out=Rec.reconcileHolders({film:OUTBREAK.filmId,holders:[holder('tmdb_6950',[{...v,integrity:'ok'}],[GA])]},{resolve,assess});
 assert.equal(out.result.outcome,'unavailable');assert.equal(out.result.chosen,null);assert.equal(out.result.pointer,null);assert.equal(out.adopted,0);
 assert.deepEqual(out.records.map(r=>r.kind+':'+r.classification).sort(),['generation:lineage','prediction:unavailable']);
 // a version whose integrity is not proven (no verification, a missing generation) is `unproven` and cannot win
 const unverified=Rec.reconcileHolders({film:OUTBREAK.filmId,holders:[holder('tmdb_6950',[{...v,compatible:true,predictionPromptVersion:1,tasteProfileHash:'p'}],[GA])]},{resolve,assess});
 assert.equal(unverified.result.outcome,'unproven');assert.equal(unverified.records.find(r=>r.kind==='prediction').classification,'unproven');
 const nogen=Rec.reconcileHolders({film:OUTBREAK.filmId,holders:holders([holder('tmdb_6950',[version({text:'x',boundGeneration:'ev-zzz',fingerprint:RICH('x')})],[GA])])},{resolve,assess});
 assert.equal(nogen.result.outcome,'unproven');
 // a resolver that throws fences the holder instead of crashing the Film
 const crashed=Rec.reconcileHolders({film:OUTBREAK.filmId,holders:holders([holder('tmdb_6950',[version({text:'x',boundGeneration:'ev-a',fingerprint:RICH('x')})],[GA])])},{resolve:()=>{throw new Error('x');},assess});
 assert.equal(crashed.records[0].classification,'fenced:identity_unproven');
 // a holder that resolves to ANOTHER film (stale owner) is fenced for this Film and never adopted
 const stale=Rec.reconcileHolders({film:'film:tmdb:1100',holders:holders([holder('tmdb_6950',[version({text:'x',boundGeneration:'ev-a',fingerprint:RICH('x')})],[GA])])},{resolve,assess});
 assert.equal(stale.records[0].classification,'fenced:other_film');assert.equal(stale.adopted,0);
}
{
 // a stale-only holder set stays stale, enters refresh and is never promoted; compatible beats stale
 const a=version({outcome:{predictedRating:4,probability4Plus:.7,confidence:'high'},text:'a',boundGeneration:'ev-a',fingerprint:RICH('a')}),b=version({outcome:{predictedRating:2,probability4Plus:.2,confidence:'low'},text:'b',boundGeneration:'ev-b',fingerprint:fingerprintFixture({label:'b',supported:1})});
 const stale=Rec.reconcileHolders({film:OUTBREAK.filmId,holders:[holder('tmdb_6950',[{...ok(a),compatible:false}],[GA]),holder('21io',[{...ok(b),compatible:false}],[GB])]},{resolve,assess});
 assert.equal(stale.result.refresh,true);
 const mixed=Rec.reconcileHolders({film:OUTBREAK.filmId,holders:[holder('tmdb_6950',[{...ok(a),compatible:false}],[GA]),holder('21io',[ok(b)],[GB])]},{resolve,assess});
 assert.equal(mixed.result.refresh,false);assert.equal(mixed.records.find(r=>r.holder==='tmdb_6950'&&r.kind==='prediction').classification,'stale_vs_compatible');
}

// ---- 4. retry or hold, recovery intents and revisions keyed by a historical key -----------------------------------------------------------------------------------------------------------------
{
 const entries=[{key:'tmdb_6950',record:{attempts:2,kind:'x'}},{key:'21io',record:{kind:'x',attempts:2}},{key:'tmdb_1100',record:{attempts:1}},{key:'ab12',record:{attempts:3}},{key:'zz99',record:{attempts:1}},{key:'tmdb_123',record:{attempts:1}}];
 const out=Rec.mapControlRecords(entries,{resolve});
 assert.deepEqual(out.mapped.map(m=>[m.filmId,m.sourceKeys]),[['film:tmdb:124',['tmdb_123']],[OUTBREAK.filmId,['21io','tmdb_6950']]],'equal records of two spellings collapse; a redirect maps to the survivor');
 assert.deepEqual(out.ambiguous.map(a=>[a.filmId,a.sources.map(s=>s.key)]),[['film:tmdb:1100',['ab12','tmdb_1100']]],'differing records are reported with every source, no timestamp-only winner');
 assert.deepEqual(out.fenced,[{key:'zz99',fence:'identity_unproven'}]);
 assert.equal(JSON.stringify(Rec.mapControlRecords([...entries].reverse(),{resolve})),JSON.stringify(out),'input order does not matter');
}

// ---- 5. corpus: isolation, bounded memory, reproducible manifest ----------------------------------------------------------------------------------------------------------------------------------
{
 const filmOf=n=>({film:OUTBREAK.filmId,holders:holders([holder('tmdb_6950',[version({outcome:{predictedRating:3.5,probability4Plus:.45,confidence:'medium'},text:'t'+n,boundGeneration:'ev-a',fingerprint:RICH('x'+n)})],[GA]),holder('21io',[version({outcome:{predictedRating:3.5,probability4Plus:.45,confidence:'medium'},text:'u'+n,boundGeneration:'ev-b',fingerprint:RICH('y'+n)})],[GB])])});
 const corpus=count=>({[Symbol.iterator]:function*(){for(let n=0;n<count;n++)yield filmOf(n%7);}});
 const small=await Rec.reconcileCorpus(corpus(20),{resolve,assess}),large=await Rec.reconcileCorpus(corpus(2000),{resolve,assess});
 assert.equal(small.films,20);assert.equal(large.films,2000);assert.equal(large.unaccounted,0);
 assert.equal(JSON.stringify(Object.keys(large.classifications).sort()),JSON.stringify(Object.keys(small.classifications).sort()),'the report size does not grow with the number of Films');
 assert.equal(large.classifications['prediction:chosen'],2000);assert.equal(large.classifications['prediction:reconciled_equivalent'],2000);
 assert.equal(large.predictionVersions,4000);assert.equal(large.fingerprintGenerations,4000);
 assert.equal((await Rec.reconcileCorpus(corpus(20),{resolve,assess})).manifestDigest,small.manifestDigest,'the manifest is reproducible');
 const changed=await Rec.reconcileCorpus((function*(){for(let n=0;n<20;n++)yield n===9?filmOf(8):filmOf(n%7);})(),{resolve,assess});
 assert.notEqual(changed.manifestDigest,small.manifestDigest,'one changed Film changes the digest');
 // the corpus is consumed lazily, one Film at a time (an async source works the same way)
 let alive=0,peak=0;
 const lazy=(async function*(){for(let n=0;n<50;n++){alive++;peak=Math.max(peak,alive);yield filmOf(n%3);}})();
 await Rec.reconcileCorpus(lazy,{resolve,assess,onFilm:async()=>{alive--;}});
 assert.equal(peak,1,'at most one Film is held at a time');
 // per-Film isolation: a malformed Film is `unavailable` and the others are unaffected
 const mixed=[filmOf(1),{film:OUTBREAK.filmId,holders:[{key:'tmdb_6950'}]},filmOf(2),null];
 const isolated=await Rec.reconcileCorpus(mixed,{resolve,assess});
 assert.equal(isolated.films,4);assert.equal(isolated.outcomes.chosen,2);assert.equal(isolated.outcomes.unavailable,2);assert.equal(isolated.errors.unexpected_error,2);
 const alone=await Rec.reconcileCorpus([filmOf(1)],{resolve,assess});
 assert.equal(isolated.classifications['prediction:chosen'],2);assert.equal(alone.classifications['prediction:chosen'],1);
 // exact counts and digests by version and generation come from the stored facts
 assert.equal(large.byVersion.chosen,2000);assert.equal(large.byVersion.reconciled_equivalent,2000);
 assert.ok(Object.keys(large.byGeneration).every(key=>/^schema\d+\|prompt\d+\|(bound|lineage)$/.test(key)));
 assert.equal(large.byGeneration['schema1|prompt1|bound'],2000);
}

// ---- 6. the real migration 0064 schema and the P2 repository ---------------------------------------------------------------------------------------------------------------------------------------
{
 const T='2026-12-09T10:00:00.000Z';
 let tick=0;const clock=()=>new Date(Date.parse(T)+(tick++)*1000).toISOString();
 const file=migrated();
 sql(file,"INSERT INTO film (id,contract_version,original_title,updated_at) VALUES ('film:1',1,'Film 1','"+T+"')");
 sql(file,"INSERT INTO prediction_lease (name,token,expires_at,document_json) VALUES ('runner','t',99999999999999,'{\"runId\":\"run1\",\"epoch\":1,\"submitGate\":{\"token\":\"tok\"}}')");
 const repo=R.createFilmPredictionRepository(d1Standin(file),{now:clock});
 const H=label=>sha256Hex('p4:'+label);
 const fence=()=>({control:{},lease:{runId:'run1',epoch:1,token:'tok'}});
 const basis=label=>({basis_version:BASIS_VERSION,year_state:'present',year_digest:H(label+':year'),year_digest_source:'field_row',runtime_state:'present',runtime_digest:H(label+':runtime'),runtime_digest_source:'field_row',synopsis_state:'present',synopsis_digest:H(label+':synopsis'),synopsis_digest_source:'value',
  genres_state:'missing',genres_digest:null,genres_digest_source:null,original_title_state:'present',original_title:'Original '+label,credits_state:'present',credits_signature:'director:p1|actor:p2',credits_people_version:1});
 const commit=async(label,content,outcome)=>{
  const fp=R.fingerprintIdentityOf({content,kind:'fixture',fingerprintSchemaVersion:1});
  const payload={...outcome,tasteProfileVersion:1,tasteProfileHash:H('profile'),fingerprintPromptVersion:1,predictionPromptVersion:1,runId:'run1',trigger:'manual',generatedAt:T,label,filmId:'film:1',fingerprintHash:fp.fingerprintHash,fingerprintSchemaVersion:1};
  const versionId=R.versionIdOf(payload);
  const current=(await repo.readCurrent(['film:1']))['film:1'];
  const result=await repo.commitVersion({filmId:'film:1',expected:R.expectedFromOutcome(current),
   version:{versionId,payloadJson:canonicalJson(payload),predictedRating:outcome.predictedRating,probability4Plus:outcome.probability4Plus,confidence:outcome.confidence,profileVersion:1,profileHash:H('profile'),predictionPromptVersion:1,runId:'run1',generatedAt:T},
   generation:{runId:'run1',inputDigest:'d-'+label,discriminator:0,...fp,schemaVersion:1,promptVersion:1,produced:'generated',generatedAt:T},basis:basis('v:'+label),generationBasis:basis('g:'+label),fence:fence()});
  assert.equal(result.ok,true,JSON.stringify(result));
  return {versionId,payload,generationEventId:result.generationEventId,fp};
 };
 assert.equal(Rec.versionIdOfPayload({a:1,b:[2]}),R.versionIdOf({a:1,b:[2]}),'the identity formula is the repository formula');
 const high={predictedRating:4,probability4Plus:.7,confidence:'high'},low={predictedRating:2,probability4Plus:.2,confidence:'low'};
 const first=await commit('one','c1',low),second=await commit('two','c2',high);
 // the stored facts become candidates: the integrity is VERIFIED against the stored payload, the generation is the one the version is bound to
 const facts=[['tmdb_6950',first,fingerprintFixture({label:'one',supported:1})],['21io',second,RICH('two')]];
 const holdersOf=facts.map(([key,f,fingerprint])=>({key,versions:[{versionId:f.versionId,outcome:{predictedRating:f.payload.predictedRating,probability4Plus:f.payload.probability4Plus,confidence:f.payload.confidence},boundGeneration:f.generationEventId,fingerprint,compatible:true,
  integrity:Rec.integrityOf({filmId:'film:1',versionId:f.versionId,payload:f.payload,generation:{eventId:f.generationEventId}}),predictionPromptVersion:1,tasteProfileHash:H('profile')}],
  generations:[{eventId:f.generationEventId,contentHash:f.fp.fingerprintHash,schema:1,prompt:1,produced:'generated',basis:'generated_with',generatedAt:T,invalidatedAt:null}]}));
 const out=Rec.reconcileHolders({film:'film:1',holders:holdersOf},{resolve:()=>({filmId:'film:1',fence:null}),assess});
 assert.equal(out.result.outcome,'chosen');assert.equal(out.result.pointer.predictionVersion,second.versionId,'the dominating, evidenced version wins');
 const rows=Rec.reconciliationRowsOf(out);
 assert.equal(rows.length,4,'one row per version and per generation occurrence');
 // integrity is verified, not claimed: a tampered body is unproven and cannot win
 assert.equal(Rec.integrityOf({filmId:'film:1',versionId:second.versionId,payload:{...second.payload,predictedRating:5},generation:{}}),'hash_mismatch');
 assert.equal(Rec.integrityOf({filmId:'film:2',versionId:second.versionId,payload:second.payload,generation:{}}),'foreign_film');
 assert.equal(Rec.integrityOf({filmId:'film:1',versionId:second.versionId,payload:second.payload,generation:null}),'missing_generation');
 // the repository accepts every row under the REAL schema constraints (foreign keys, checks); an exact replay writes nothing
 const expected=R.expectedFromOutcome((await repo.readCurrent(['film:1']))['film:1']);
 const written=await repo.recordReconciliation({filmId:'film:1',expected,rows,fence:fence()});
 assert.equal(written.ok,true,JSON.stringify(written));assert.equal(written.rows,4);
 assert.equal((await repo.recordReconciliation({filmId:'film:1',expected,rows,fence:fence()})).outcome,'replay');
 const stored=sql(file,'SELECT historical_key,kind,classification,reason,comparator_version FROM film_prediction_reconciliation ORDER BY historical_key,kind');
 assert.deepEqual(stored.map(r=>r.historical_key+':'+r.kind+':'+r.classification),['21io:fingerprint:chosen_current','21io:prediction:chosen_current','tmdb_6950:fingerprint:lineage','tmdb_6950:prediction:lineage']);
 assert.ok(stored.every(r=>r.comparator_version===Rec.COMPARATOR_VERSION));
 // pointer, versions and generations are untouched by recording evidence
 assert.equal(sql(file,'SELECT COUNT(*) n FROM film_prediction_version')[0].n,2);
 // the dry run itself never writes: it holds no database handle
 assert.equal(Object.keys(Rec).some(name=>/write|commit|persist|save|insert/i.test(name)),false);
}

// ---- 7. inert: nothing in the Worker closure imports the reconciler; it has no I/O ------------------------------------------------------------------------------------------------------------
{
 const source=fs.readFileSync('src/film-prediction-reconciler.js','utf8').replace(/\/\/.*$/gm,'');
 assert.doesNotMatch(source,/Date\.now\(|new Date\(|Math\.random\(|fetch\(|\.prepare\(|\.batch\(|process\.env|R2|crypto\.randomUUID/);
 assert.deepEqual([...source.matchAll(/^import .* from '(.*)';/gm)].map(m=>m[1]).sort(),['./catalog-enrichment-plan.js','./sha256-sync.js']);
 const importers=[];
 const walk=dir=>{for(const entry of fs.readdirSync(dir,{withFileTypes:true})){const file=path.join(dir,entry.name);if(entry.isDirectory())walk(file);else if(/\.(js|mjs)$/.test(entry.name)&&fs.readFileSync(file,'utf8').includes('film-prediction-reconciler'))importers.push(file);}};
 for(const dir of ['src','scripts','public'])if(fs.existsSync(dir))walk(dir);
 assert.deepEqual(importers.filter(f=>f!=='src/film-prediction-reconciler.js'&&f!=='scripts/test-classification.mjs'),[],'no runtime, script or page imports the dry-run reconciler');
 assert.ok(!fs.readFileSync('build.mjs','utf8').includes('film-prediction-reconciler'));
}
console.log('film-prediction-reconciler: ok');
