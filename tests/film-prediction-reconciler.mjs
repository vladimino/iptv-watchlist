import './tmp-scope.mjs'; // AIR-995: first import, see tests/tmp-scope.mjs
// AIR-884 (ADR 0245 node P4): offline proof of the comparator and the dry-run reconciler (src/film-prediction-reconciler.js). No production, no R2, no network, no model, no clock.
// 1. The P0 comparator and identity cases run through an ADAPTER over the real code (never the oracle). 2. Properties (order invariance, strict partial order, maxima, no timestamp or stored-assessment
// influence). 3. Holder-level dry run: attribution, parity, same content / new generation, typed unavailable. 4. Control-state mapping. 5. Corpus: isolation, bounded memory, reproducible manifest.
// 6. The rows go through the REAL migration 0064 schema and the P2 repository inside a sqlite D1 stand-in (test-only write; the reconciler itself has no write path).
import {assertBundleReachability} from './prediction-p17e-reachability.mjs';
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
// AIR-922 (shared with AIR-923): the fingerprint identity scheme is a bound field of the generation, exactly one formula is evaluated, no fallback
{
 const body={filmId:'film:1',moodLabels:['a'],evidence:{k:{v:1}}},{evidence:_e,...features}=body;
 const whole=sha256Hex(canonicalJson(body)),sep=sha256Hex(canonicalJson(features));
 assert.deepEqual([...Rec.FINGERPRINT_IDENTITY_SCHEMES],['separated_evidence','legacy_full_body']);
 assert.equal(Rec.fingerprintBodyIdentityOk(body,whole,'legacy_full_body'),true);assert.equal(Rec.fingerprintBodyIdentityOk({...body,evidence:{k:{v:2}}},whole,'legacy_full_body'),false);
 assert.equal(Rec.fingerprintBodyIdentityOk(body,whole),false,'the default scheme keeps the accepted separated-evidence contract');assert.equal(Rec.fingerprintBodyIdentityOk(body,sep),true);
 assert.equal(Rec.fingerprintBodyIdentityOk(body,sep,'legacy_full_body'),false);assert.equal(Rec.fingerprintBodyIdentityOk(body,whole,'nope'),false);
}
import {assess,fingerprintFixture,legacyFingerprint} from './prediction-p0/assessor.mjs';
import {candidate,reconcile as oracleReconcile,randomCandidates} from './prediction-p0/comparator.mjs';
import {resolveKey,IDENTITY_INDEX,OUTBREAK,holder,version,generation} from './prediction-p0/identity.mjs';

const resolve=key=>resolveKey(key,IDENTITY_INDEX);
const cmp=candidates=>Rec.compareCandidates(candidates,{assess});
const idsOf=result=>result.records.map(r=>r.id+':'+r.reason).join(',');
const RICH=label=>fingerprintFixture({label,supported:10,unknown:1,notApplicable:2});
// The stored facts of a P0 holder: each version carries the typed proof of the fingerprint identity and schema it was bound to, and the bound generation carries the stored fingerprint body the assessor reads.
// The P0 fixture hashes are arbitrary labels; a stored body is verified by its real digest, so the adapter stores the real digest and maps it back to the fixture label in the output.
const labelOf=new Map();
const withFacts=(list,filmId=null)=>list.map(h=>{
 const gens=(h.generations||[]).map(g=>({...g}));
 const realOf=new Map();
 const versions=h.versions.map(v=>{
  const g=gens.find(x=>x.eventId===v.boundGeneration);
  if(g&&v.fingerprint&&!g.body){
   const {fingerprintHash:_h,...base}=v.fingerprint,features={...base,fixtureLabel:g.contentHash},real=Rec.fingerprintContentHashOf(features);
   labelOf.set(real,g.contentHash);realOf.set(g.contentHash,{real,body:{...features,fingerprintHash:real,fingerprintSchemaVersion:g.schema}});
   g.body={...features,fingerprintHash:real,fingerprintSchemaVersion:g.schema};g.contentHash=real;
  }
  const {fingerprint:_f,lineage:_l,...rest}=v;
  const hash=g?.contentHash;
  return {...rest,proof:g?{fingerprintHash:hash,fingerprintSchemaVersion:g.schema,predictionPromptVersion:1,tasteProfileHash:'profile-a',outcome:v.outcome,versionId:v.versionId,filmId:filmId??film,holderKey:h.key,generationEventId:g.eventId}:undefined,compatible:true,predictionPromptVersion:1,tasteProfileHash:'profile-a'};
 });
 // every other occurrence of the same labelled content carries the same real digest and stored body
 for(const g of gens)if(!g.body&&realOf.has(g.contentHash)){const r=realOf.get(g.contentHash);g.contentHash=r.real;g.body={...r.body,fingerprintSchemaVersion:g.schema};}
 return {...h,versions,generations:gens};
});
const unlabel=out=>JSON.parse(JSON.stringify(out,(k,v)=>typeof v==='string'&&labelOf.has(v)?labelOf.get(v):v));

// ---- 1. the P0 cases through an adapter over the REAL code ---------------------------------------------------------------------------------------------------------------------------------------
{
 const adapter={
  name:'p4-real',
  resolveKey:key=>resolve(key),
  reconcile:candidates=>cmp(candidates),
  reconcileFilm:scenario=>unlabel(Rec.reconcileHolders({film:scenario.film,holders:withFacts(scenario.holders,scenario.film)},{resolve,assess})),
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
const holders=list=>withFacts(list);
const GA=generation({eventId:'ev-a',content:'c1',generatedAt:'2026-10-01T10:00:00.000Z'});
const GB=generation({eventId:'ev-b',content:'c1',generatedAt:'2026-11-01T10:00:00.000Z'});
const film=OUTBREAK.filmId;
const run=(hs,f=film,res=resolve)=>Rec.reconcileHolders({film:f,holders:hs},{resolve:res,assess});
const classOf=(out,kind,holderKey)=>out.records.find(r=>r.kind===kind&&r.holder===holderKey).classification;
{
 // same content under a new generation: the identical body under two spellings, two generation occurrences of one content row; both occurrences are kept
 const body={predictedRating:3.5,probability4Plus:.45,confidence:'medium'};
 const v1=version({outcome:body,text:'same',boundGeneration:'ev-a',fingerprint:RICH('x')}),v2=version({outcome:body,text:'same',boundGeneration:'ev-b',fingerprint:RICH('x')});
 assert.equal(v1.versionId,v2.versionId);
 const out=run(holders([holder('tmdb_6950',[v1],[GA]),holder('21io',[v2],[GB])]));
 assert.equal(out.result.outcome,'chosen');assert.equal(out.result.tieRule,'operational_tie');assert.equal(out.result.pointer.fingerprintGeneration,'ev-b','the lowest holder key (21io) breaks an exact tie, and its ORIGINAL generation is bound');
 assert.deepEqual(out.accounting,{predictionVersions:2,fingerprintGenerations:2,contentRows:1});
 assert.deepEqual(out.records.filter(r=>r.kind==='generation').map(r=>r.holder+':'+r.classification).sort(),['21io:bound','tmdb_6950:lineage'],'no generation is lost or merged');
 assert.equal(out.records.length,4);assert.equal(out.generated,0);assert.equal(out.adopted,1);
}
{
 const v=version({text:'x',boundGeneration:'ev-a',fingerprint:RICH('x')});
 const base=()=>holders([holder('tmdb_6950',[v],[GA])]);
 // a missing compatibility verdict, prediction prompt or taste profile makes the Film `unavailable` (typed, nothing chosen); no generation-lineage claim is made about an unavailable Film
 {
  const hs=base();delete hs[0].versions[0].compatible;
  const out=run(hs);
  assert.equal(out.result.outcome,'unavailable','compatible');assert.equal(out.result.chosen,null);assert.equal(out.result.pointer,null);assert.equal(out.adopted,0);
  assert.deepEqual(out.records.map(r=>r.kind+':'+r.classification).sort(),['generation:unavailable','prediction:unavailable']);
  assert.equal(Rec.reconciliationRowsOf(out).rows.length,0,'an unavailable Film stores no lineage rows');
 }
 // the class facts live in the typed proof: a proof without them is INCOMPLETE and unproven (never inferred, never trusted)
 for(const field of ['predictionPromptVersion','tasteProfileHash','outcome','fingerprintHash']){
  const hs=base();delete hs[0].versions[0].proof[field];
  const out=run(hs);
  assert.equal(out.records.find(r=>r.kind==='prediction').integrity,field==='fingerprintHash'?'proof_incomplete':'proof_incomplete',field);assert.equal(out.adopted,0,field);
 }
 // a typed proof is required: no proof is unproven, never trusted; a caller-asserted `integrity: ok` is ignored
 const noProof=base();delete noProof[0].versions[0].proof;noProof[0].versions[0].integrity='ok';
 assert.equal(run(noProof).result.outcome,'unproven');assert.equal(classOf(run(noProof),'prediction','tmdb_6950'),'unproven');
 // the proof must name the bound occurrence's identity and schema
 for(const [label,mutate,why] of [
  ['other hash',h=>{h[0].versions[0].proof.fingerprintHash='f'.repeat(64);},'binding_mismatch'],
  ['other schema',h=>{h[0].versions[0].proof.fingerprintSchemaVersion=2;},'binding_mismatch'],
  ['substituted body',h=>{h[0].generations[0].body={...h[0].generations[0].body,fingerprintHash:'e'.repeat(64)};},'fingerprint_mismatch'],
  ['missing generation',h=>{h[0].versions[0].boundGeneration='ev-zzz';h[0].versions[0].proof.generationEventId='ev-zzz';},'missing_generation'],
  ['proof names another occurrence',h=>{h[0].versions[0].proof.generationEventId='ev-zzz';},'proof_contradiction'],
  ['proof names another version',h=>{h[0].versions[0].proof.versionId='other';},'proof_contradiction'],
  ['malformed version id',h=>{h[0].versions[0].versionId='v1';h[0].versions[0].proof.versionId='v1';},'proof_identity_malformed'],
  ['malformed fingerprint identity',h=>{const g=h[0].generations[0];delete g.body;g.contentHash='abc';h[0].versions[0].proof.fingerprintHash='abc';},'proof_identity_malformed'],
  ['proof names another holder',h=>{h[0].versions[0].proof.holderKey='other';},'proof_contradiction'],
 ]){
  const hs=base();mutate(hs);
  const out=run(hs);
  assert.equal(out.result.outcome,'unproven',label);assert.equal(classOf(out,'prediction','tmdb_6950'),'unproven',label);assert.equal(out.records.find(r=>r.kind==='prediction').integrity,why,label);assert.equal(out.adopted,0);
 }
 // the quality evidence is the bound generation's OWN stored body: a richer fingerprint carried next to the version is ignored (status stays legacy)
 const weak=holders([holder('tmdb_6950',[version({text:'x',boundGeneration:'ev-a',fingerprint:legacyFingerprint('l')})],[GA])]);
 weak[0].versions[0].fingerprint=RICH('substitute');
 assert.equal(run(weak).records.find(r=>r.kind==='prediction').explanation.vector.status,'legacy','a substituted quality fingerprint never reaches the assessor');
 // a declared class that contradicts the stored facts is unproven, never "the same class"
 const klass=base();klass[0].versions[0].klass={fingerprintSchemaVersion:1,fingerprintPromptVersion:2,predictionPromptVersion:1,tasteProfileHash:'profile-a'};
 assert.equal(run(klass).records.find(r=>r.kind==='prediction').integrity,'class_mismatch');
 // an invalid or contradicting outcome is unproven; a missing one never compares equal to another missing one
 for(const outcome of [{predictedRating:'4',probability4Plus:.5,confidence:'high'},{predictedRating:4,probability4Plus:2,confidence:'high'},{predictedRating:4,probability4Plus:.5},{}]){
  const hs=base();hs[0].versions[0].outcome=outcome;
  assert.equal(run(hs).records.find(r=>r.kind==='prediction').integrity,'invalid_outcome',JSON.stringify(outcome));
 }
 const twoMissing=holders([holder('tmdb_6950',[version({text:'a',boundGeneration:'ev-a',fingerprint:RICH('a')})],[GA]),holder('21io',[version({text:'b',boundGeneration:'ev-b',fingerprint:RICH('b')})],[GB])]);
 twoMissing[0].versions[0].outcome={};twoMissing[1].versions[0].outcome={};
 assert.equal(run(twoMissing).result.outcome,'unproven','two missing outcomes are not an equivalent pair');
 // a genuinely legacy fingerprint (no evidence map) is incomplete evidence, NOT a missing fact: it is compared as `legacy`
 const legacy=holders([holder('tmdb_6950',[version({text:'x',boundGeneration:'ev-a',fingerprint:legacyFingerprint('x')})],[GA])]);
 assert.equal(run(legacy).result.outcome,'chosen');assert.equal(run(legacy).records.find(r=>r.kind==='prediction').explanation.vector.status,'legacy');
 const noBody=base();delete noBody[0].generations[0].body;
 assert.equal(run(noBody).result.outcome,'chosen','a generation without a stored body is legacy evidence, never fabricated');
 // a resolver that throws fences the holder instead of crashing the Film; a holder that resolves to another Film (stale owner) is fenced and never adopted
 assert.equal(run(base(),film,()=>{throw new Error('x');}).records[0].classification,'fenced:identity_unproven');
 const stale=run(base(),'film:tmdb:1100');assert.equal(stale.records[0].classification,'fenced:other_film');assert.equal(stale.adopted,0);
}
{
 // the strict comparator input check, through both public entry points
 const good=candidate({id:'a',fingerprint:RICH('a')});
 for(const patch of [{klass:{}},{klass:{fingerprintSchemaVersion:1}},{klass:{...good.klass,tasteProfileHash:''}},{klass:{...good.klass,predictionPromptVersion:0}},{outcome:{}},{outcome:{predictedRating:4,probability4Plus:.5}},{outcome:{predictedRating:NaN,probability4Plus:.5,confidence:'low'}},{generationId:''}])
  assert.throws(()=>cmp([{...good,...patch}]),e=>e.code==='invalid_candidate',JSON.stringify(patch));
 assert.equal(Rec.validClass(good.klass),true);assert.equal(Rec.validOutcome(good.outcome),true);
}
{
 // stale-only holder sets stay stale and enter refresh; compatible beats stale
 const a=version({outcome:{predictedRating:4,probability4Plus:.7,confidence:'high'},text:'a',boundGeneration:'ev-a',fingerprint:RICH('a')}),b=version({outcome:{predictedRating:2,probability4Plus:.2,confidence:'low'},text:'b',boundGeneration:'ev-b',fingerprint:fingerprintFixture({label:'b',supported:1})});
 const hs=holders([holder('tmdb_6950',[a],[GA]),holder('21io',[b],[GB])]);
 const stale=structuredClone(hs);stale.forEach(h=>{h.versions[0].compatible=false;});
 assert.equal(run(stale).result.refresh,true);
 const mixed=structuredClone(hs);mixed[0].versions[0].compatible=false;
 const out=run(mixed);assert.equal(out.result.refresh,false);assert.equal(classOf(out,'prediction','tmdb_6950'),'stale_vs_compatible');
}
{
 // P1.4: the inventory is taken from the raw input BEFORE normalization; duplicate and conflicting source entries are named and make the Film unavailable
 const v=version({text:'x',boundGeneration:'ev-a',fingerprint:RICH('x')});
 const dupGen=holders([holder('tmdb_6950',[v],[GA])]);dupGen[0].generations.push({...dupGen[0].generations[0]});
 let out=run(dupGen);
 assert.equal(out.result.outcome,'unavailable');assert.ok(out.inventory.issues.includes('duplicate_generation'));assert.equal(out.accounting.fingerprintGenerations,2,'both source entries are counted');assert.equal(out.records.filter(r=>r.kind==='generation').length,2);
 const conflict=holders([holder('tmdb_6950',[v],[GA])]);conflict[0].generations.push({...conflict[0].generations[0],schema:2});
 out=run(conflict);assert.ok(out.inventory.issues.includes('conflicting_generation'));assert.equal(out.result.outcome,'unavailable');
 const dupHolder=holders([holder('tmdb_6950',[v],[GA]),holder('tmdb_6950',[v],[GA])]);
 out=run(dupHolder);assert.ok(out.inventory.issues.includes('duplicate_holder_key'));assert.equal(out.result.outcome,'unavailable');
 const dupVersion=holders([holder('tmdb_6950',[v,{...v,outcome:{...v.outcome,predictedRating:2}}],[GA])]);
 out=run(dupVersion);assert.ok(out.inventory.issues.includes('conflicting_version'));
 assert.deepEqual(Rec.inventoryOf({holders:[{key:'k',versions:[{versionId:'a'}],generations:[{eventId:'g'},{eventId:'g'}]}]}),{holders:1,predictionVersions:1,generations:2,issues:['duplicate_generation']});
 assert.deepEqual(Rec.inventoryOf(null).issues,['holders_unreadable']);
 assert.doesNotThrow(()=>Rec.inventoryOf({holders:[null,{key:1},{key:'k',versions:5}]}));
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
 assert.equal(small.films,20);assert.equal(large.films,2000);assert.equal(large.unaccounted,0);assert.equal(large.inventoried,large.recorded,'independent inventory equals the recorded rows');
 assert.equal(JSON.stringify(Object.keys(large.classifications).sort()),JSON.stringify(Object.keys(small.classifications).sort()),'the report size does not grow with the number of Films');
 assert.equal(large.classifications['prediction:chosen'],2000);assert.equal(large.classifications['prediction:reconciled_equivalent'],2000);
 assert.equal(large.predictionVersions,4000);assert.equal(large.fingerprintGenerations,4000);
 assert.equal((await Rec.reconcileCorpus(corpus(20),{resolve,assess})).manifestDigest,small.manifestDigest,'the manifest is reproducible');
 // AIR-923: the fingerprint identity scheme is bound by the source format (no fallback), and a partial corpus pass resumes to the counts and manifest of an unbroken one
 {
  const body={filmId:'film:1',moodLabels:['a'],evidence:{k:{v:1}}},{evidence:_e,...features}=body;
  const whole=sha256Hex(canonicalJson(body)),sep=sha256Hex(canonicalJson(features));
  assert.equal(Rec.fingerprintBodyIdentityOk(body,whole,'legacy_full_body'),true);assert.equal(Rec.fingerprintBodyIdentityOk({...body,evidence:{k:{v:2}}},whole,'legacy_full_body'),false);
  assert.equal(Rec.fingerprintBodyIdentityOk(body,whole),false,'the default scheme does not accept the legacy formula');assert.equal(Rec.fingerprintBodyIdentityOk(body,sep),true,'separated evidence: the evidence map is not part of this digest');
  assert.equal(Rec.fingerprintBodyIdentityOk(body,sep,'legacy_full_body'),false);assert.equal(Rec.fingerprintBodyIdentityOk(body,whole,'nope'),false);
  const progress={},all=await Rec.reconcileCorpus(corpus(12),{resolve,assess,progress});
  const first=[],rest=[];let n=0;for await(const f of corpus(12)){(n++<5?first:rest).push(f);}
  const p1={},part=await Rec.reconcileCorpus(first,{resolve,assess,progress:p1}),resumed=await Rec.reconcileCorpus(rest,{resolve,assess,resume:p1.snapshot()});
  assert.deepEqual(resumed,all,'the resumed pass has the counts and the manifest of the unbroken pass');assert.equal(part.films,5);void progress;
  await assert.rejects(Rec.reconcileCorpus([],{resolve,assess,resume:{comparatorVersion:99}}),/resume_invalid/);
 }
 const changed=await Rec.reconcileCorpus((function*(){for(let n=0;n<20;n++)yield n===9?filmOf(8):filmOf(n%7);})(),{resolve,assess});
 assert.notEqual(changed.manifestDigest,small.manifestDigest,'one changed Film changes the digest');
 // the corpus is consumed lazily, one Film at a time (an async source works the same way)
 let alive=0,peak=0;
 const lazy=(async function*(){for(let n=0;n<50;n++){alive++;peak=Math.max(peak,alive);yield filmOf(n%3);}})();
 await Rec.reconcileCorpus(lazy,{resolve,assess,onFilm:async()=>{alive--;}});
 assert.equal(peak,1,'at most one Film is held at a time');
 // the manifest binds the evidence: the SAME ref and disposition with a changed generation hash, schema, prompt or source identity changes the digest
 for(const patch of [g=>{g.contentHash='d'.repeat(64);},g=>{g.schema=3;},g=>{g.prompt=4;},g=>{g.produced='partial';}]){
  const f=filmOf(1);f.holders[0].generations[0].body=undefined;patch(f.holders[0].generations[0]);
  const base=filmOf(1);base.holders[0].generations[0].body=undefined;
  assert.notEqual((await Rec.reconcileCorpus([f],{resolve,assess})).manifestDigest,(await Rec.reconcileCorpus([base],{resolve,assess})).manifestDigest);
 }
 { const f=filmOf(1),g=filmOf(1);g.holders[0].versions[0].source={objectKey:'enrichment/x.json',contentHash:'a'.repeat(64)};
  assert.notEqual((await Rec.reconcileCorpus([f],{resolve,assess})).manifestDigest,(await Rec.reconcileCorpus([g],{resolve,assess})).manifestDigest,'a changed source identity changes the digest'); }
 // duplicate or conflicting source entries are never read as zero unaccounted
 { const f=filmOf(1);f.holders[0].generations.push({...f.holders[0].generations[0]});
  const r=await Rec.reconcileCorpus([f],{resolve,assess});assert.ok(r.unaccounted>0||r.inventoryIssues.duplicate_generation>0);assert.equal(r.inventoryIssues.duplicate_generation,1);assert.equal(r.outcomes.unavailable,1); }
 // a Film that fails with known source rows reports them as unaccounted, an unreadable inventory as unknown completeness
 { const f=filmOf(1);f.holders[0].versions[0].outcome=undefined;f.holders.push({key:'zz99',versions:[null],generations:[]});
  const r=await Rec.reconcileCorpus([f,{film,holders:[{key:'k',versions:5}]}],{resolve,assess});
  assert.ok(r.errors.unexpected_error>=1);assert.ok(r.unaccounted>0,'known rows of a failed Film are unaccounted');assert.ok(r.unknownCompleteness>=1); }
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
 // the stored fingerprint: content (features) is the identity, the evidence map is the generation's own stored evidence
 const commit=async(label,fixture,outcome)=>{
  const {fingerprintHash:_h,evidence,...features}=fixture;
  const fp=R.fingerprintIdentityOf(features);
  const payload={...outcome,tasteProfileVersion:1,tasteProfileHash:H('profile'),fingerprintPromptVersion:1,predictionPromptVersion:1,runId:'run1',trigger:'manual',generatedAt:T,label,filmId:'film:1',fingerprintHash:fp.fingerprintHash,fingerprintSchemaVersion:1};
  const versionId=R.versionIdOf(payload);
  const current=(await repo.readCurrent(['film:1']))['film:1'];
  const result=await repo.commitVersion({filmId:'film:1',expected:R.expectedFromOutcome(current),
   version:{versionId,payloadJson:canonicalJson(payload),predictedRating:outcome.predictedRating,probability4Plus:outcome.probability4Plus,confidence:outcome.confidence,profileVersion:1,profileHash:H('profile'),predictionPromptVersion:1,runId:'run1',generatedAt:T},
   generation:{runId:'run1',inputDigest:'d-'+label,discriminator:0,...fp,schemaVersion:1,promptVersion:1,produced:'generated',generatedAt:T,evidence},basis:basis('v:'+label),generationBasis:basis('g:'+label),fence:fence()});
  assert.equal(result.ok,true,JSON.stringify(result));
  return {versionId,generationEventId:result.generationEventId};
 };
 // what a loader (P8) reads back for one version: the stored payload, the exact bound generation row and the stored fingerprint body (features plus the generation's evidence map)
 const load=(key,f,extra={})=>{
  const v=sql(file,"SELECT payload_json,predicted_rating r,probability_4plus p,confidence c,bound_fingerprint_generation_id g FROM film_prediction_version WHERE film_id='film:1' AND version_id='"+f.versionId+"'")[0];
  const g=sql(file,"SELECT g.generation_event_id e,g.fingerprint_hash h,g.schema_version s,g.prompt_version pr,g.produced,g.generated_at,g.invalidated_at,g.evidence_json,c.features_json FROM film_prediction_fingerprint_generation g JOIN film_prediction_fingerprint c ON c.film_id=g.film_id AND c.fingerprint_hash=g.fingerprint_hash WHERE g.film_id='film:1' AND g.generation_event_id='"+v.g+"'")[0];
  const payload=JSON.parse(v.payload_json);
  return {key,versions:[{versionId:f.versionId,payload,outcome:{predictedRating:v.r,probability4Plus:v.p,confidence:v.c},boundGeneration:v.g,compatible:true,predictionPromptVersion:payload.predictionPromptVersion,tasteProfileHash:payload.tasteProfileHash,
   source:{objectKey:'enrichment/predictions/'+key+'.json',contentHash:H('source:'+key)},...extra}],
   generations:[{eventId:g.e,contentHash:g.h,schema:g.s,prompt:g.pr,produced:g.produced,basis:'generated_with',generatedAt:g.generated_at,invalidatedAt:g.invalidated_at,source:{objectKey:'enrichment/generations/'+key+'.json',contentHash:H('gsource:'+key)},body:{...JSON.parse(g.features_json),evidence:g.evidence_json?JSON.parse(g.evidence_json):undefined}}]};
 };
 assert.equal(Rec.versionIdOfPayload({a:1,b:[2]}),R.versionIdOf({a:1,b:[2]}),'the identity formula is the repository formula');
 const high={predictedRating:4,probability4Plus:.7,confidence:'high'},low={predictedRating:2,probability4Plus:.2,confidence:'low'};
 const first=await commit('one',fingerprintFixture({label:'one',supported:1}),low),second=await commit('two',RICH('two'),high);
 const allFilm1=key=>({filmId:'film:1',fence:null});
 const sparse=load('tmdb_6950',first),rich=load('21io',second);
 // a third spelling whose stored body was altered after the fact (hash mismatch) and whose generation does not exist relationally: unproven evidence with no relational owner
 const ghostPayload={...rich.versions[0].payload,predictedRating:5};
 const ghost={key:'ab12',versions:[{...rich.versions[0],versionId:second.versionId,payload:ghostPayload,boundGeneration:'ghost-event',source:{objectKey:'enrichment/predictions/ab12.json',contentHash:H('source:ab12')}}],
  generations:[{eventId:'ghost-event',contentHash:H('ghost-content'),schema:1,prompt:1,produced:'unknown',basis:'unknown_legacy',generatedAt:null,invalidatedAt:null,source:{objectKey:'enrichment/generations/ab12.json',contentHash:H('gsource:ab12')}}]};
 ghost.versions[0].proof={fingerprintHash:rich.generations[0].contentHash,fingerprintSchemaVersion:1};
 const out=Rec.reconcileHolders({film:'film:1',holders:[sparse,rich,ghost]},{resolve:allFilm1,assess});
 assert.equal(out.result.outcome,'chosen');assert.equal(out.result.pointer.predictionVersion,second.versionId,'the evidenced, dominating version wins on its OWN stored evidence');
 assert.equal(out.records.find(r=>r.holder==='ab12'&&r.kind==='prediction').classification,'unproven');
 assert.equal(out.records.find(r=>r.holder==='ab12'&&r.kind==='prediction').integrity,'hash_mismatch');
 // the dry run alone has no relational targets: chosen records are pending, never stored with an invented owner
 const dry=Rec.reconciliationRowsOf(out);
 assert.deepEqual(dry.pending.map(p=>p.kind+':'+p.holder).sort(),['generation:21io','prediction:21io']);
 assert.ok(dry.rows.every(r=>(r.versionId??null)===null&&(r.generationEventId??null)===null),'no row names a target nobody proved');
 // with the proven targets of the rows that exist relationally, mixed chosen / lineage / unproven evidence persists under the REAL schema, including the absent target
 const exists=new Map([[second.versionId+'|21io',{versionId:second.versionId}],[first.versionId+'|tmdb_6950',{versionId:first.versionId}],[second.generationEventId,{generationEventId:second.generationEventId}],[first.generationEventId,{generationEventId:first.generationEventId}]]);
 const targetOf=r=>r.kind==='prediction'?exists.get(r.ref+'|'+r.holder)??null:exists.get(r.ref)??null;
 const {rows,pending}=Rec.reconciliationRowsOf(out,{targetOf});
 assert.equal(pending.length,0);assert.equal(rows.length,6,'one row per version and per generation occurrence, the unproven ones included');
 const unprovenRow=rows.find(r=>r.historicalKey==='ab12'&&r.kind==='prediction');
 assert.equal(unprovenRow.versionId,null,'an unproven version has no relational owner');assert.equal(unprovenRow.versionRef,second.versionId);assert.equal(unprovenRow.sourceObjectKey,'enrichment/predictions/ab12.json');assert.equal(unprovenRow.contentHash,H('source:ab12'),'the observed source hash, not the reference');
 const expected=R.expectedFromOutcome((await repo.readCurrent(['film:1']))['film:1']);
  const written=await repo.recordReconciliation({filmId:'film:1',expected,rows,fence:fence()});
 assert.equal(written.ok,true,JSON.stringify(written));assert.equal(written.rows,6);
 assert.equal((await repo.recordReconciliation({filmId:'film:1',expected,rows,fence:fence()})).outcome,'replay','replay writes nothing');
 const stored=sql(file,'SELECT historical_key,kind,classification,version_id,generation_event_id,source_object_key,content_hash FROM film_prediction_reconciliation ORDER BY historical_key,kind');
 assert.deepEqual(stored.map(r=>r.historical_key+':'+r.kind+':'+r.classification),['21io:fingerprint:chosen_current','21io:prediction:chosen_current','ab12:fingerprint:lineage','ab12:prediction:unproven','tmdb_6950:fingerprint:lineage','tmdb_6950:prediction:lineage']);
 assert.equal(stored.find(r=>r.historical_key==='ab12'&&r.kind==='fingerprint').generation_event_id,null);
 // the generation's observed source key survives the real schema, with and without a proven relational target
 assert.equal(stored.find(r=>r.historical_key==='ab12'&&r.kind==='fingerprint').source_object_key,'enrichment/generations/ab12.json');
 assert.equal(stored.find(r=>r.historical_key==='21io'&&r.kind==='fingerprint').source_object_key,'enrichment/generations/21io.json');
 assert.equal(rows.find(r=>r.historicalKey==='ab12'&&r.kind==='fingerprint').explanation.sourceDigest,H('gsource:ab12'));
 assert.equal(stored.find(r=>r.historical_key==='ab12'&&r.kind==='prediction').version_id,null);
 assert.equal(sql(file,'SELECT COUNT(*) n FROM film_prediction_version')[0].n,2,'recording evidence adds no version');
 // the exact stored facts: a changed generation hash or schema is detected; contradicting body, hash, schema and occurrence are unproven
 const tamper=(mutate)=>{const h=structuredClone(rich);mutate(h);return Rec.reconcileHolders({film:'film:1',holders:[h]},{resolve:allFilm1,assess}).records.find(r=>r.kind==='prediction').integrity;};
 assert.equal(tamper(h=>{h.versions[0].payload.fingerprintHash=H('other');}),'hash_mismatch');
 assert.equal(tamper(h=>{h.generations[0].schema=2;}),'binding_mismatch');
 assert.equal(tamper(h=>{h.generations[0].body.fingerprintHash=H('another');}),'fingerprint_mismatch');
 assert.equal(tamper(h=>{h.versions[0].outcome.predictedRating=3;}),'outcome_mismatch');
 assert.equal(tamper(h=>{h.versions[0].payload.filmId='film:2';}),'hash_mismatch');
 assert.equal(tamper(h=>{h.versions[0].proof={fingerprintHash:H('p')};}),'proof_contradiction');
 assert.equal(tamper(()=>{}),'ok');
 // a historical spelling in the stored payload is not rewritten and not required to equal the film.id
 assert.equal(tamper(h=>{const p={...h.versions[0].payload,filmId:'tmdb_6950'};h.versions[0].payload=p;h.versions[0].versionId=Rec.versionIdOfPayload(p);}),'ok');
 // the dry run itself never writes: it holds no database handle
 assert.equal(Object.keys(Rec).some(name=>/write|commit|persist|save|insert/i.test(name)),false);
}

// ---- 6b. round-2 residuals: content digest, historical spelling attribution, complete proof, class facts, generation source ----------------------------------------------------------------------
{
 const features={schema:'s',a:1,evidence:undefined};delete features.evidence;
 const hash=Rec.fingerprintContentHashOf(features);
 const payload={filmId:'film:tmdb:6950',fingerprintHash:hash,fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1,tasteProfileHash:'profile-a',predictedRating:4,probability4Plus:.5,confidence:'high'};
 const outcome={predictedRating:4,probability4Plus:.5,confidence:'high'};
 const mk=(over={})=>({film:'film:tmdb:6950',holder:'h1',version:{versionId:Rec.versionIdOfPayload(payload),outcome,payload,boundGeneration:'e',...over.version},generation:{eventId:'e',contentHash:hash,schema:1,prompt:1,body:{...features,fingerprintHash:hash},...over.generation},spelling:over.spelling});
 assert.equal(Rec.bindingProblem(mk()),'ok','a consistent payload, body digest and class facts verify');
 // P1.1: the embedded hash is kept but the content is mutated: the recomputed digest differs
 assert.equal(Rec.bindingProblem(mk({generation:{body:{...features,a:2,fingerprintHash:hash}}})),'fingerprint_mismatch');
 // P1.1: a historical spelling must resolve to the SAME film.id; foreign and unproven spellings are refused
 const withSpelling=filmId=>{const p={...payload,filmId};return {version:{versionId:Rec.versionIdOfPayload(p),payload:p}};};
 assert.equal(Rec.bindingProblem(mk({...withSpelling('tmdb_6950'),spelling:()=>({filmId:'film:tmdb:6950'})})),'ok');
 assert.equal(Rec.bindingProblem(mk({...withSpelling('tmdb_6950'),spelling:()=>({filmId:'film:tmdb:1'})})),'foreign_film');
 assert.equal(Rec.bindingProblem(mk({...withSpelling('tmdb_6950'),spelling:()=>({fence:'identity_unproven'})})),'attribution_unproven');
 assert.equal(Rec.bindingProblem(mk(withSpelling('tmdb_6950'))),'attribution_unproven','no resolver means unproven');
 // P1.1: proof-only input must be complete, and its outcome must equal the stored outcome
 const vid=Rec.versionIdOfPayload(payload);
 const proof={versionId:vid,filmId:'film:tmdb:6950',holderKey:'h1',generationEventId:'e',fingerprintHash:hash,fingerprintSchemaVersion:1,predictionPromptVersion:1,tasteProfileHash:'profile-a',outcome};
 const proofOnly=(p,extra={})=>mk({version:{payload:undefined,proof:p,versionId:vid,...extra}});
 assert.equal(Rec.bindingProblem(proofOnly(proof)),'ok','a complete typed proof bound to this version, holder and occurrence verifies');
 for(const name of ['versionId','filmId','holderKey','generationEventId','fingerprintHash','predictionPromptVersion','tasteProfileHash','outcome']){
  const partial={...proof};delete partial[name];
  assert.equal(Rec.bindingProblem(proofOnly(partial)),'proof_incomplete','missing '+name);
 }
 assert.equal(Rec.bindingProblem(proofOnly({...proof,outcome:{...outcome,predictedRating:3}})),'outcome_mismatch');
 // changing only the version id, the holder or the occurrence the proof was read for is a contradiction, never "ok"
 assert.equal(Rec.bindingProblem(proofOnly(proof,{versionId:'v2'})),'proof_contradiction','changed version id');
 assert.equal(Rec.bindingProblem({...proofOnly(proof),holder:'other'}),'proof_contradiction','another holder');
 assert.equal(Rec.bindingProblem(proofOnly(proof,{boundGeneration:'e2'})),'proof_contradiction','same content, different occurrence');
 assert.equal(Rec.bindingProblem(proofOnly({...proof,filmId:'film:tmdb:1'})),'foreign_film','foreign attribution');
 assert.equal(Rec.bindingProblem(proofOnly({...proof,filmId:'tmdb_6950'})),'attribution_unproven','an unresolved spelling is not attribution');
 assert.equal(Rec.bindingProblem({...proofOnly({...proof,filmId:'tmdb_6950'}),spelling:()=>({filmId:'film:tmdb:6950'})}),'ok','a proven spelling');
 // matching but malformed identities are not canonical content identities (0064: lowercase SHA-256), whatever else matches
 assert.equal(Rec.bindingProblem(proofOnly({...proof,versionId:'v1'},{versionId:'v1'})),'proof_identity_malformed','historical ref as version id');
 assert.equal(Rec.bindingProblem(proofOnly({...proof,versionId:vid.toUpperCase()},{versionId:vid.toUpperCase()})),'proof_identity_malformed','non-lowercase hash');
 assert.equal(Rec.bindingProblem(mk({version:{payload:undefined,proof:{...proof,fingerprintHash:'abc'}},generation:{contentHash:'abc',body:undefined}})),'proof_identity_malformed','malformed fingerprint identity');
 // payload AND proof: every claim they share must agree
 const both=extra=>mk({version:{proof:{...proof,...extra}}});
 assert.equal(Rec.bindingProblem(both({})),'ok');
 for(const patch of [{predictionPromptVersion:2},{tasteProfileHash:'x'},{filmId:'film:tmdb:1'},{fingerprintSchemaVersion:2},{outcome:{...outcome,confidence:'low'}},{generationEventId:'e9'}])
  assert.equal(Rec.bindingProblem(both(patch)),'proof_contradiction',JSON.stringify(patch));
 // P1.2: duplicated class facts must equal the verified payload / generation facts
 assert.equal(Rec.bindingProblem(mk({version:{predictionPromptVersion:2}})),'class_mismatch');
 assert.equal(Rec.bindingProblem(mk({version:{tasteProfileHash:'profile-b'}})),'class_mismatch');
 assert.equal(Rec.bindingProblem(mk({version:{predictionPromptVersion:1,tasteProfileHash:'profile-a'}})),'ok');
 assert.equal(Rec.bindingProblem(mk({generation:{prompt:2}})),'class_mismatch','payload fingerprint prompt vs generation prompt');
 // P1.3: the generation's observed source survives into the fingerprint row (null relational target, not chosen)
 const src={objectKey:'predictions/film.json',contentHash:'a'.repeat(64)};
 const out={records:[{kind:'generation',holder:'tmdb_6950',ref:'e',contentHash:hash,schema:1,prompt:1,produced:'generated',invalidatedAt:null,source:src,classification:'lineage'}]};
 const {rows}=Rec.reconciliationRowsOf(out);
 assert.equal(rows.length,1);assert.equal(rows[0].kind,'fingerprint');assert.equal(rows[0].sourceObjectKey,src.objectKey);assert.equal(rows[0].explanation.sourceDigest,src.contentHash);assert.equal(rows[0].generationEventId,null);assert.equal(rows[0].contentHash,hash);
}

// ---- 6c. round-2 P1.4: the manifest binds every compared stored fact and the inventory is explicit ----------------------------------------------------------------------------------------------
{
 const base=()=>holders([holder('tmdb_6950',[version({text:'x',boundGeneration:'ev-a',fingerprint:RICH('x')})],[GA])]);
 const digest=async hs=>(await Rec.reconcileCorpus([{film,holders:hs}],{resolve,assess})).manifestDigest;
 const d0=await digest(base());
 assert.equal(await digest(base()),d0,'replay');
 // a changed reported source ref of the compared generation (same vector, hash, occurrence, disposition) changes the manifest
 const src=base();src[0].generations[0].source={objectKey:'other/key.json',contentHash:'b'.repeat(64)};
 assert.notEqual(await digest(src),d0);
 // changed evidence map of the compared body with the same structural counts changes it too
 const ev=base();ev[0].generations[0].body={...ev[0].generations[0].body,note:'changed'};
 assert.notEqual(await digest(ev),d0);
 // a changed declared summary changes it
 const dec=base();dec[0].versions[0].declared={bestAccess:'none',distinctSources:0,assessment:'missing',note:1};
 assert.notEqual(await digest(dec),d0);
 // missing generation inventory is unknown, an explicit empty list is known-empty
 const missingGens=await Rec.reconcileCorpus([{film,holders:[{key:'tmdb_6950',versions:[]}]}],{resolve,assess});
 assert.equal(missingGens.unknownCompleteness,1);assert.equal(missingGens.inventoryIssues.generations_missing,1);
 const emptyGens=await Rec.reconcileCorpus([{film,holders:[{key:'tmdb_6950',versions:[],generations:[]}]}],{resolve,assess});
 assert.equal(emptyGens.unknownCompleteness,0);assert.equal(emptyGens.unaccounted,0);
 // within-Film permutation (holders and versions) keeps outcome records and manifest
 const two=()=>holders([holder('tmdb_6950',[version({text:'a',boundGeneration:'ev-a',fingerprint:RICH('a')}),version({text:'b',boundGeneration:'ev-b',fingerprint:RICH('b')})],[GA,GB])]);
 const fwd=two(),rev=two();rev[0].versions.reverse();rev[0].generations.reverse();
 assert.equal(await digest(rev),await digest(fwd));
 assert.equal(JSON.stringify(run(rev).result),JSON.stringify(run(fwd).result));
 // P1.4a: invalid inventories are canonical (order of discovery never reaches the reason or the manifest) and known rows are counted even when a holder key is unreadable
 {
  const missingGen={key:'tmdb_6950',versions:base()[0].versions};
  const dupVer=(()=>{const h=base()[0];return {key:'21io',versions:[h.versions[0],h.versions[0]],generations:h.generations};})();
  const a=await Rec.reconcileCorpus([{film,holders:[missingGen,dupVer]}],{resolve,assess}),b=await Rec.reconcileCorpus([{film,holders:[dupVer,missingGen]}],{resolve,assess});
  assert.equal(a.manifestDigest,b.manifestDigest,'holder order does not change the manifest of an invalid inventory');
  assert.deepEqual(Object.keys(a.inventoryIssues).sort(),Object.keys(b.inventoryIssues).sort());
  const ra=run([missingGen,dupVer]).result.reason,rb=run([dupVer,missingGen]).result.reason;
  assert.equal(ra,rb);assert.equal(ra,'inconsistent_inventory:'+Rec.inventoryOf({holders:[missingGen,dupVer]}).issues.join(','));
  const issues=Rec.inventoryOf({holders:[missingGen,dupVer]}).issues;assert.deepEqual(issues,[...issues].sort());
  // an unreadable key with readable arrays: the known rows stay inventoried and, having no record, unaccounted
  const keyless={versions:base()[0].versions,generations:base()[0].generations};
  const inv=Rec.inventoryOf({holders:[keyless]});
  assert.equal(inv.predictionVersions,1);assert.equal(inv.generations,1);assert.ok(inv.issues.includes('holder_unreadable'));
  const rep=await Rec.reconcileCorpus([{film,holders:[keyless]}],{resolve,assess});
  assert.equal(rep.inventoried,2);assert.equal(rep.unknownCompleteness,1);
  assert.ok(rep.unaccounted>0||rep.recorded>0,'the known rows are reported, not dropped');
  assert.notEqual(rep.manifestDigest,(await Rec.reconcileCorpus([{film,holders:[{...keyless,versions:[{...keyless.versions[0],outcome:{predictedRating:1,probability4Plus:0,confidence:'low'}}]}]}],{resolve,assess})).manifestDigest,'malformed source facts are bound deterministically');
 }
 // a Film that failed keeps its raw fact digests in the manifest
 const bad=hs=>({film,holders:[...hs,{key:'k',versions:5}]});
 const f1=(await Rec.reconcileCorpus([bad(base())],{resolve,assess})).manifestDigest,f2=(await Rec.reconcileCorpus([bad(src)],{resolve,assess})).manifestDigest;
 assert.notEqual(f1,f2,'changed raw fact of a failed Film changes the digest');
}

// ---- 7. inert: nothing in the Worker closure imports the reconciler; it has no I/O ------------------------------------------------------------------------------------------------------------
{
 const source=fs.readFileSync('src/film-prediction-reconciler.js','utf8').replace(/\/\/.*$/gm,'');
 assert.doesNotMatch(source,/Date\.now\(|new Date\(|Math\.random\(|fetch\(|\.prepare\(|\.batch\(|process\.env|R2|crypto\.randomUUID/);
 assert.deepEqual([...source.matchAll(/^import .* from '(.*)';/gm)].map(m=>m[1]).sort(),['./catalog-enrichment-plan.js','./sha256-sync.js']);
 const importers=[];
 const walk=dir=>{for(const entry of fs.readdirSync(dir,{withFileTypes:true})){const file=path.join(dir,entry.name);if(entry.isDirectory())walk(file);else if(/\.(js|mjs)$/.test(entry.name)&&fs.readFileSync(file,'utf8').includes('film-prediction-reconciler'))importers.push(file);}};
 for(const dir of ['src','scripts','public'])if(fs.existsSync(dir))walk(dir);
 assert.deepEqual(importers.filter(f=>f!=='src/film-prediction-reconciler.js'&&f!=='scripts/test-classification.mjs'&&f!=='src/prediction-legacy-holder-loader.js'&&f!=='src/film-prediction-repository.js'&&f!=='src/prediction-shadow-operator.js'&&f!=='scripts/prediction-shadow-operator-production.mjs'&&f!=='scripts/bundle-scope.mjs'),[],'no runtime, script or page imports the dry-run reconciler except the dormant AIR-923 loader, the dormant relational repository, the dormant AIR-925 operator and the inert production caller');
 assert.ok(!fs.readFileSync('build.mjs','utf8').includes('film-prediction-reconciler'));
 await assertBundleReachability('src/film-prediction-reconciler.js',{allowed:['src/film-prediction-repository.js','src/prediction-legacy-holder-loader.js','src/prediction-shadow-operator.js']});
}
console.log('film-prediction-reconciler: ok');
