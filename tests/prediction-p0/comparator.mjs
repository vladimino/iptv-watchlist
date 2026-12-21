// AIR-810: the reference oracle and the fixtures of the reconciliation comparator (ADR 0245 decision 9, owner decisions C3 and C3a).
//
// STATUS: this is a TEST ORACLE written from the accepted text, not the target implementation. P4 delivers the real comparator and must
// give the same verdict on every scenario below, or amend this file with evidence. Nothing here is wired into runtime code.
//
// Interpretation points (the ADR text is not mechanical on them; the oracle takes the conservative reading and the scenarios that depend on it are flagged `interpretation`):
//   I1. A zero applicable denominator makes the coverage-fraction component "not comparable" (decision 9 step 4). The oracle lets a not-comparable component BLOCK dominance:
//       neither candidate dominates, both stay maxima, and a material disagreement between them is C3a. The alternative (a not-comparable component is ignored) would let a
//       `legacy` candidate lose to an `evidenced` one on status alone.
//   I2. The declared-evidence tie-break (step 5) only orders candidates that are EQUAL on every step-4 component of the same class. It refines the dominance order; it never
//       orders candidates whose vectors differ.
import {contentHash} from './det.mjs';
import {fingerprintFixture,legacyFingerprint,levelRank,statusRank,vectorOf} from './assessor.mjs';

const ACCESS={none:0,search_snippet:1,partial_text:2,full_text:3};
const ASSESSMENT={legacy:0,missing:0,reported:1};

// A candidate: one prediction version together with the fingerprint generation it is bound to.
export function candidate({id,holderKey='tmdb_6950',outcome={predictedRating:3.5,probability4Plus:.45,confidence:'medium'},text='t0',cls={},compatible=true,integrity='ok',fingerprint=null,declared={},generation=null}={}){
 const klass={fingerprintSchemaVersion:1,fingerprintPromptVersion:1,predictionPromptVersion:1,tasteProfileHash:'profile-a',...cls};
 const body={...outcome,text};
 return {
  id,holderKey,outcome,text,klass,compatible,integrity,fingerprint,
  versionId:contentHash(body),
  generationId:generation??('gen-'+id),
  declared:{bestAccess:'none',distinctSources:0,assessment:'missing',...declared},
 };
}

const classKey=c=>[c.klass.fingerprintSchemaVersion,c.klass.fingerprintPromptVersion,c.klass.predictionPromptVersion,c.klass.tasteProfileHash].join('|');
const sameOutcome=(a,b)=>a.outcome.predictedRating===b.outcome.predictedRating&&a.outcome.probability4Plus===b.outcome.probability4Plus&&a.outcome.confidence===b.outcome.confidence;

// Step 4: the component vector. `null` means not comparable.
function components(a,b){
 const fraction=a.applicable>0&&b.applicable>0?Math.sign(a.supported*b.applicable-b.supported*a.applicable):null; // integer cross-multiplication
 return [
  Math.sign(statusRank(a.status)-statusRank(b.status)),
  Math.sign(levelRank(a.level)-levelRank(b.level)),
  fraction,
  Math.sign(a.supported-b.supported),
  Math.sign(a.mechanicsSupported-b.mechanicsSupported),
 ];
}
const declaredTuple=c=>[ACCESS[c.declared.bestAccess]??0,c.declared.distinctSources,ASSESSMENT[c.declared.assessment]??0];

// A dominates B: same class, at least as good on every component and strictly better on one. A not-comparable component blocks dominance (I1).
export function dominates(a,b,vectors){
 if(classKey(a)!==classKey(b))return false;
 const parts=components(vectors.get(a.id),vectors.get(b.id));
 if(parts.some(part=>part===null))return false;
 if(parts.every(part=>part===0)){ // verified-equal: the declared tuple refines the order (I2)
  const x=declaredTuple(a),y=declaredTuple(b);
  for(let at=0;at<x.length;at++)if(x[at]!==y[at])return x[at]>y[at];
  return false;
 }
 return parts.every(part=>part>=0)&&parts.some(part=>part>0);
}

// The deterministic operational tie rule: the lowest canonical content hash, then the holder key, then the id.
const tieOrder=(a,b)=>(a.versionId<b.versionId?-1:a.versionId>b.versionId?1:a.holderKey<b.holderKey?-1:a.holderKey>b.holderKey?1:a.id<b.id?-1:a.id>b.id?1:0);

// Result: {outcome:'chosen'|'unresolvable'|'unproven', chosen, pointerState:'present'|'conflict'|'unproven', pointer:{predictionVersion,fingerprintGeneration}|null,
//          records:[{id,reason}] (one per candidate, sorted by id), tieRule:null|'operational_tie'|'declared', refresh:boolean, maxima:[ids]}
export function reconcile(candidates,{vectorFor=c=>vectorOf(c.fingerprint)}={}){
 const records=new Map();
 const proven=candidates.filter(c=>{if(c.integrity==='ok')return true;records.set(c.id,'unproven');return false;});
 if(!proven.length)return finish({outcome:'unproven',chosen:null,pointerState:'unproven',tieRule:null,refresh:false,maxima:[]},candidates,records);
 const compatible=proven.filter(c=>c.compatible);
 let working=proven,staleOnly=false;
 if(compatible.length){working=compatible;for(const c of proven)if(!c.compatible)records.set(c.id,'stale_vs_compatible');}
 else staleOnly=true;
 const vectors=new Map(working.map(c=>[c.id,vectorFor(c)]));
 const maxima=working.filter(c=>!working.some(other=>other!==c&&dominates(other,c,vectors)));
 for(const c of working)if(!maxima.includes(c))records.set(c.id,'reconciled_dominated');
 let chosen,tieRule=null,outcome='chosen';
 if(maxima.length===1)chosen=maxima[0];
 else if(maxima.every(c=>sameOutcome(c,maxima[0]))){
  chosen=[...maxima].sort(tieOrder)[0];tieRule='operational_tie';
  for(const c of maxima)if(c!==chosen)records.set(c.id,'reconciled_equivalent');
 }else{
  outcome='unresolvable';chosen=null;
  for(const c of maxima)records.set(c.id,'conflict_evidence');
  for(const c of working)if(!maxima.includes(c))records.set(c.id,'reconciled_dominated');
 }
 // A tie that the declared tuple resolved is recorded `declared`: two equal-vector candidates, one dominating the other by the tuple alone.
 if(chosen&&working.some(c=>c!==chosen&&records.get(c.id)==='reconciled_dominated'&&components(vectors.get(chosen.id),vectors.get(c.id)).every(part=>part===0)))tieRule='declared';
 return finish({outcome,chosen:chosen?chosen.id:null,pointerState:outcome==='chosen'?'present':'conflict',tieRule,refresh:!!chosen&&staleOnly,maxima:maxima.map(c=>c.id).sort()},candidates,records,chosen);
}
function finish(result,candidates,records,chosen=null){
 for(const c of candidates)if(!records.has(c.id))records.set(c.id,chosen&&c.id===chosen.id?'chosen':'unclassified');
 if(chosen)records.set(chosen.id,'chosen');
 return {...result,
  pointer:chosen?{predictionVersion:chosen.versionId,fingerprintGeneration:chosen.generationId}:null,
  records:[...candidates].map(c=>({id:c.id,reason:records.get(c.id)})).sort((a,b)=>a.id<b.id?-1:1)};
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Scenarios. Each carries the verdict stated BY HAND from the ADR text (`expected`); the harness test proves that the oracle agrees with it, so an error in either shows up.
const fp=(label,spec)=>fingerprintFixture({label,...spec});
const RICH=label=>fp(label,{supported:10,unknown:1,notApplicable:2});
const SPARSE=label=>fp(label,{supported:1});

const X=(id,spec)=>candidate({id,...spec});
const sc=(id,adr,description,candidates,expected,extra={})=>({id,adr,description,candidates,expected,...extra});

export const comparatorScenarios=[
 sc('sole_candidate','§9 outcomes','One candidate: it is the current.',[X('a',{fingerprint:RICH('a')})],
  {outcome:'chosen',chosen:'a',pointerState:'present',reasons:{a:'chosen'}}),
 sc('dominating_holder','§15 dual conflicting holders, comparable','The rich version dominates the sparse one in the same class: chosen with an explanation, the other is lineage.',
  [X('rich',{holderKey:'tmdb_6950',outcome:{predictedRating:4,probability4Plus:.7,confidence:'high'},fingerprint:RICH('rich')}),X('sparse',{holderKey:'21io',outcome:{predictedRating:2.5,probability4Plus:.2,confidence:'low'},fingerprint:SPARSE('sparse')})],
  {outcome:'chosen',chosen:'rich',pointerState:'present',reasons:{rich:'chosen',sparse:'reconciled_dominated'}}),
 sc('equivalent_outcome_differing_text','§15 comparator: equivalent outcome, differing text or fingerprint generation','Equal outcome, different text and fingerprint generation: one representative by operational_tie, both versions kept.',
  [X('a',{holderKey:'tmdb_6950',text:'alpha',fingerprint:RICH('a'),generation:'gen-1'}),X('b',{holderKey:'21io',text:'beta',fingerprint:RICH('b'),generation:'gen-2'})],
  {outcome:'chosen',pointerState:'present',tieRule:'operational_tie',chosenIsLowestHash:true,lineage:{count:1,reason:'reconciled_equivalent'}}),
 sc('equal_bodies_two_holders','§15 dual equivalent holders','The same body under two spellings (equal hash): one representative, no regeneration, every version accounted.',
  [X('tmdb',{holderKey:'tmdb_6950',text:'same',fingerprint:RICH('s')}),X('lid',{holderKey:'21io',text:'same',fingerprint:RICH('s')})],
  {outcome:'chosen',pointerState:'present',tieRule:'operational_tie',chosenIsLowestHash:true,lineage:{count:1,reason:'reconciled_equivalent'},noRegeneration:true}),
 sc('incomparable_classes_disagree','§15 dual conflicting holders, incomparable','Two compatible classes (different prompt version), different outcomes: no quality comparison across classes, C3a.',
  [X('a',{cls:{predictionPromptVersion:1},outcome:{predictedRating:4,probability4Plus:.7,confidence:'high'},fingerprint:RICH('a')}),X('b',{cls:{predictionPromptVersion:2},outcome:{predictedRating:2,probability4Plus:.2,confidence:'low'},fingerprint:SPARSE('b')})],
  {outcome:'unresolvable',chosen:null,pointerState:'conflict',reasons:{a:'conflict_evidence',b:'conflict_evidence'},regenerate:true}),
 sc('incomparable_classes_agree','§15 comparator: two compatible classes; incomparable classes','Two classes, equal outcome: resolved by outcome equivalence.',
  [X('a',{cls:{tasteProfileHash:'profile-a'},fingerprint:RICH('a'),text:'x'}),X('b',{cls:{tasteProfileHash:'profile-b'},fingerprint:SPARSE('b'),text:'y'})],
  {outcome:'chosen',pointerState:'present',tieRule:'operational_tie',chosenIsLowestHash:true}),
 sc('compatible_over_stale','§15 comparator: compatible vs stale','A compatible candidate is chosen over a stale one regardless of quality; the stale one is lineage stale_vs_compatible.',
  [X('fresh',{compatible:true,outcome:{predictedRating:3,probability4Plus:.4,confidence:'low'},fingerprint:SPARSE('fresh')}),X('stale',{compatible:false,outcome:{predictedRating:4.5,probability4Plus:.9,confidence:'high'},fingerprint:RICH('stale')})],
  {outcome:'chosen',chosen:'fresh',pointerState:'present',reasons:{fresh:'chosen',stale:'stale_vs_compatible'},refresh:false}),
 sc('stale_only','§15 stale-only candidates','Only stale candidates: compared among themselves, the chosen version stays stale and enters refresh.',
  [X('a',{compatible:false,outcome:{predictedRating:4,probability4Plus:.7,confidence:'high'},fingerprint:RICH('a')}),X('b',{compatible:false,outcome:{predictedRating:2,probability4Plus:.2,confidence:'low'},fingerprint:SPARSE('b')})],
  {outcome:'chosen',chosen:'a',pointerState:'present',reasons:{a:'chosen',b:'reconciled_dominated'},refresh:true}),
 sc('chain_n3','§15 comparator: N > 2','A dominates B dominates C in one class.',
  [X('c',{outcome:{predictedRating:2,probability4Plus:.2,confidence:'low'},fingerprint:fp('c',{supported:2})}),X('a',{outcome:{predictedRating:4,probability4Plus:.7,confidence:'high'},fingerprint:fp('a',{supported:12})}),X('b',{outcome:{predictedRating:3,probability4Plus:.4,confidence:'medium'},fingerprint:fp('b',{supported:7})})],
  {outcome:'chosen',chosen:'a',pointerState:'present',reasons:{a:'chosen',b:'reconciled_dominated',c:'reconciled_dominated'}},{permutationInvariant:true}),
 sc('non_transitive_incomparability','§15 comparator: non-transitive incomparability','A and B are incomparable (higher fraction against higher count), B and C are incomparable, yet A dominates C: M is {A, B}, never a first winner. Equal outcome of the maxima resolves it.',
  [X('a',{outcome:{predictedRating:3.5,probability4Plus:.5,confidence:'medium'},text:'a',fingerprint:fp('a',{supported:9,unknown:4})}),
   X('b',{outcome:{predictedRating:3.5,probability4Plus:.5,confidence:'medium'},text:'b',fingerprint:fp('b',{supported:5,unknown:0,notApplicable:8})}),
   X('c',{outcome:{predictedRating:3.5,probability4Plus:.5,confidence:'medium'},text:'c',fingerprint:fp('c',{supported:6,unknown:7})})],
  {outcome:'chosen',pointerState:'present',tieRule:'operational_tie',maxima:['a','b'],reasons:{c:'reconciled_dominated'},chosenIsLowestHash:true},{permutationInvariant:true}),
 sc('non_transitive_disagreeing_maxima','§15 comparator: non-transitive incomparability','The same shape with material disagreement between the maxima is C3a.',
  [X('a',{outcome:{predictedRating:4,probability4Plus:.7,confidence:'high'},text:'a',fingerprint:fp('a',{supported:9,unknown:4})}),
   X('b',{outcome:{predictedRating:2,probability4Plus:.2,confidence:'low'},text:'b',fingerprint:fp('b',{supported:5,unknown:0,notApplicable:8})}),
   X('c',{outcome:{predictedRating:3,probability4Plus:.4,confidence:'medium'},text:'c',fingerprint:fp('c',{supported:6,unknown:7})})],
  {outcome:'unresolvable',chosen:null,pointerState:'conflict',maxima:['a','b'],reasons:{a:'conflict_evidence',b:'conflict_evidence',c:'reconciled_dominated'}},{permutationInvariant:true}),
 sc('fraction_against_count','§15 comparator: sparse vs rich','Higher supported fraction but fewer supported dimensions: both coverage components must not be worse, so neither dominates.',
  [X('few_all',{outcome:{predictedRating:4,probability4Plus:.7,confidence:'high'},fingerprint:fp('few',{supported:3,unknown:0,notApplicable:10})}),X('many_some',{outcome:{predictedRating:2,probability4Plus:.2,confidence:'low'},fingerprint:fp('many',{supported:10,unknown:3})})],
  {outcome:'unresolvable',chosen:null,pointerState:'conflict',maxima:['few_all','many_some']}),
 sc('sparse_does_not_beat_rich','§15 comparator: sparse vs rich, unknown vs not_applicable','One supported dimension of 13 does not beat ten supported of the 11 applicable ones (two are not_applicable and excluded).',
  [X('sparse',{outcome:{predictedRating:5,probability4Plus:.95,confidence:'high'},fingerprint:SPARSE('sparse')}),X('rich',{outcome:{predictedRating:3,probability4Plus:.4,confidence:'medium'},fingerprint:RICH('rich')})],
  {outcome:'chosen',chosen:'rich',pointerState:'present',reasons:{rich:'chosen',sparse:'reconciled_dominated'},vectors:{sparse:{applicable:13,supported:1},rich:{applicable:11,supported:10}}}),
 sc('zero_denominator','§15 comparator: zero denominator','A candidate with no applicable dimension is not comparable on coverage, so it neither dominates nor is dominated.',
  [X('none_applicable',{outcome:{predictedRating:4,probability4Plus:.7,confidence:'high'},fingerprint:fp('na',{supported:0,unknown:0,notApplicable:13})}),X('rich',{outcome:{predictedRating:2,probability4Plus:.2,confidence:'low'},fingerprint:RICH('rich')})],
  {outcome:'unresolvable',chosen:null,pointerState:'conflict',maxima:['none_applicable','rich'],vectors:{none_applicable:{applicable:0,supported:0}}},{interpretation:'I1'}),
 sc('legacy_disagree','§15 comparator: equal or incomplete evidence','Two legacy maxima with material disagreement: C3a (incomplete evidence plus disagreement).',
  [X('a',{outcome:{predictedRating:4,probability4Plus:.7,confidence:'high'},fingerprint:legacyFingerprint('a')}),X('b',{outcome:{predictedRating:2,probability4Plus:.2,confidence:'low'},fingerprint:legacyFingerprint('b')})],
  {outcome:'unresolvable',chosen:null,pointerState:'conflict',maxima:['a','b'],regenerate:true}),
 sc('legacy_agree','§15 comparator: equal or incomplete evidence','Two legacy maxima with the same outcome: incomplete evidence alone is not a conflict.',
  [X('a',{text:'a',fingerprint:legacyFingerprint('a')}),X('b',{text:'b',fingerprint:legacyFingerprint('b')})],
  {outcome:'chosen',pointerState:'present',tieRule:'operational_tie',chosenIsLowestHash:true}),
 sc('declared_tie_break','§15 comparator: declared vs verified','Equal verified vectors: the declared access breaks the tie and is recorded declared, never verified.',
  [X('full',{text:'a',fingerprint:RICH('x'),declared:{bestAccess:'full_text',distinctSources:2,assessment:'reported'}}),X('snippet',{text:'b',fingerprint:RICH('x'),declared:{bestAccess:'search_snippet',distinctSources:3,assessment:'reported'}})],
  {outcome:'chosen',chosen:'full',pointerState:'present',tieRule:'declared',reasons:{full:'chosen',snippet:'reconciled_dominated'}}),
 sc('model_knowledge_counts_as_none','§15 comparator: declared vs verified','A model_knowledge item or a bare URL is declared_source_not_verified and counts as no access: the tie falls to the operational rule.',
  [X('a',{text:'a',fingerprint:RICH('x'),declared:{bestAccess:'none',distinctSources:0,assessment:'reported'}}),X('b',{text:'b',fingerprint:RICH('x'),declared:{bestAccess:'none',distinctSources:0,assessment:'reported'}})],
  {outcome:'chosen',pointerState:'present',tieRule:'operational_tie',chosenIsLowestHash:true}),
 sc('non_evidence_never_decides','§15 comparator: equal or incomplete evidence','Raw text length, a recent date, predictedRating and the model confidence are never evidence: equal vectors and declared tuples go to the operational rule whatever they say.',
  [X('long_recent_high',{text:'x'.repeat(4000),outcome:{predictedRating:4.5,probability4Plus:.9,confidence:'high'},fingerprint:RICH('x')}),X('short_old_low',{text:'y',outcome:{predictedRating:4.5,probability4Plus:.9,confidence:'high'},fingerprint:RICH('x')})],
  {outcome:'chosen',pointerState:'present',tieRule:'operational_tie',chosenIsLowestHash:true}),
 sc('unproven_never_wins','§9 step 1','Integrity failures (hash mismatch, foreign body, missing bound generation) are excluded as unproven and cannot win even with the best quality.',
  [X('best_bad_hash',{integrity:'hash_mismatch',outcome:{predictedRating:5,probability4Plus:.99,confidence:'high'},fingerprint:fp('best',{supported:13})}),X('foreign',{integrity:'foreign_film',fingerprint:RICH('f')}),X('ok',{fingerprint:SPARSE('ok')}),X('nogen',{integrity:'missing_fingerprint_generation',fingerprint:RICH('g')})],
  {outcome:'chosen',chosen:'ok',pointerState:'present',reasons:{best_bad_hash:'unproven',foreign:'unproven',nogen:'unproven',ok:'chosen'}}),
 sc('all_unproven','§15 unproven or conflicting identity of a holder / §9 step 1','Nothing proven: nothing is adopted and nothing is chosen.',
  [X('a',{integrity:'hash_mismatch'}),X('b',{integrity:'foreign_film'})],
  {outcome:'unproven',chosen:null,pointerState:'unproven',reasons:{a:'unproven',b:'unproven'}}),
 sc('provenance_binding','§15 comparator: provenance binding','The pointer names the prediction and the fingerprint generation it was bound to, never a generation of another candidate.',
  [X('a',{outcome:{predictedRating:4,probability4Plus:.7,confidence:'high'},fingerprint:RICH('a'),generation:'gen-A'}),X('b',{outcome:{predictedRating:2,probability4Plus:.2,confidence:'low'},fingerprint:SPARSE('b'),generation:'gen-B'})],
  {outcome:'chosen',chosen:'a',pointerState:'present',boundGeneration:'gen-A'}),
];

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Random candidate sets for property tests (order invariance, maxima, transitivity). Deterministic through the seeded generator.
export function randomCandidates(random,count){
 const out=[];
 for(let at=0;at<count;at++){
  const supported=random.int(14),rest=13-supported,notApplicable=random.chance(.4)?random.int(rest+1):0;
  const compatible=random.chance(.85),legacy=random.chance(.12);
  const klass={predictionPromptVersion:1+random.int(2),tasteProfileHash:random.pick(['profile-a','profile-b'])};
  out.push(candidate({id:'r'+String(at).padStart(2,'0'),cls:klass,compatible,
   outcome:{predictedRating:random.pick([2,3,3.5,4]),probability4Plus:random.pick([.2,.45,.7]),confidence:random.pick(['low','medium','high'])},
   text:'t'+random.int(1000),
   fingerprint:legacy?legacyFingerprint('r'+at):fingerprintFixture({label:'r'+at,supported,unknown:rest-notApplicable,notApplicable,basis:random.pick(['web_research','model_knowledge'])}),
   declared:{bestAccess:random.pick(['none','search_snippet','partial_text','full_text']),distinctSources:random.int(4),assessment:random.pick(['missing','legacy','reported'])}}));
 }
 return out;
}
